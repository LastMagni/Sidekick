import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDirector, fileKey, findTask, validateBoard } from './board.mjs';
import { checkedGitState, checkGit, checkpointFor, digest, inspectPath, originalBytes, recoveryDir } from './checkpoint.mjs';
import { excluded, pathKey } from './file-policy.mjs';
import { scanWorkspace, workspacePolicy, workspaceRoot } from './files.mjs';
import { recordEvent } from './history.mjs';
import { checkLinkedWorker, protectSessionIds, requireSession } from './session.mjs';

const keyOf = (files, name) => Object.keys(files).find(key => pathKey(key) === pathKey(name));
function hashAt(files, name) {
  const key = keyOf(files, name);
  return key === undefined ? null : files[key];
}

// Restore a completed task only on an idle board without later assignments or dependents.
function approvedOutputs(board, task) {
  const index = board.history.findLastIndex(event => event.action === 'complete' &&
    event.changes.some(item => item.id === task.id && item.version === task.version && item.status === 'done'));
  if (index < 0 || board.history.slice(index).some(event => event.changes.some(item => item.checkpoint)) ||
      board.tasks.some(item => !['done', 'cancelled', 'queued'].includes(item.status) ||
        (item.status === 'done' && item.dependsOn?.includes(task.id)))) {
    throw new Error('A later assignment or dependency prevents recovery of this completed task.');
  }
  const reviewed = board.history.flatMap(event => event.changes).findLast(item =>
    item.id === task.id && item.version === task.version && item.status === 'review' &&
    item.verifiedHash === task.verifiedHash);
  if (!reviewed?.outputs) throw new Error('Missing completion output record.');
  return reviewed.outputs;
}

function target(path, board, request) {
  const task = findTask(board, request);
  const held = task.status === 'blocked' && ['running', 'review', 'done'].includes(task.blockedFrom);
  if ((!held && task.status !== 'done') || !task.startHash) {
    throw new Error('Stop the confirmed work and use block or fail before recovery.');
  }
  const checkpoint = checkpointFor(board, task);
  const name = request.path;
  const key = fileKey(name);
  const policy = workspacePolicy(path, board);
  const file = checkpoint?.files.find(item => item.path === name);
  if (!file || !task.writes.some(item => fileKey(item) === key) || excluded(name, policy) ||
      checkpoint.policy !== (policy.hash ?? null)) {
    throw new Error('Checkpoint, output path or file policy mismatch.');
  }
  const root = workspaceRoot(path);
  const state = checkedGitState(root);
  checkGit(checkpoint, file, state);
  const live = inspectPath(root, name);
  if (live.missingParent && file.hash) throw new Error('Check the parent directory of the original file first.');
  return { task, checkpoint, file, live };
}

function plan(path, board, request, original) {
  const { task, checkpoint, file, live } = target(path, board, request);
  const files = scanWorkspace(path, board);
  const name = file.path;
  const actual = keyOf(files, name);
  if ((actual && actual !== name) || hashAt(files, name) !== live.hash) {
    throw new Error('Recovery target path or contents changed.');
  }
  if (task.status === 'done') {
    for (const output of approvedOutputs(board, task)) {
      if (hashAt(files, output.path) !== output.hash) {
        throw new Error('Output changed after approval. Keeping the current file.');
      }
    }
  } else {
    const held = task.heldHashes ?? board.fileHashes;
    if (hashAt(held, name) !== live.hash) {
      throw new Error('Output changed while blocked. Keeping the current file.');
    }
  }
  if (file.hash === live.hash) throw new Error('Nothing to restore.');
  const bytes = file.hash ? originalBytes(recoveryDir(path), file.hash) : null;
  const info = { ...request, before: live.hash, after: file.hash, git: checkpoint.git,
    status: file.status, operation: !file.hash ? 'Quarantine new file' : !live.hash ? 'Restore deleted file' : 'Restore existing file',
    currentBytes: live.bytes?.length ?? null, originalBytes: bytes?.length ?? null };
  const token = digest(JSON.stringify(['restore', original, info]));
  return { info, token, bytes, file };
}

function setHash(files, name, hash) {
  const result = { ...files };
  const previous = keyOf(files, name);
  if (previous !== undefined) delete result[previous];
  return hash ? { ...result, [name]: hash } : result;
}

function restoredBoard(path, board, task, record) {
  const { path: name, after } = record;
  const { verifiedHash, result, ...rest } = task;
  const updated = { ...rest, status: 'blocked', needsRevision: true };
  const next = { ...board };
  if (task.status === 'done') {
    const policy = workspacePolicy(path, board);
    next.fileHashes = scanWorkspace(path, board, policy);
    if (policy.hash) next.filePolicyHash = policy.hash;
    updated.blockedFrom = 'done';
    updated.blockReason = record.reason;
    if (task.resources?.length) updated.resourcesReleased = true;
  } else if (task.heldHashes) {
    updated.heldHashes = setHash(task.heldHashes, name, after);
  } else {
    next.fileHashes = setHash(board.fileHashes, name, after);
  }
  next.tasks = board.tasks.map(item => item === task ? updated : item);
  validateBoard(next);
  return next;
}

function checkCaller(path, director, task) {
  const links = requireSession(path, director);
  if (task.workerBinding) checkLinkedWorker(task, links);
  return links;
}

// Reconcile the observed state after interruption without writing any project files.
function finish(path, original, pending, director, save) {
  const { pendingRestore: record, ...board } = pending;
  if (!record || record.director !== director || !/^[a-f0-9]{32}\.before$/.test(record.archive)) {
    throw new Error('Check the pending recovery record.');
  }
  const { task, file, live } = target(path, board, record);
  const archived = inspectPath(recoveryDir(path), record.archive);
  const applied = live.hash === record.after && record.after === file.hash && archived.hash === record.before;
  if (!applied && live.hash !== record.before) {
    throw new Error('Recovery result mismatch. Check the original and archive in local/recovery.');
  }
  const next = applied ? restoredBoard(path, board, task, record) : board;
  const action = applied ? 'restore' : 'restore-aborted';
  protectSessionIds(checkCaller(path, director, task), record);
  save(path, original, recordEvent(board, next, [action, director], undefined, record));
  return [applied ? `Restored | ${record.path} | task remains blocked | revise required` : 'Recovery cancelled without changing files'];
}

// Run under the queue lock. Save the recovery intent before moving any file.
export function restoreCommand(path, original, board, args, save) {
  const [action, director, id, version, worker, name, token, approval, reason] = args;
  validateBoard(board);
  checkDirector(board, director);
  if (action === 'finish-restore' && args.length === 2) return finish(path, original, board, director, save);
  if (board.pendingRestore) throw new Error('Check the pending recovery and run finish-restore first.');
  const preview = action === 'restore-plan' && args.length === 6;
  if (!preview && !(action === 'restore' && args.length === 9 && approval === '--approved' && reason.trim())) {
    throw new Error('Provide a path, restore-plan token, user approval (--approved) and reason.');
  }
  const request = { id, version: Number(version), worker, path: name };
  const task = findTask(board, request);
  const links = checkCaller(path, director, task);
  const planned = plan(path, board, request, original);
  if (preview) return [JSON.stringify({ ...planned.info, token: planned.token,
    impact: 'Restore the entire file to its assignment state. The task stays blocked until a new version is verified.' }, null, 2)];
  if (token !== planned.token) throw new Error('Recovery token mismatch. Run restore-plan again.');
  const { before, after } = planned.info;
  const dir = recoveryDir(path, true);
  const archive = randomBytes(16).toString('hex') + '.before';
  const record = { ...request, director, before, after, reason: reason.trim(), archive, at: new Date().toISOString() };
  const pending = { ...board, pendingRestore: record };
  protectSessionIds(links, record);
  const saved = save(path, original, pending);
  try {
    const { live } = target(path, board, request);
    if (live.hash !== before || readFileSync(path, 'utf8') !== saved) throw new Error('File changed immediately before recovery');
    checkCaller(path, director, task);
    recoveryDir(path);
    if (before) {
      renameSync(live.path, join(dir, archive));
      if (inspectPath(dir, archive).hash !== before) throw new Error('Quarantined file changed');
    }
    if (after) {
      const fd = openSync(live.path, 'wx', planned.file.mode);
      try {
        writeFileSync(fd, planned.bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    return finish(path, saved, pending, director, save);
  } catch (error) {
    throw new Error(`Recovery interrupted. ${error.message} Compare the archive with pendingRestore before using finish-restore.`);
  }
}
