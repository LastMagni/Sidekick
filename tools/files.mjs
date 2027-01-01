import { createHash, hash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { defaultPolicy, excluded, hasIncludedChild, pathKey, readPolicy } from './file-policy.mjs';

export { pathKey };

function digest(path, buffer) {
  const fd = openSync(path, 'r');
  try {
    const before = fstatSync(fd, { bigint: true });
    const first = readSync(fd, buffer);
    let total = first;
    let hex;
    if (BigInt(first) === before.size) {
      hex = hash('sha256', buffer.subarray(0, first));
    } else {
      const stream = createHash('sha256').update(buffer.subarray(0, first));
      let size;
      while ((size = readSync(fd, buffer)) > 0) {
        total += size;
        stream.update(buffer.subarray(0, size));
      }
      hex = stream.digest('hex');
    }
    const after = fstatSync(fd, { bigint: true });
    if (!before.isFile() || BigInt(total) !== before.size || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error(`File changed while hashing. Check again: ${path}`);
    }
    return hex;
  } finally {
    closeSync(fd);
  }
}

function listFiles(root, boardPath, policy) {
  const names = [];
  // Even a standalone board in a temporary workspace must exclude its runtime files.
  const controls = boardPath && new Set([boardPath, boardPath + '.tmp', boardPath + '.lock',
    join(dirname(boardPath), 'local')]);
  function visit(dir, prefix) {
    const entries = new Set();
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + item.name;
      if (excluded(name, policy) && (item.isFile() || !hasIncludedChild(name, policy))) continue;
      const path = join(dir, item.name);
      if (controls?.has(path)) continue;
      const key = pathKey(item.name);
      if (entries.has(key)) throw new Error(`Duplicate path after normalization: ${name}`);
      entries.add(key);
      if (item.isSymbolicLink()) throw new Error(`Cannot scan a linked path: ${name}`);
      if (item.isDirectory()) visit(path, name + '/');
      else if (item.isFile()) names.push(name);
      else throw new Error(`Expected a regular file: ${name}`);
    }
  }
  visit(root, '');
  return names;
}

export function hashEntries(root, names) {
  const buffer = Buffer.allocUnsafe(256 * 1024);
  return names.map(name => [name, digest(join(root, name), buffer)]);
}

export function scanFiles(root, boardPath, policy = readPolicy(root)) {
  return Object.fromEntries(hashEntries(root, listFiles(root, boardPath, policy)));
}

// Split large CLI scans only. Discard partial results on failure or unexpected exit.
function hashBatch(root, names) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./hash-worker.mjs', import.meta.url), {
      workerData: { root, names }, execArgv: [],
    });
    let entries;
    worker.once('message', value => { entries = value; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && entries?.length === names.length) resolve(entries);
      else reject(new Error('File hashing thread exited unexpectedly.'));
    });
  });
}

// Thread startup is expensive for small projects. Sampling affects concurrency only.
function threadCount(root, names) {
  const max = Math.min(4, availableParallelism(), names.length);
  if (max < 2 || names.length < 4) return 1;
  if (names.length >= 256) return max;
  const samples = Math.min(8, names.length);
  let bytes = 0;
  for (let i = 0; i < samples; i++) {
    const name = names[Math.floor(i * names.length / samples)];
    bytes += lstatSync(join(root, name)).size;
  }
  return bytes * names.length / samples >= 192 * 1024 * 1024 ? max : 1;
}

export async function scanWorkspaceParallel(path, board, policy = workspacePolicy(path, board)) {
  const root = workspaceRoot(path);
  const names = listFiles(root, path, policy);
  const threads = threadCount(root, names);
  let entries;
  if (threads < 2) {
    entries = hashEntries(root, names);
  } else {
    const length = Math.ceil(names.length / threads);
    const batches = [];
    for (let i = 0; i < names.length; i += length) batches.push(hashBatch(root, names.slice(i, i + length)));
    const results = await Promise.allSettled(batches);
    const failure = results.find(item => item.status === 'rejected');
    if (failure) throw failure.reason;
    entries = results.flatMap(item => item.value);
  }
  return checkedScan(path, board, policy, Object.fromEntries(entries));
}

function indexed(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('Missing file hash baseline. Check the assignment record.');
  }
  const index = new Map();
  for (const [path, hash] of Object.entries(files)) {
    const key = pathKey(path);
    if (index.has(key) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error(`Duplicate path or invalid file hash: ${path}`);
    }
    index.set(key, { path, hash });
  }
  return index;
}

const tracked = task => !['queued', 'done', 'cancelled'].includes(task.status);
const outside = 'Outside write scope';

// Bind the proof to a task, version and phase while allowing handoffs and parallel work.
// Use null for missing files. Keep file contents and command lines off the board.
export function taskHash(task, current, phase) {
  return hashScope(task, indexed(current), phase);
}

function hashScope(task, files, phase) {
  const { id, version, worker, goal, acceptance, dependsOn = [], reads = [], writes } = task;
  const entries = paths => paths.map(pathKey).sort().map(key => [key, files.get(key)?.hash ?? null]);
  return createHash('sha256').update(JSON.stringify([
    phase, id, version, worker, task.workerBinding?.nonce, goal, acceptance, dependsOn, entries(reads), entries(writes),
    ...(task.resources?.length ? [task.resources] : []),
  ])).digest('hex');
}

function replaceOutputs(baseline, task, files) {
  for (const path of task.writes) {
    const key = pathKey(path);
    if (files.has(key)) baseline.set(key, files.get(key));
    else baseline.delete(key);
  }
}

const asObject = files => Object.fromEntries([...files.values()].map(({ path, hash }) => [path, hash]));

// Allow other active Workers to edit. At start, this task must still have its original files.
export function fileChanges(board, current, starting) {
  return compareFiles(board, indexed(current), starting);
}

function compareFiles(board, after, starting) {
  const before = indexed(board.fileHashes);
  const owners = new Map();
  const inputs = new Set();
  for (const task of board.tasks.filter(tracked)) {
    if (task.status === 'blocked' && task.blockedFrom === 'running' && task.startHash) {
      replaceOutputs(before, task, indexed(task.heldHashes));
    }
    for (const path of task.writes) owners.set(pathKey(path), task);
    for (const path of task.reads ?? []) inputs.add(pathKey(path));
  }
  const changes = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const now = after.get(key);
    if (old?.hash === now?.hash) continue;
    const owner = owners.get(key);
    const kind = !old ? 'Added' : !now ? 'Deleted' : 'Modified';
    let reason;
    if (owner) {
      if (owner.status === 'review') reason = 'Changed after review';
      else if (owner.status === 'blocked') reason = 'Changed while blocked';
      else if (owner.status !== 'running' || !owner.startHash || owner.id === starting?.id) reason = 'Changed before start';
    } else {
      reason = inputs.has(key) ? 'Input changed' : outside;
    }
    changes.push({ path: (now ?? old).path, kind, task: owner?.id, reason });
  }
  return changes;
}

// Bind approval to the path, both file states and the live assignments. Authorship is unknown.
function changeDetails(board, files, changes) {
  const before = indexed(board.fileHashes);
  const assignments = board.tasks.filter(tracked).map(task =>
    [task.id, task.version, task.worker, task.status, task.workerBinding?.nonce]);
  return changes.map(change => {
    if (change.reason !== outside) return change;
    const key = pathKey(change.path);
    const old = before.get(key)?.hash ?? null;
    const updated = files.get(key)?.hash ?? null;
    const token = createHash('sha256').update(JSON.stringify([
      'accept-change', board.director, board.filePolicyHash, assignments, change.path, old, updated,
    ])).digest('hex');
    return { ...change, before: old, after: updated, token };
  });
}

export function acceptChange(board, current, args) {
  const [path, token, reason] = args;
  if (args.length !== 3 || !reason.trim() || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Provide a path, the token from changes and a reason.');
  }
  if (!board.tasks.some(tracked)) throw new Error('No assignments to check.');
  const files = indexed(current);
  const changes = changeDetails(board, files, compareFiles(board, files));
  const target = changes.find(change => change.path === path);
  if (!target?.token || target.token !== token) {
    throw new Error('Recheck the out-of-scope change and token. Task inputs and outputs cannot be accepted.');
  }
  const baseline = indexed(board.fileHashes);
  const key = pathKey(path);
  if (files.has(key)) baseline.set(key, files.get(key));
  else baseline.delete(key);
  const record = {
    path, before: target.before, after: target.after, director: board.director,
    reason: reason.trim(), at: new Date().toISOString(),
  };
  return { ...board, fileHashes: asObject(baseline), acceptedChanges: [...(board.acceptedChanges ?? []), record] };
}

function checkChanges(changes) {
  const rejected = changes.filter(change => change.reason);
  if (rejected.length) {
    throw new Error(rejected.map(({ path, kind, task, reason, token, before, after }) => {
      const details = token ? ` | ${before ?? 'absent'} → ${after ?? 'absent'} | token ${token}` : '';
      return `${reason} (${kind}) ${path}${task ? ' [' + task + ']' : ''}${details}`;
    }).join('\n'));
  }
}

function checkReview(task, files) {
  if (!task.startHash || task.verifiedHash !== hashScope(task, files, 'verified')) {
    throw new Error(`Task or file changed since verification: ${task.id}. Run verification again.`);
  }
}

// Keep a single baseline on the board. Leave unrelated active files untouched.
export function trackFiles(board, next, current, action, policy = defaultPolicy) {
  const previous = new Map(board.tasks.filter(tracked).map(task => [task.id, task]));
  const files = indexed(current);
  if (previous.size && action !== 'block') checkChanges(compareFiles(board, files));
  for (const task of next.tasks) {
    const old = previous.get(task.id);
    if (old && task.status === 'done') checkReview(old, files);
    if (['done', 'cancelled'].includes(task.status) || action === 'block') continue;
    const writes = new Set(task.writes.map(pathKey));
    for (const path of [...task.writes, ...(task.reads ?? [])]) {
      if (excluded(path, policy)) throw new Error(`Excluded path cannot be in task scope: ${path}`);
      if (tracked(task) && !writes.has(pathKey(path)) && !files.has(pathKey(path))) {
        throw new Error(`Missing input file: ${path}`);
      }
    }
  }
  if (!next.tasks.some(tracked)) {
    const { fileHashes, filePolicyHash, ...finished } = next;
    return finished;
  }
  if (!previous.size) {
    return { ...next, fileHashes: current, ...(policy.hash && { filePolicyHash: policy.hash }) };
  }

  // Preserve the assignment baseline and pin only outputs from confirmed work.
  let baseline;
  const tasks = next.tasks.map(task => {
    const old = previous.get(task.id);
    if (!old) return task;
    if (old.status === 'running' && task.status === 'blocked' && old.startHash) {
      const held = new Map();
      replaceOutputs(held, old, files);
      return { ...task, heldHashes: asObject(held) };
    }
    if (old.status === 'running' && !old.startHash && task.startHash &&
        task.startHash !== hashScope(task, files, 'start')) {
      throw new Error(`Start hash mismatch: ${task.id}`);
    }
    if (old.status === 'running' && task.status === 'review') {
      checkReview(task, files);
      replaceOutputs(baseline ??= indexed(board.fileHashes), old, files);
    }
    if (old.status === 'blocked' && old.heldHashes && task.version !== old.version) {
      replaceOutputs(baseline ??= indexed(board.fileHashes), old, files);
    }
    return task;
  });
  if (action === 'block') indexed(board.fileHashes);
  return { ...next, tasks, fileHashes: baseline ? asObject(baseline) : board.fileHashes };
}

export function workspaceRoot(path) {
  const directory = dirname(path);
  return basename(directory) === '.ai' ? dirname(directory) : directory;
}

export function workspacePolicy(path, board) {
  const policy = readPolicy(workspaceRoot(path));
  if (board?.fileHashes && (board.filePolicyHash ?? null) !== policy.hash) {
    throw new Error('File policy changed during assignment. Restore the original policy.');
  }
  return policy;
}

export function scanWorkspace(path, board, policy = workspacePolicy(path, board)) {
  const files = scanFiles(workspaceRoot(path), path, policy);
  return checkedScan(path, board, policy, files);
}

function checkedScan(path, board, policy, files) {
  if (workspacePolicy(path, board).hash !== policy.hash) throw new Error('File policy changed during scan.');
  return files;
}

// Queue checks only need input names. Blocking pins only the current outputs.
export function workspaceInputs(path, board) {
  const policy = workspacePolicy(path, board);
  const names = listFiles(workspaceRoot(path), path, policy);
  return checkedScan(path, board, policy, new Set(names.map(pathKey)));
}

export function scanHeldOutputs(path, board, task, policy = workspacePolicy(path, board)) {
  const root = workspaceRoot(path);
  const keys = new Set(task.status === 'running' && task.startHash ? task.writes.map(pathKey) : []);
  const names = listFiles(root, path, policy).filter(name => keys.has(pathKey(name)));
  return checkedScan(path, board, policy, Object.fromEntries(hashEntries(root, names)));
}

export function checkFiles(path, board, { starting, current, preview = false } = {}) {
  if (!board.tasks.some(tracked)) return [];
  const files = indexed(current ?? scanWorkspace(path, board));
  return checkIndex(board, files, starting, preview);
}

function checkIndex(board, files, starting, preview) {
  const changes = compareFiles(board, files, starting);
  checkChanges(preview ? changeDetails(board, files, changes) : changes);
  for (const task of board.tasks) {
    if (task.status === 'review') checkReview(task, files);
  }
  return changes;
}

// Use one path index for both proof comparison and the reported hash.
export function workerProof(board, task, current, phase, before) {
  const files = indexed(current);
  checkIndex(board, files, phase === 'start' ? task : undefined, false);
  if (phase === 'verify' && before !== hashScope(task, files, 'snapshot')) {
    throw new Error('Task or file changed during verification. Run verification again.');
  }
  return hashScope(task, files, phase === 'verify' ? 'verified' : phase);
}

export function trackUpdate(path, board, next, action, current, policy) {
  // Handoffs preserve the baseline. Only accept-change can acknowledge a specific external edit.
  if (board.tasks === next.tasks) return next;
  policy ??= workspacePolicy(path, board);
  return trackFiles(board, next, current ?? scanWorkspace(path, board, policy), action, policy);
}
