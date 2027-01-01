import {
  closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAction, checkDirector, findTask, planQueue, validateBoard } from './board.mjs';
import { lockInfo, recoverLock, withBoardLock } from './board-lock.mjs';
import { bindAssignments, checkWorkerChanges, requireSession, protectSessionIds } from './session.mjs';
import {
  acceptChange, scanHeldOutputs, scanWorkspace, scanWorkspaceParallel, trackUpdate, workspacePolicy,
} from './files.mjs';
import { checkpoints } from './checkpoint.mjs';
import { recordEvent } from './history.mjs';
import { restoreCommand } from './restore.mjs';

// Promote eligible tasks. The Director confirms delivery and actual work separately.
export function promote(board, director, current) {
  checkDirector(board, director);
  const ready = new Set(planQueue(board, current).filter(entry => !entry.reason).map(entry => entry.task));
  if (!ready.size) return board;
  const tasks = board.tasks.map(task => ready.has(task) ? { ...task, status: 'assigned' } : task);
  return { ...board, tasks };
}

function queuedTask(task) {
  const reserved = ['status', 'result', 'blockedFrom', 'blockReason', 'cancelReason',
    'startHash', 'verifiedHash', 'heldHashes', 'workerBinding', 'waitingForWorker',
    'history', 'checkpoint', 'needsRevision', 'pendingRestore', 'resourcesReleased'];
  if (!task || typeof task !== 'object' || Array.isArray(task) ||
      reserved.some(key => Object.hasOwn(task, key))) {
    throw new Error('New tasks must omit status, proof and result fields.');
  }
  return { ...task, status: 'queued' };
}

export function enqueue(board, director, request, current) {
  const batch = Array.isArray(request) ? request : [request];
  if (!batch.length) throw new Error('No tasks to enqueue.');
  return promote({ ...board, tasks: [...board.tasks, ...batch.map(queuedTask)] }, director, current);
}

export function complete(board, { director, id, version, worker, result }, current) {
  const reviewed = checkAction(board, { action: 'review', director, id, version, worker });
  if (typeof result !== 'string' || !result.trim()) throw new Error('A verification result is required.');
  const tasks = board.tasks.map(task => task === reviewed ? { ...task, status: 'done', result } : task);
  return promote({ ...board, tasks }, director, current);
}

function changeDirector(board, action, director, args) {
  const [other] = args;
  if (action === 'pause') {
    checkDirector(board, director);
    if (args.length > 1 || (args.length && (!other.trim() || other.trim() !== other || other === director))) {
      throw new Error('Check the successor alias.');
    }
    return { ...board, mode: 'paused', ...(other && { successor: other }) };
  }
  if (board.mode !== 'paused') throw new Error('Requires a paused board.');
  const { successor, ...paused } = board;
  if (action === 'takeover' && args.length === 1 && director === successor && other === board.director) {
    return { ...paused, director };
  }
  if (director === board.director) {
    if (action === 'cancel' && args.length === 1 && other === successor) return paused;
    if (action === 'resume' && !args.length && !successor) return { ...paused, mode: 'active' };
  }
  throw new Error('Check the current Director, designated successor and handoff phase.');
}

const previousState = new Map([['sent', 'assigned'], ['running', 'sent']]);
const canBlock = new Set(['assigned', 'sent', 'running', 'review']);

function changeTask(board, action, director, args, current) {
  const [id, version, worker, value] = args;
  const request = { director, id, version: Number(version), worker };
  const task = findTask(board, request);
  const replace = updated => ({ ...board, tasks: board.tasks.map(t => t === task ? updated : t) });
  if (args.length === 3 && previousState.get(action) === task.status) {
    if (action === 'sent') checkAction(board, { ...request, action: 'dispatch' });
    return replace({ ...task, status: action });
  }
  if (['started', 'review'].includes(action) && task.status === 'running') {
    if (args.length !== 4 || !/^[a-f0-9]{64}$/.test(value)) throw new Error('A Worker proof is required.');
    if (action === 'started') {
      if (task.startHash) throw new Error('Start already confirmed.');
      return replace({ ...task, startHash: value });
    }
    if (!task.startHash) throw new Error('Start confirmation required.');
    return replace({ ...task, status: 'review', verifiedHash: value });
  }
  if (['block', 'fail'].includes(action) && args.length === 4 && canBlock.has(task.status) && value.trim()) {
    return replace({ ...task, status: 'blocked', blockedFrom: task.status, blockReason: value });
  }
  // Release only after checking the process has stopped. Keep files and blocked status intact.
  if (action === 'release-resources') {
    if (args.length !== 5 || value !== '--stopped' || !args[4].trim() || task.status !== 'blocked' ||
        !task.resources?.length || task.resourcesReleased) {
      throw new Error('Block the holder, confirm process exit with --stopped and provide a reason.');
    }
    return promote(replace({ ...task, resourcesReleased: true, needsRevision: true }), director, current);
  }
  if (action === 'unblock' && task.needsRevision) throw new Error('After recovery or resource release, use revise to register a new version.');
  if (action === 'unblock' && args.length === 3 && task.status === 'blocked' && canBlock.has(task.blockedFrom)) {
    const { blockedFrom, blockReason, heldHashes, ...rest } = task;
    return replace({ ...rest, status: blockedFrom });
  }
  if (action === 'complete' && args.length === 4) return complete(board, { ...request, result: value }, current);
  if (action === 'cancel-task' && args.length === 4 && task.status === 'queued' && value.trim()) {
    return promote(replace({ ...task, status: 'cancelled', cancelReason: value }), director, current);
  }
  if (action === 'revise' && (args.length === 4 || (args.length === 5 && args[4].trim())) &&
      ['queued', 'review', 'blocked'].includes(task.status)) {
    if (task.status === 'blocked' && task.resources?.length && !task.resourcesReleased &&
        ['sent', 'running'].includes(task.blockedFrom)) {
      throw new Error('Confirm the blocked work has stopped and run release-resources.');
    }
    const next = JSON.parse(value);
    if (next?.id !== id || next.version !== task.version + 1) {
      throw new Error('Expected the same task ID and the next version.');
    }
    // Preserve queue position so downstream work cannot overtake a revision.
    return promote(replace(queuedTask(next)), director, current);
  }
  throw new Error(`Cannot run ${action} while ${task.status}. Check arguments and transition order.`);
}

export function applyCommand(board, [action, director, ...args], current) {
  validateBoard(board);
  let next;
  if (['pause', 'takeover', 'cancel', 'resume'].includes(action)) {
    next = changeDirector(board, action, director, args);
  } else {
    checkDirector(board, director);
    if (action === 'accept-change') next = acceptChange(board, current, args);
    else if (action === 'enqueue' && args.length === 1) next = enqueue(board, director, JSON.parse(args[0]), current);
    else if (action === 'promote' && !args.length) next = promote(board, director, current);
    else if (args.length >= 3) next = changeTask(board, action, director, args, current);
    else throw new Error('Check the command and arguments. See README.md for usage.');
  }
  validateBoard(next);
  return next;
}

function save(path, original, next) {
  const temp = `${path}.tmp`;
  const serialized = JSON.stringify(next, null, 2) + '\n';
  const fd = openSync(temp, 'wx');
  try {
    try {
      writeFileSync(fd, serialized);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readFileSync(path, 'utf8') !== original) throw new Error('The task record changed. Check again.');
    renameSync(temp, path);
    return serialized;
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function describe(board, next, current) {
  if (board.acceptedChanges !== next.acceptedChanges) {
    return [`External change accepted | ${next.acceptedChanges.at(-1).path} | Check remaining changes with the changes command.`];
  }
  if (board.tasks === next.tasks) {
    return [`Director ${next.director} | ${next.mode}${next.successor ? ' | successor ' + next.successor : ''}`];
  }
  const previous = new Set(board.tasks);
  const waiting = new Map(planQueue(next, current).map(({ task, reason }) => [task, reason]));
  return next.tasks.flatMap(task => {
    if (previous.has(task)) return [];
    const reason = waiting.get(task) ?? (task.waitingForWorker ? 'Waiting for Worker link' : null);
    const started = task.status === 'running' && task.startHash ? ' | start confirmed' : '';
    return [`${task.id}/v${task.version} | ${task.worker} | ${task.status}${started}${reason ? ' | ' + reason : ''}`];
  });
}

// Validate the calling session on the write path even when the alias matches.
export function updateBoard(path, args) {
  return runUpdate(path, args, scanWorkspace);
}

function runUpdate(path, args, scan) {
  const [action, director] = args;
  if (action === 'recover' && args.length === 3) return [recoverLock(path, director, args[2])];
  const links = requireSession(path, director);
  return withBoardLock(path, () => {
    const original = readFileSync(path, 'utf8');
    const board = JSON.parse(original);
    if (['restore-plan', 'restore', 'finish-restore'].includes(action)) {
      return restoreCommand(path, original, board, args, save);
    }
    if (board.pendingRestore) throw new Error('Review the pending recovery first and run finish-restore.');
    // Reuse the same scan for promotion and baseline capture. Preserve the baseline on handoff.
    const handoff = ['pause', 'takeover', 'cancel', 'resume'].includes(action);
    const hold = action === 'block' || action === 'fail';
    const policy = handoff ? undefined : workspacePolicy(path, board);
    const needsFiles = ['enqueue', 'promote', 'revise', 'complete', 'cancel-task', 'accept-change', 'release-resources'].includes(action);
    const proposed = needsFiles ? undefined : applyCommand(board, args);
    function commit(current) {
      const changed = proposed ?? applyCommand(board, args, current);
      if (changed === board) return [];
      const assigned = bindAssignments(board, changed, links);
      checkWorkerChanges(board, assigned, links);
      const next = trackUpdate(path, board, assigned, hold ? 'block' : action, current, policy);
      const changes = describe(board, next, current);
      const recorded = recordEvent(board, next, args, checkpoints(path, board, next));
      const latest = requireSession(path, director);
      checkWorkerChanges(board, next, latest);
      protectSessionIds(latest, recorded.history.at(-1));
      if (policy && workspacePolicy(path, board).hash !== policy.hash) throw new Error('File policy changed before save.');
      save(path, original, recorded);
      return changes;
    }
    if (handoff) return commit();
    if (hold) {
      const task = board.tasks.find(item => item.id === args[2]);
      return commit(scanHeldOutputs(path, board, task, policy));
    }
    const current = scan(path, board, policy);
    return current instanceof Promise ? current.then(commit) : commit(current);
  });
}

// Only bootstrap an absent board. Normal updates always go through runUpdate.
export function createBoard(path, director) {
  const board = { director, mode: 'active', tasks: [] };
  validateBoard(board);
  writeFileSync(path, JSON.stringify(board, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

export async function runQueue(path, args) {
  if (args.length === 1 && args[0] === 'lock-info') {
    const info = lockInfo(path);
    console.log(info ? `PID ${info.pid} | ${info.alive ? 'running' : 'stopped'} | ${info.owner}` : 'No lock');
  } else {
    const changes = await runUpdate(path, args, scanWorkspaceParallel);
    console.log(changes.length ? changes.join('\n') : 'No changes');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runQueue(fileURLToPath(new URL('../.ai/board.json', import.meta.url)), process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
