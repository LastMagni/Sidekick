import { pathKey } from './file-policy.mjs';

// Record only approved task fields. Omit Worker bindings and local file contents.
function summary(task, details = false) {
  const { id, version, worker, status, goal, acceptance, reads, writes, dependsOn,
    startHash, verifiedHash, result, blockReason, blockedFrom, cancelReason, waitingForWorker, needsRevision,
    resources, resourcesReleased } = task;
  return { id, version, worker, status,
    ...(details && { goal, acceptance, reads, writes, dependsOn }),
    startHash, verifiedHash, result, blockReason, blockedFrom, cancelReason, waitingForWorker, needsRevision,
    resources, resourcesReleased };
}

const control = board => ({ director: board.director, mode: board.mode, successor: board.successor });
const handoffs = new Set(['pause', 'takeover', 'resume', 'cancel']);

export function validateHistory({ history = [] }) {
  if (!Array.isArray(history) || history.some((entry, i) =>
    entry?.seq !== i + 1 || typeof entry.action !== 'string' || !entry.director ||
    !Number.isFinite(Date.parse(entry.at)) || !Array.isArray(entry.changes))) {
    throw new Error('Check the format and order of history entries.');
  }
}

// Record one event per save after promotion and all hash updates.
export function recordEvent(board, next, [action, director, ...args], checkpoints = new Map(), restore) {
  const history = board.history ?? [];
  const previous = new Map(board.tasks.map(task => [task.id, task]));
  const changes = [];
  for (const task of next.tasks) {
    const old = previous.get(task.id);
    if (old === task) continue;
    const revised = old && old.version !== task.version;
    const change = { from: old?.status ?? null, ...summary(task, !old || revised || checkpoints.has(task.id)) };
    if (revised) change.previous = summary(old, true);
    if (checkpoints.has(task.id)) change.checkpoint = checkpoints.get(task.id);
    if (task.startHash && (task.status === 'review' || task.status === 'blocked') && !restore) {
      const files = new Map(Object.entries(task.heldHashes ?? next.fileHashes).map(([name, hash]) =>
        [pathKey(name), { path: name, hash }]));
      change.outputs = task.writes.map(name => files.get(pathKey(name)) ?? { path: name, hash: null });
    }
    changes.push(change);
  }
  const event = { seq: history.length + 1, at: new Date().toISOString(), action, director, changes };
  if (handoffs.has(action)) {
    const tasks = board.tasks.filter(t => !['done', 'cancelled'].includes(t.status))
      .map(({ id, version }) => ({ id, version }));
    event.handoff = { from: control(board), to: control(next), tasks };
  }
  if (action === 'accept-change') event.accepted = next.acceptedChanges.at(-1);
  if (action === 'revise') event.reason = args[4]?.trim() || previous.get(args[0]).blockReason || null;
  if (action === 'release-resources') event.reason = args[4].trim();
  if (restore) event.restore = restore;
  return { ...next, history: [...history, event] };
}

export function queryHistory(board, args) {
  const history = board.history ?? [];
  if (!args.length) return history;
  const [id, version] = args;
  if (id === '--directors' && args.length === 1) return history.filter(event => event.handoff);
  if (args.length > 2 || (version !== undefined && !/^[1-9]\d*$/.test(version))) {
    throw new Error('Usage: history [task [version] | --directors]');
  }
  const matches = item => item?.id === id && (!version || item.version === Number(version));
  const current = board.tasks.find(matches);
  const events = [];
  for (const event of history) {
    const changes = event.changes.filter(item => matches(item) || matches(item.previous));
    if (changes.length || matches(event.restore) || event.handoff?.tasks.some(matches)) {
      events.push({ ...event, changes });
    }
  }
  if (!current && !events.length) throw new Error('No history for this task or version.');
  return { current: current && summary(current, true), events };
}
