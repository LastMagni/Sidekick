import {
  closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { withBoardLock } from './board-lock.mjs';
import { checkPath, currentBoard, checkTrackedFiles, ignorePlan, projectRoot } from './init.mjs';
import { readPolicy } from './file-policy.mjs';
import { checkSession, protectSessionIds } from './session.mjs';

const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const token = value => typeof value === 'string' && value.length > 0 && !/[\s\x00-\x1f\x7f]/u.test(value);
const alias = name => token(name) && !['__proto__', 'constructor', 'prototype'].includes(name);

export function validateLinks(links) {
  if (!record(links) || !token(links.projectId) || !record(links.directors) || !record(links.workers) ||
      Object.keys(links).some(k => !['projectId', 'directors', 'workers'].includes(k))) {
    throw new Error('Check the local project, Director and Worker link structure.');
  }
  const pairs = [...Object.entries(links.directors), ...Object.entries(links.workers)];
  if (pairs.some(([key, id]) => !alias(key) || !token(id) || id === links.projectId) ||
      new Set(pairs.map(([key]) => key)).size !== pairs.length) {
    throw new Error('Check link aliases, roles and identifiers.');
  }
  protectSessionIds(links, pairs.map(([name]) => name));
}

export function parseLinks(input) {
  try {
    return JSON.parse(input);
  } catch {
    throw new Error('Expected a single JSON object with private session links.');
  }
}

function merge(existing, additions) {
  for (const [key, id] of Object.entries(additions)) {
    if (Object.hasOwn(existing, key) && existing[key] !== id) {
      throw new Error('An alias already has a different session. Preserve existing links and review the assignment.');
    }
  }
  return { ...existing, ...additions };
}

function writeLinks(path, original, links) {
  const temp = path + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(links, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (original ? !checkPath(path) || !readFileSync(path).equals(original) : checkPath(path)) {
      throw new Error('Session links changed during connection. Review and retry.');
    }
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

// Call only from the designated Director after checking the app's project and real sessions.
export function connectProject(directory, director, input, dryRun = false) {
  const root = projectRoot(directory);
  if (!record(input) || Object.keys(input).some(k => !['projectId', 'directors', 'workers'].includes(k))) {
    throw new Error('Expected projectId and optional directors and workers maps.');
  }
  const { projectId, workers = {}, directors = {} } = input;
  validateLinks({ projectId, workers, directors });
  const actor = process.env.CODEX_THREAD_ID;
  if (!token(actor)) throw new Error('Cannot identify the current session.');
  if (!alias(director)) throw new Error('Expected a Director alias.');
  const boardPath = join(root, '.ai', 'board.json');
  const file = join(root, '.ai', 'local', 'sessions.json');
  if (!checkPath(boardPath) || !checkPath(join(root, '.ai', 'local'), true)) {
    throw new Error('Run sidekick setup before connecting.');
  }
  const inspect = () => {
    const board = currentBoard(boardPath);
    if ((dryRun && lstatSync(boardPath + '.lock', { throwIfNoEntry: false })) ||
        !board || board.director !== director || board.mode !== 'active' || board.pendingRestore ||
        board.fileHashes || board.tasks.some(t => !['done', 'cancelled'].includes(t.status)) ||
        lstatSync(boardPath + '.tmp', { throwIfNoEntry: false }) ||
        lstatSync(file + '.tmp', { throwIfNoEntry: false })) {
      throw new Error('Check the board, unfinished work and pending saves before connecting.');
    }
    const policy = readPolicy(root);
    if (!policy.hash || !checkPath(join(root, '.ai', 'file-policy.json')) || ignorePlan(root, checkTrackedFiles(root, null))) {
      throw new Error('Finish setup and check Git privacy before connecting.');
    }
    const original = checkPath(file) ? readFileSync(file) : null;
    if (!original && (board.tasks.length || board.history?.length ||
        lstatSync(join(root, '.ai', 'local', 'recovery'), { throwIfNoEntry: false }))) {
      throw new Error('Existing work has no links. Reconcile the original links before proceeding.');
    }
    const saved = original ? parseLinks(original) : { projectId, directors: { [director]: actor }, workers: {} };
    validateLinks(saved);
    checkSession(saved, director, actor);
    if (saved.projectId !== projectId) throw new Error('This board belongs to another project.');
    const links = { projectId, directors: merge(saved.directors, directors), workers: merge(saved.workers, workers) };
    validateLinks(links);
    checkSession(links, director, actor);
    protectSessionIds(links, board);
    const changed = !original || JSON.stringify(saved.directors) !== JSON.stringify(links.directors) ||
      JSON.stringify(saved.workers) !== JSON.stringify(links.workers);
    if (changed && !dryRun) writeLinks(file, original, links);
    return { dryRun, changed, directors: Object.keys(links.directors).length, workers: Object.keys(links.workers).length };
  };
  return dryRun ? inspect() : withBoardLock(boardPath, inspect);
}
