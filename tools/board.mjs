import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validPart } from './file-policy.mjs';
import { indexWorkers } from './workers.mjs';
import { checkLinkedWorker, checkWorker, requireSession } from './session.mjs';
import { checkFiles, pathKey, scanWorkspaceParallel, workerProof, workspaceInputs, workspaceRoot } from './files.mjs';
import { queryHistory, validateHistory } from './history.mjs';
import { checkedGitState, gitState, verifyCheckpoint } from './checkpoint.mjs';

const states = new Set(['queued', 'assigned', 'sent', 'running', 'review', 'blocked', 'done', 'cancelled']);
const hasText = value => typeof value === 'string' && value.trim() !== '';

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

// Normalize ambiguous Windows paths before comparison. These checks do not lock files.
export function fileKey(path, access = 'write') {
  requireThat(hasText(path), 'Empty file path');
  const key = pathKey(path);
  for (const part of key.split('/')) {
    requireThat(validPart(part), `Invalid relative path: ${path}`);
  }
  const restricted = access === 'read'
    ? /^(?:\.git|\.ai\/local)(?:\/|$)/u
    : /^(?:\.git|\.ai)(?:\/|$)|^(?:agents\.md|handoff\.md|\.gitignore)$/u;
  requireThat(!restricted.test(key),
    `Director-managed path: ${path}`);
  return key;
}

// Scope entries are files. Claims such as "out" and "out/log" cannot
// coexist, even if neither path has been created yet.
function checkPathKinds(task, files, directories) {
  for (const path of [...(task.reads ?? []), ...task.writes]) {
    const key = fileKey(path, 'read');
    requireThat(!directories.has(key), 'Conflicting file and directory: ' + path);
    files.add(key);
    for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) {
      const parent = key.slice(0, i);
      requireThat(!files.has(parent), 'Conflicting file and directory: ' + parent);
      directories.add(parent);
    }
  }
}

// Report the earliest conflict and remember the first owner for subsequent requests.
function claimFiles({ id, reads = [], writes }, owners, readers) {
  let reason = null;
  for (const file of reads) {
    const key = fileKey(file, 'read');
    const owner = owners.get(key);
    if (owner) reason ??= `Read/write conflict: ${file} (${owner}, ${id})`;
    if (!readers.has(key)) readers.set(key, id);
  }
  const ownWrites = new Set();
  for (const file of writes) {
    const key = fileKey(file);
    requireThat(!ownWrites.has(key), `Write conflict: ${file} (${id}, ${id})`);
    ownWrites.add(key);
    const owner = owners.get(key);
    const reader = readers.get(key);
    if (owner) reason ??= `Write conflict: ${file} (${owner}, ${id})`;
    if (reader && reader !== id) reason ??= `Read/write conflict: ${file} (${reader}, ${id})`;
    if (!owner) owners.set(key, id);
  }
  return reason;
}

// Resource aliases are project-wide. Normalize Unicode and case before comparison.
function resourceKeys(task) {
  const { id, resources = [] } = task;
  requireThat(Array.isArray(resources), `Invalid resource list: ${id}`);
  const keys = new Set();
  for (const name of resources) {
    requireThat(typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._:-]{0,63}$/u.test(name),
      `Invalid resource name: ${id}`);
    const key = pathKey(name);
    requireThat(!keys.has(key), `Duplicate resource: ${name} (${id})`);
    keys.add(key);
  }
  if (Object.hasOwn(task, 'resourcesReleased')) {
    requireThat(task.resourcesReleased === true && keys.size && task.status === 'blocked' && task.needsRevision,
      `Invalid resource release state: ${id}`);
  }
  return keys;
}

function claimResources(task, keys, claims) {
  let wait = null;
  for (const key of keys) {
    const owner = claims.get(key);
    if (owner) wait ??= `Waiting for resource: ${key} (${owner.id}/v${owner.version}, ${owner.worker})`;
    else claims.set(key, task);
  }
  return wait;
}

// IDs resolve to the latest version. Validate the entire graph regardless of input order.
function dependencies(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const visiting = new Set();
  const waiting = new Map();
  function visit(task) {
    if (waiting.has(task.id)) return;
    requireThat(!visiting.has(task.id), `Dependency cycle: ${task.id}`);
    visiting.add(task.id);
    const { dependsOn: ids = [] } = task;
    requireThat(Array.isArray(ids) && new Set(ids).size === ids.length, `Invalid dependency list: ${task.id}`);
    const unfinished = [];
    for (const id of ids) {
      const parent = byId.get(id);
      requireThat(parent, `Unknown dependency: ${id}`);
      visit(parent);
      if (parent.status !== 'done') unfinished.push(`${id}/v${parent.version} (${parent.status})`);
    }
    requireThat(!unfinished.length || ['queued', 'cancelled'].includes(task.status),
      `Unfinished dependency: ${task.id}`);
    waiting.set(task.id, unfinished.length ? 'Waiting for dependencies: ' + unfinished.join(', ') : null);
    visiting.delete(task.id);
  }
  for (const task of tasks) visit(task);
  return waiting;
}

function inspectBoard(board, current) {
  requireThat(hasText(board?.director) && ['active', 'paused'].includes(board.mode),
    'Check the Director and board mode.');
  validateHistory(board);
  if (Object.hasOwn(board, 'successor')) {
    requireThat(board.mode === 'paused' && hasText(board.successor) && board.successor !== board.director,
      'Check the successor and board mode.');
  }
  requireThat(Array.isArray(board.tasks), 'Expected a tasks array.');
  const ids = new Set();
  const files = new Set();
  const directories = new Set();
  const owners = new Map();
  const readers = new Map();
  const resources = new Map();
  const pending = [];
  for (const task of board.tasks) {
    const { id, version, worker, status, writes, reads = [] } = task;
    requireThat(hasText(id) && !ids.has(id), `Missing or duplicate task ID: ${id}`);
    ids.add(id);
    requireThat(Number.isSafeInteger(version) && version > 0 && hasText(worker) &&
      states.has(status) && Array.isArray(writes) && Array.isArray(reads), `${id} has an invalid task format.`);
    requireThat(hasText(task.goal) && hasText(status === 'done' ? task.result : task.acceptance),
      `${id} requires a goal, acceptance criteria and a result when complete.`);
    const keys = resourceKeys(task);
    if (status !== 'done' && status !== 'cancelled') checkPathKinds(task, files, directories);
    if (status === 'done' || status === 'cancelled') {
      if (status === 'cancelled') requireThat(hasText(task.cancelReason), `${id} requires a cancellation reason.`);
      for (const file of reads) fileKey(file, 'read');
    } else if (status === 'queued') {
      pending.push({ task, keys });
    } else {
      const conflict = claimFiles(task, owners, readers);
      requireThat(!conflict, conflict);
      if (!task.resourcesReleased) {
        const wait = claimResources(task, keys, resources);
        requireThat(!wait, `Resource assigned twice: ${id} | ${wait}`);
      }
    }
  }

  // Protect live assignments first, then honor queue order for conflicting Workers and files.
  const workers = indexWorkers(board.tasks);
  const priority = new Map(workers);
  const waiting = dependencies(board.tasks);
  const available = pending.length && current
    ? (current instanceof Set ? current : new Set(Object.keys(current).map(pathKey)))
    : null;
  // Separate availability from queue priority. Acquire every requested resource together.
  const order = new Map(resources);
  const queue = pending.map(({ task, keys }) => {
    // Requests waiting for dependencies or inputs must leave their prerequisites free to run.
    const dependency = waiting.get(task.id);
    const writes = available && new Set(task.writes.map(path => fileKey(path)));
    const missing = available && (task.reads ?? []).find(path => {
      const key = fileKey(path, 'read');
      return !writes.has(key) && !available.has(key);
    });
    if (dependency || missing) {
      claimFiles(task, new Map(), new Map());
      const reason = dependency || `Waiting for input: ${missing}`;
      return { task, reason: board.mode === 'paused' ? 'Handoff in progress' : reason };
    }
    const busy = priority.get(task.worker);
    const conflict = claimFiles(task, owners, readers);
    const resourceWait = claimResources(task, keys, order);
    if (!busy) priority.set(task.worker, task);
    const reason = busy ? `Worker ${task.worker} is busy with ${busy.id}` : conflict ?? resourceWait;
    return { task, reason: board.mode === 'paused' ? 'Handoff in progress' : reason };
  });
  return { workers, resources, queue };
}

export function validateBoard(board) {
  return inspectBoard(board).workers;
}

export function planQueue(board, current) {
  return inspectBoard(board, current).queue;
}

export function checkDirector(board, director) {
  requireThat(board.mode === 'active', 'Assignments and reviews are paused during handoff.');
  requireThat(board.director === director, 'Director mismatch.');
}

export function findTask(board, { id, version, worker }) {
  const task = board.tasks.find(t => t.id === id);
  requireThat(task && task.version === version && task.worker === worker,
    'Task ID, version or Worker mismatch.');
  return task;
}

export function checkAction(board, request) {
  validateBoard(board);
  checkDirector(board, request.director);
  const task = findTask(board, request);
  const { action } = request;
  const expected = action === 'dispatch' ? 'assigned' : action === 'review' ? 'review' : null;
  requireThat(task.status === expected, `Cannot run ${action} while ${task.status}`);
  return task;
}

// JSON syntax errors can echo a fragment of private input.
export function parseBoard(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Invalid board JSON. Preserve the file and check the last save before continuing.');
  }
}

export async function runBoard(path, args, command = 'sidekick board') {
  const board = parseBoard(readFileSync(path, 'utf8'));
  if (args.length === 1 && args[0] === 'git-status') {
    const root = workspaceRoot(path);
    console.log(JSON.stringify({ git: gitState(root).summary }, null, 2));
    return;
  }
  if (args[0] === 'history') {
    validateBoard(board);
    console.log(JSON.stringify(queryHistory(board, args.slice(1)), null, 2));
    return;
  }
  if (board.pendingRestore) throw new Error('File recovery is incomplete. Check finish-restore.');
  if (args.length === 1 && ['workers', 'resources'].includes(args[0])) {
    const needFiles = board.tasks.some(t => t.status === 'queued' && t.reads?.length);
    const { workers, resources, queue } = inspectBoard(board, needFiles ? workspaceInputs(path, board) : undefined);
    if (args[0] === 'resources') {
      console.log(`Exclusive resources | ${board.mode} | held ${resources.size}`);
      for (const [name, t] of resources) {
        console.log(`${name} | ${t.id}/v${t.version} | ${t.worker} | ${t.status}`);
      }
      for (const { task, reason } of queue) {
        if (task.resources?.length) {
          console.log(`Queued ${task.id}/v${task.version} | ${task.resources.join(', ')} | ${reason ?? (task.waitingForWorker ? 'Waiting for Worker link' : 'Ready')}`);
        }
      }
      return;
    }
    console.log(`Assignments | ${board.mode}`);
    for (const [worker, task] of workers) {
      const start = task?.status === 'running' ? (task.startHash ? ' | start confirmed' : ' | awaiting start check') : '';
      const label = task ? `${task.id}/v${task.version} | ${task.status}${start}` : 'Idle';
      const held = task?.resources?.length && !task.resourcesReleased ? ' | resources ' + task.resources.join(', ') : '';
      console.log(`Worker ${worker} | ${label}${held}`);
    }
    for (const task of board.tasks) {
      if (task.status === 'blocked' && task.blockedFrom === 'review' && workers.get(task.worker) !== task) {
        console.log(`Review blocked ${task.id}/v${task.version} | ${task.worker}`);
      }
    }
    for (const { task, reason } of queue) {
      const label = reason ?? (task.waitingForWorker ? 'Waiting for Worker link' : 'Ready');
      console.log(`Queued ${task.id}/v${task.version} | ${task.worker} | ${label}`);
    }
    return;
  }
  if (args.length === 0) {
    validateBoard(board);
    console.log(`Director ${board.director} | ${board.mode}`);
    if (board.successor) console.log(`Successor ${board.successor}`);
    for (const t of board.tasks) {
      console.log(`${t.id}/v${t.version} | ${t.worker} | ${t.status} | ${t.goal}`);
    }
    return;
  }
  if (args.length === 1 && args[0] === 'changes') {
    validateBoard(board);
    const current = board.fileHashes ? await scanWorkspaceParallel(path, board) : undefined;
    const changes = checkFiles(path, board, { preview: true, current });
    for (const entry of changes) console.log(`${entry.task} | ${entry.kind} | ${entry.path}`);
    if (!changes.length) console.log(board.fileHashes ? 'No file changes' : 'No assignments to check');
    return;
  }
  if (['start', 'snapshot', 'verify'].includes(args[0])) {
    // Worker checks are read-only. The Director compares the output before updating the board.
    validateBoard(board);
    const [phase, id, version, worker, before] = args;
    requireThat(args.length === (phase === 'verify' ? 5 : 4), 'Check the task ID, version, Worker and snapshot hash.');
    const task = findTask(board, { id, version: Number(version), worker });
    requireThat(board.mode === 'active' && task.status === 'running', 'The board must be active and the task running.');
    checkWorker(task, process.env.CODEX_THREAD_ID);
    if (phase === 'start') {
      requireThat(!task.startHash, 'Start already confirmed.');
    } else {
      requireThat(task.startHash, 'The Director must confirm the start first.');
    }
    const current = await scanWorkspaceParallel(path, board);
    const label = { start: 'Start check passed', snapshot: 'Snapshot', verify: 'Verification matched' }[phase];
    const hash = workerProof(board, task, current, phase, before);
    console.log(`${label}: ${id}/v${version} | ${worker} | ${hash}`);
    return;
  }
  requireThat(args.length === 5, `Usage: ${command} [workers | resources | changes | git-status | history [task [version] | --directors] | <start|snapshot|verify> task version Worker [snapshotHash] | <dispatch|review> Director task version Worker]`);
  const [action, director, id, version, worker] = args;
  const links = requireSession(path, director);
  const task = checkAction(board, { action, director, id, version: Number(version), worker });
  checkLinkedWorker(task, links);
  verifyCheckpoint(path, board, task, checkedGitState(workspaceRoot(path)), action === 'dispatch');
  checkFiles(path, board, { current: await scanWorkspaceParallel(path, board) });
  const resources = task.resources?.length ? ' | exclusive resources ' + task.resources.join(', ') : '';
  console.log(`Check passed: ${action} ${id}/v${version} | ${worker} | ${task.writes.join(', ') || 'read-only'}${resources}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runBoard(fileURLToPath(new URL('../.ai/board.json', import.meta.url)), process.argv.slice(2), 'node tools/board.mjs');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
