import { randomUUID } from 'node:crypto';
import {
  constants, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { parseBoard, validateBoard } from './board.mjs';
import { requireSession } from './session.mjs';

// Hold the lock until this update has saved or rejected all scan results.
const ownerName = () => `${process.pid}-${randomUUID()}`;

function release(dir, owner) {
  unlinkSync(join(dir, owner));
  rmdirSync(dir);
}

export function withBoardLock(path, change) {
  const dir = path + '.lock';
  const owner = ownerName();
  try {
    mkdirSync(dir);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('The board is locked. Check the owner with lock-info.');
  }
  try {
    writeFileSync(join(dir, owner), hostname(), { flag: 'wx' });
  } catch (error) {
    if (!readdirSync(dir).length) rmdirSync(dir);
    throw error;
  }
  let result;
  try {
    result = change();
  } finally {
    if (!(result instanceof Promise)) release(dir, owner);
  }
  return result instanceof Promise ? result.finally(() => release(dir, owner)) : result;
}

export function lockInfo(path) {
  const dir = path + '.lock';
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return null;
  const entries = stat.isDirectory() ? readdirSync(dir) : [];
  if (entries.length !== 1 || !/^[1-9]\d*-[a-f0-9-]{36}$/.test(entries[0])) {
    throw new Error('Invalid lock owner data. Preserve the lock and board for manual inspection.');
  }
  const [owner] = entries;
  const marker = join(dir, owner);
  const pid = Number(owner.split('-')[0]);
  if (!Number.isSafeInteger(pid) || pid > 2147483647 ||
      !lstatSync(marker).isFile() || readFileSync(marker, 'utf8') !== hostname()) {
    throw new Error('Cannot identify the host or process that owns the lock.');
  }
  let alive = true;
  try {
    process.kill(pid, 0); // Check the PID without sending a signal.
  } catch (error) {
    if (error.code !== 'ESRCH') throw new Error('Cannot confirm that the lock owner has exited.');
    alive = false;
  }
  return { owner, pid, alive };
}

// Require the observed owner token so a competing recovery cannot remove a new lock.
export function recoverLock(path, director, expected) {
  requireSession(path, director);
  const board = parseBoard(readFileSync(path, 'utf8'));
  validateBoard(board);
  if (board.director !== director && board.successor !== director) {
    throw new Error('Only the current Director or designated successor can recover the lock.');
  }
  const info = lockInfo(path);
  if (!info || info.owner !== expected) throw new Error('The lock has changed. Check lock-info again.');
  if (info.alive) throw new Error('Cannot release a lock held by a running process.');
  const dir = path + '.lock';
  const owner = ownerName();
  renameSync(join(dir, info.owner), join(dir, owner));
  // Keep the interrupted save as local evidence without applying it to the board.
  const temp = path + '.tmp';
  const backup = join(dirname(path), 'local', `board-recovery-${info.owner}.tmp`);
  let stat;
  try {
    stat = lstatSync(temp, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile()) throw new Error('Expected a regular temporary file.');
      copyFileSync(temp, backup, constants.COPYFILE_EXCL);
      unlinkSync(temp);
    }
  } catch (error) {
    renameSync(join(dir, owner), join(dir, info.owner));
    throw error;
  }
  release(dir, owner);
  return stat ? 'Lock released. Preserved the unfinished file in the local directory.' : 'Lock released. The board is unchanged.';
}
