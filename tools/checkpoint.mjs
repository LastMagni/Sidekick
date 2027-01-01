import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathKey, validPart } from './file-policy.mjs';
import { workspaceRoot } from './files.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stat = path => lstatSync(path, { throwIfNoEntry: false });

// Pass paths as arguments. Use Git commands that leave the index and worktree intact.
function git(root, args) {
  const result = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
    { cwd: root, windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    if (result.stderr?.toString().includes('dubious ownership')) {
      throw new Error('Git repository ownership mismatch. Retry as the verified owner.');
    }
    throw new Error('Cannot read Git status. Check ownership, permissions and Git availability.');
  }
  return result.stdout.toString('utf8').split('\0').filter(Boolean);
}

function gitRoot(root) {
  let top = resolve(root);
  while (!stat(join(top, '.git'))) {
    if (dirname(top) === top) return null;
    top = dirname(top);
  }
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'].some(key => process.env[key])) {
    throw new Error('Cannot verify a checkpoint with a redirected Git repository or index.');
  }
  return top;
}

export function gitState(root) {
  const top = gitRoot(root);
  const files = new Map();
  if (!top) return { summary: null, files };
  function entry(name) {
    const key = pathKey(relative(root, resolve(top, name)));
    if (!files.has(key)) files.set(key, { index: null, status: '..' });
    return files.get(key);
  }
  const summary = { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 };
  const lines = git(root, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--no-renames',
    '--ignore-submodules=all', '--untracked-files=all', '-z', '--', '.']);
  for (const line of lines) {
    if (line.startsWith('# branch.oid ')) {
      const head = line.slice(13);
      summary.head = head === '(initial)' ? null : head;
    } else if (line.startsWith('# branch.head ')) {
      summary.branch = line.slice(14);
    } else if (line.startsWith('? ')) {
      summary.untracked++;
      entry(line.slice(2)).status = '?';
    } else if (line.startsWith('u ')) {
      summary.conflicts++;
    } else if (line.startsWith('1 ')) {
      const xy = line.slice(2, 4);
      if (xy[0] !== '.') summary.staged++;
      if (xy[1] !== '.') summary.unstaged++;
      entry(line.split(' ').slice(8).join(' ')).status = xy;
    }
  }
  if (!summary.branch || (summary.head !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(summary.head))) {
    throw new Error('Cannot determine Git HEAD.');
  }
  for (const line of git(root, ['ls-files', '--stage', '--full-name', '-z', '--', '.'])) {
    const tab = line.indexOf('\t');
    const item = entry(line.slice(tab + 1));
    const index = line.slice(0, tab);
    item.index = !item.index && /^100(?:644|755) [a-f0-9]+ 0$/.test(index) ? index : 'unsupported';
  }
  return { summary, files };
}

// A file can become tracked even if an ignore rule still matches it.
export const privatePaths = ['.ai/board.json', '.ai/board.json.tmp', '.ai/board.json.lock/', '.ai/local/', 'HANDOFF.md'];

const privateIndexError = 'Git already tracks private Sidekick state or HANDOFF.md. Review the index first.';

// Even a pause or a request that stays queued writes the board. Limit this
// check to the local paths instead of walking the whole worktree.
export function checkPrivateIndex(root) {
  if (gitRoot(root) && git(root, ['ls-files', '-z', '--', ...privatePaths]).length) {
    throw new Error(privateIndexError);
  }
}

export function checkedGitState(root) {
  const state = gitState(root);
  for (const [name, info] of state.files) {
    if (info.index && privatePaths.some(p => p.endsWith('/') ? name.startsWith(p) : name === p.toLowerCase())) {
      throw new Error(privateIndexError);
    }
  }
  return state;
}

function gitFile(state, name) {
  const info = state.files.get(pathKey(name));
  if (info?.index === 'unsupported') throw new Error(`Cannot restore a conflicted or special Git path: ${name}`);
  return info ?? { index: null, status: state.summary ? 'ignored/absent' : 'no-git' };
}

export function checkGit(checkpoint, file, state) {
  const { git } = checkpoint;
  if (git?.head !== state.summary?.head || git?.branch !== state.summary?.branch ||
      (file && file.index !== gitFile(state, file.path).index)) {
    throw new Error('Git HEAD, branch or index changed since assignment' + (file ? ': ' + file.path : '.'));
  }
}

// Inspect one recovery target at a time. Reject links, junctions, aliases and hard links.
export function inspectPath(root, name) {
  const parts = name.replaceAll('\\', '/').split('/');
  if (!parts.every(validPart)) throw new Error('Invalid recovery path.');
  let path = root;
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const info = stat(path);
    if (!info) return { path: join(root, ...parts), hash: null, missingParent: i < parts.length - 1 };
    if (i < parts.length - 1) {
      if (!info.isDirectory() || stat(join(path, '.git'))) throw new Error(`Cannot restore through this parent directory: ${name}`);
    } else {
      if (!info.isFile() || info.nlink !== 1) throw new Error(`Recovery requires a regular file with one link: ${name}`);
      const bytes = readFileSync(path);
      return { path, bytes, hash: digest(bytes), mode: info.mode & 0o777 };
    }
  }
}

export function recoveryDir(boardPath, create = false) {
  const parent = dirname(boardPath);
  const local = join(parent, 'local');
  const dir = join(local, 'recovery');
  for (const path of [parent, local, dir]) {
    if (create && path === dir && !stat(dir)) mkdirSync(dir, { mode: 0o700 });
    if (!stat(path)?.isDirectory()) throw new Error('Local recovery directory is missing or uses a linked path.');
  }
  const ignore = join(dir, '.gitignore');
  if (create && !stat(ignore)) writeFileSync(ignore, '*\n', { flag: 'wx' });
  if (!stat(ignore)?.isFile() || readFileSync(ignore, 'utf8').trim() !== '*') {
    throw new Error('Check that Git ignores the recovery directory.');
  }
  return dir;
}

export function originalBytes(dir, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid original hash');
  const blob = inspectPath(dir, hash);
  if (blob.hash !== hash) throw new Error('Local recovery original missing or corrupt.');
  return blob.bytes;
}

function preserve(dir, file) {
  const target = join(dir, file.hash);
  if (!stat(target)) {
    const fd = openSync(target, 'wx', 0o600);
    try {
      writeFileSync(fd, file.bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  originalBytes(dir, file.hash);
}

export function verifyCheckpoint(path, board, task, state, allowMissing = false) {
  const saved = checkpointFor(board, task);
  if (!saved) {
    if (allowMissing) return false;
    throw new Error('Missing assignment checkpoint. Preserve the work and revise the task.');
  }
  const outputs = new Set(task.writes.map(pathKey));
  if (saved.policy !== (board.filePolicyHash ?? null) || saved.files.length !== outputs.size ||
      saved.files.some(file => !outputs.delete(pathKey(file.path)))) {
    throw new Error('Checkpoint scope differs from the assignment. Preserve the board and investigate.');
  }
  if (!saved.files.length) checkGit(saved, null, state);
  for (const file of saved.files) {
    checkGit(saved, file, state);
    if (file.hash) originalBytes(recoveryDir(path), file.hash);
  }
  return true;
}

export function checkpoints(path, board, next) {
  const result = new Map();
  if (board.tasks === next.tasks) return result;
  const prior = new Map(board.tasks.map(task => [task.id, task]));
  const root = workspaceRoot(path);
  let state;
  const fresh = [];
  for (const task of next.tasks) {
    const old = prior.get(task.id);
    if (old === task) continue;
    const starting = task.status === 'running' && task.startHash && !old?.startHash;
    const reviewing = task.status === 'review' && old?.status === 'running';
    const approving = task.status === 'done' && old?.status === 'review';
    if (starting || reviewing || approving) {
      state ??= checkedGitState(root);
      // Legacy assignments can capture their original only before the first edit.
      if (!verifyCheckpoint(path, board, task, state, starting)) fresh.push(task);
    }
    if (task.status === 'assigned' && (!old || task.version !== old.version || old.status === 'queued')) {
      fresh.push(task);
    }
  }
  if (!fresh.length) return result;
  state ??= checkedGitState(root);
  const tracked = new Map(Object.keys(next.fileHashes).map(name => [pathKey(name), name]));
  for (const task of fresh) {
    const files = task.writes.map(output => {
      const name = tracked.get(pathKey(output)) ?? output.replaceAll('\\', '/');
      const info = gitFile(state, name);
      const file = inspectPath(root, name);
      if (file.hash !== (Object.hasOwn(next.fileHashes, name) ? next.fileHashes[name] : null)) {
        throw new Error(`File changed while saving the checkpoint: ${name}`);
      }
      if (file.hash) preserve(recoveryDir(path, true), file);
      return { path: name, hash: file.hash, mode: file.mode, ...info };
    });
    const checkpoint = { git: state.summary, policy: next.filePolicyHash ?? null, files };
    result.set(task.id, { ...checkpoint, checksum: checkpointDigest(task, checkpoint) });
  }
  return result;
}

function checkpointDigest({ id, version, worker }, { git, policy, files }) {
  return digest(JSON.stringify([id, version, worker, git, policy, files]));
}

export function checkpointFor(board, task) {
  const { history = [] } = board;
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i];
    const change = event.changes.find(item => item.id === task.id && item.version === task.version &&
      item.worker === task.worker && item.checkpoint);
    if (!change) continue;
    if (change.checkpoint.checksum !== checkpointDigest(task, change.checkpoint)) {
      throw new Error('Corrupt checkpoint. Check the assignment record.');
    }
    return change.checkpoint;
  }
}
