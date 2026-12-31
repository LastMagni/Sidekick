import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const text = value => typeof value === 'string' && value.trim() !== '' && value.trim() === value;
const record = value => value && typeof value === 'object' && !Array.isArray(value);

// Catch commands from the wrong session. Local files and environment values cannot authenticate a user.
export function checkSession(links, director, threadId) {
  if (!text(threadId)) throw new Error('Cannot identify the current session.');
  if (!text(links?.projectId) || !record(links.directors) || !record(links.workers) ||
      !text(director) || !Object.hasOwn(links.directors, director)) {
    throw new Error('Check the project and Director link.');
  }
  const ids = [...Object.values(links.directors), ...Object.values(links.workers)];
  if (!ids.every(text) || new Set(ids).size !== ids.length) {
    throw new Error('Empty or duplicate session link.');
  }
  if (links.directors[director] !== threadId) throw new Error('The current session does not match the specified Director.');
}

export function requireSession(boardPath, director) {
  let links;
  try {
    links = JSON.parse(readFileSync(join(dirname(boardPath), 'local', 'sessions.json'), 'utf8'));
  } catch {
    // Avoid exposing local identifiers in JSON parse errors.
    throw new Error('Cannot read local session links.');
  }
  checkSession(links, director, process.env.CODEX_THREAD_ID);
  return links;
}

// Keep local IDs out of history even if pasted into reasons or results.
export function protectSessionIds(links, record) {
  const ids = new Set([links.projectId, ...Object.values(links.directors), ...Object.values(links.workers)]);
  function inspect(value) {
    if (value && typeof value === 'object') {
      for (const part of Object.values(value)) inspect(part);
    } else if (typeof value === 'string' &&
        (ids.has(value) || value.split(/[^a-zA-Z0-9_-]+/).some(part => ids.has(part)))) {
      throw new Error('The task record contains a local project or session ID.');
    }
  }
  inspect(record);
}

// Only the Director reads local links. Use a fresh binding per assignment to keep session IDs private.
function workerId(links, worker) {
  if (!Object.hasOwn(links.workers, worker) || !text(links.workers[worker])) {
    throw new Error('Check the registered Worker link.');
  }
  return links.workers[worker];
}

function fingerprint({ id, version, worker }, nonce, threadId) {
  return createHash('sha256').update(JSON.stringify([nonce, id, version, worker, threadId])).digest('hex');
}

export function bindWorker(task, links) {
  const nonce = randomBytes(16).toString('hex');
  const hash = fingerprint(task, nonce, workerId(links, task.worker));
  return { ...task, workerBinding: { nonce, hash } };
}

export function checkWorker(task, threadId) {
  const { nonce, hash } = task.workerBinding ?? {};
  if (!text(threadId) || !text(nonce) || !/^[a-f0-9]{32}$/.test(nonce) ||
      hash !== fingerprint(task, nonce, threadId)) {
    throw new Error('Worker session mismatch. Check the link and assignment.');
  }
}

export function checkLinkedWorker(task, links) {
  checkWorker(task, workerId(links, task.worker));
}

// Keep prior approvals if a link disappears. Use promote after restoring it.
export function bindAssignments(board, next, links) {
  if (board.tasks === next.tasks) return next;
  const previous = new Map(board.tasks.map(task => [task.id, task]));
  const tasks = next.tasks.map(task => {
    const old = previous.get(task.id);
    if (old === task) return task;
    const fresh = !old || old.version !== task.version;
    if (fresh) workerId(links, task.worker);
    if (task.status === 'assigned' && (fresh || old.status === 'queued')) {
      if (!Object.hasOwn(links.workers, task.worker)) return { ...old, waitingForWorker: true };
      const { waitingForWorker, ...assignment } = task;
      return bindWorker(assignment, links);
    }
    if (task.status === 'done' || task.status === 'cancelled') {
      const { workerBinding, waitingForWorker, ...finished } = task;
      return finished;
    }
    return task;
  });
  return { ...next, tasks };
}

export function checkWorkerChanges(board, next, links) {
  if (board.tasks === next.tasks) return;
  const previous = new Map(board.tasks.map(task => [task.id, task]));
  for (const task of next.tasks) {
    const old = previous.get(task.id);
    if (old === task || task.status === 'blocked' || task.status === 'cancelled') continue;
    if (task.status === 'queued') {
      if (!old || old.version !== task.version) workerId(links, task.worker);
      continue;
    }
    checkLinkedWorker(task.status === 'done' ? old : task, links);
  }
}
