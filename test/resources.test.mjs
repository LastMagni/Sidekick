import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAction, planQueue, validateBoard } from '../tools/board.mjs';
import { taskHash } from '../tools/files.mjs';
import { applyCommand, enqueue, promote } from '../tools/queue.mjs';

const empty = { director: 'D', mode: 'active', tasks: [] };
const job = (id, resources, more = {}) => ({
  id, version: 1, worker: id, resources, writes: [id + '.js'], goal: 'Build', acceptance: 'Test', ...more,
});
const a = job('A', ['Editor:Main']);
const b = job('B', ['editor:main', 'build']);
const c = job('C', ['BUILD']);
const start = '1'.repeat(64);
const proof = '2'.repeat(64);
const command = (board, action, task, ...args) => applyCommand(board,
  [action, board.director, task.id, String(task.version), task.worker, ...args]);
const statuses = board => board.tasks.map(t => t.status);
function running(board, task) {
  board = command(board, 'sent', task);
  board = command(board, 'running', task);
  return command(board, 'started', task, start);
}

test('independent edits run together and their follow-up builds take turns on one editor', () => {
  const edits = [job('EA', [], { worker: 'A' }), job('EB', [], { worker: 'B' })];
  const builds = [{ ...a, dependsOn: ['EA'] }, { ...b, dependsOn: ['EB'] }];
  let board = enqueue(empty, 'D', [...edits, ...builds]);
  assert.deepEqual(statuses(board), ['assigned', 'assigned', 'queued', 'queued']);
  for (const edit of edits) {
    board = command(running(board, edit), 'review', edit, proof);
    board = command(board, 'complete', edit, 'Pass');
  }
  assert.deepEqual(statuses(board), ['done', 'done', 'assigned', 'queued']);
  assert.match(planQueue(board)[0].reason, /Waiting for resource: editor:main.*A\/v1/);
  board = command(running(board, a), 'review', a, proof);
  assert.equal(promote(board, 'D'), board);
  assert.throws(() => checkAction(board, { ...b, director: 'D', action: 'dispatch' }), /queued/);
  board = command(board, 'complete', a, 'Pass');
  assert.deepEqual(statuses(board), ['done', 'done', 'done', 'assigned']);
});

test('a multi-resource request queues as a unit with FIFO priority and disjoint tasks still start', () => {
  const independent = job('D', ['tests:other']);
  let board = enqueue(empty, 'D', [a, b, c, independent]);
  assert.deepEqual(statuses(board), ['assigned', 'queued', 'queued', 'assigned']);
  assert.match(planQueue(board)[1].reason, /build.*B\/v1/);
  board = command(board, 'cancel-task', b, 'No build');
  assert.deepEqual(statuses(board), ['assigned', 'cancelled', 'assigned', 'assigned']);
});

test('dependencies and missing inputs never reserve a resource needed by their producer', () => {
  const after = { ...b, dependsOn: ['A'] };
  const missing = { ...c, reads: ['missing.js'] };
  const producer = { ...a, resources: ['build'] };
  const board = enqueue(empty, 'D', [after, missing, producer], {});
  assert.deepEqual(statuses(board), ['queued', 'queued', 'assigned']);
  assert.match(planQueue(board, {})[0].reason, /dependencies/);
  assert.match(planQueue(board, {})[1].reason, /input/);
});

test('resource names, queued requests, conflicting existing claims and fake releases are validated', () => {
  for (const bad of [null, 'build', [false], [''], [' '], [' x'], ['a/b'], ['..'], ['a'.repeat(65)],
    ['a', 'A'], ['Café', 'Cafe\u0301']]) {
    assert.throws(() => enqueue(empty, 'D', [a, { ...b, dependsOn: ['A'], resources: bad }]), /[Rr]esource/);
  }
  assert.throws(() => enqueue(empty, 'D', { ...a, resourcesReleased: true }), /status/);
  for (const status of ['assigned', 'sent', 'running', 'review', 'blocked']) {
    const board = { ...empty, tasks: [
      { ...a, resources: ['Café'], status }, { ...b, resources: ['CAFE\u0301'], status: 'assigned' },
    ] };
    assert.throws(() => validateBoard(board), /Resource assigned twice/);
  }
  for (const phase of ['start', 'snapshot', 'verified']) {
    assert.notEqual(taskHash(a, {}, phase), taskHash({ ...a, resources: ['other'] }, {}, phase));
    assert.equal(taskHash({ ...a, resources: [] }, {}, phase), taskHash({ ...a, resources: undefined }, {}, phase));
  }
});

test('a paused handoff and a failure preserve resources until a confirmed stop, then require revision', () => {
  let board = running(enqueue(empty, 'D', [a, b]), a);
  const release = (value, ...args) => command(value, 'release-resources', a, ...args);
  assert.throws(() => release(board, '--stopped', 'Confirmed'), /[Bb]lock/);
  const held = command(board, 'fail', a, 'Failed');
  assert.equal(promote(held, 'D'), held);
  assert.deepEqual(command(held, 'unblock', a), board);
  board = applyCommand(held, ['pause', 'D', 'D2']);
  board = applyCommand(board, ['takeover', 'D2', 'D']);
  assert.deepEqual(board.tasks, held.tasks);
  assert.throws(() => release(board, '--stopped', 'Confirmed'), /paused during handoff/);
  board = applyCommand(board, ['resume', 'D2']);
  assert.throws(() => command(board, 'revise', a, JSON.stringify({ ...a, version: 2 })), /release-resources/);
  for (const args of [[], ['--stopped'], ['--stopped', ' '], ['--maybe', 'test']]) {
    assert.throws(() => release(board, ...args), /confirm process exit/);
  }
  assert.throws(() => applyCommand(board, ['release-resources', 'D', 'A', '1', 'A', '--stopped', 'Stopped']), /Director/);
  for (const change of [{ worker: 'Z' }, { version: 2 }]) {
    assert.throws(() => command(board, 'release-resources', { ...a, ...change }, '--stopped', 'Stopped'), /version/);
  }
  board = release(board, '--stopped', 'Build stopped');
  assert.deepEqual(statuses(board), ['blocked', 'assigned']);
  assert.equal(board.tasks[0].needsRevision, true);
  assert.throws(() => release(board, '--stopped', 'Again'), /[Bb]lock/);
  assert.throws(() => command(board, 'unblock', a), /revise/);
  const next = command(board, 'revise', a, JSON.stringify({ ...a, version: 2 }), 'Retry');
  assert.deepEqual(statuses(next), ['queued', 'assigned']);
  assert.equal(next.tasks[0].resourcesReleased, undefined);
});

test('revising a held task changes its resource request without forgetting the other file claims', () => {
  const overlap = job('C', [], { writes: a.writes });
  let board = command(enqueue(empty, 'D', [a, b, overlap]), 'block', a, 'Stopped');
  board = command(board, 'revise', a, JSON.stringify({ ...a, version: 2, resources: ['isolated'] }), 'New environment');
  assert.deepEqual(statuses(board), ['assigned', 'assigned', 'queued']);
  assert.match(planQueue(board)[0].reason, /Write conflict/);
});
