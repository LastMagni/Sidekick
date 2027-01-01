import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCommand } from '../tools/queue.mjs';

const first = {
  id: 'T1', version: 1, worker: 'A', writes: ['src/shared.js'],
  goal: 'Update source', acceptance: 'Verify changes',
};
const second = { ...first, id: 'T2', worker: 'B' };
const mismatch = /Task ID, version or Worker mismatch/;
const startHash = 'a'.repeat(64);
const verifiedHash = 'b'.repeat(64);

function start(tasks = [first, second]) {
  return applyCommand({ director: 'D3', mode: 'active', tasks: [] },
    ['enqueue', 'D3', JSON.stringify(tasks)]);
}

function run(board, action, task = first, ...values) {
  return applyCommand(board, [action, 'D3', task.id, String(task.version), task.worker, ...values]);
}

function toReview(board, task = first) {
  const started = run(board, 'started', task, startHash);
  return run(started, 'review', task, verifiedHash);
}

test('only completion promotes the next writer', () => {
  let board = start();
  for (const status of ['assigned', 'sent', 'running']) {
    if (status !== 'assigned') board = run(board, status);
    assert.deepEqual(board.tasks, [{ ...first, status }, { ...second, status: 'queued' }]);
  }
  board = toReview(board);
  assert.equal(board.tasks[0].status, 'review');
  assert.equal(board.tasks[1].status, 'queued');
  const done = run(board, 'complete', first, 'Verified');
  assert.deepEqual(done.tasks, [
    { ...first, status: 'done', result: 'Verified', startHash, verifiedHash }, { ...second, status: 'assigned' },
  ]);
  assert.throws(() => run(done, 'complete', first, 'Verified'), /while done/);
});

test('skipped, repeated and mismatched commands leave the queue intact', () => {
  const board = start();
  const original = structuredClone(board);
  assert.throws(() => run(board, 'running'), /while assigned/);
  assert.throws(() => run(board, 'sent', second), /while queued/);
  assert.throws(() => run(board, 'sent', { ...first, version: 2 }), mismatch);
  assert.throws(() => run(board, 'sent', { ...first, worker: 'B' }), mismatch);
  assert.deepEqual(board, original);
  const sent = run(board, 'sent');
  assert.throws(() => run(sent, 'sent'), /while sent/);
  assert.throws(() => run(sent, 'review'), /while sent/);
  assert.throws(() => run(sent, 'complete', first, 'Early'), /while sent/);
});

test('unblocking restores each prior state without releasing the shared path', () => {
  let board = start();
  for (const status of ['assigned', 'sent', 'running', 'review']) {
    if (status === 'review') board = toReview(board);
    else if (status !== 'assigned') board = run(board, status);
    const original = structuredClone(board);
    const held = run(board, 'block', first, 'Waiting');
    assert.deepEqual(held.tasks, [
      { ...original.tasks[0], status: 'blocked', blockedFrom: status, blockReason: 'Waiting' },
      { ...second, status: 'queued' },
    ]);
    assert.deepEqual(run(held, 'unblock'), original);
  }
});

for (const status of ['review', 'blocked']) {
  test('revision from ' + status + ' replaces the old version and rejects stale reports', () => {
    let board = run(run(start([first]), 'sent'), 'running');
    board = status === 'review' ? toReview(board) : run(board, 'block', first, 'Waiting');
    const next = { ...first, version: 2 };
    for (const invalid of [{ ...next, id: 'T3' }, first, { ...next, version: 3 }]) {
      assert.throws(() => run(board, 'revise', first, JSON.stringify(invalid)), /same task ID and the next version/);
    }
    board = run(board, 'revise', first, JSON.stringify(next));
    assert.deepEqual(board.tasks, [{ ...next, status: 'assigned' }]);
    for (const action of ['sent', 'running']) board = run(board, action, next);
    board = toReview(board, next);
    assert.throws(() => run(board, 'complete', first, 'Stale'), mismatch);
    assert.equal(run(board, 'complete', next, 'Verified').tasks[0].status, 'done');
  });
}

test('rework keeps priority and dependent tasks wait for the latest version', () => {
  const report = { ...second, id: 'T3', worker: 'C', writes: [], dependsOn: ['T1'] };
  let board = start([first, second, report]);
  board = toReview(run(run(board, 'sent'), 'running'));
  const revised = { ...first, version: 2 };
  assert.throws(() => run(board, 'revise', first, JSON.stringify({ ...revised, dependsOn: ['T3'] })), /Dependency cycle/);
  board = run(board, 'revise', first, JSON.stringify(revised));
  assert.deepEqual(board.tasks.map(t => [t.id, t.status]), [
    ['T1', 'assigned'], ['T2', 'queued'], ['T3', 'queued'],
  ]);
  assert.equal(board.tasks[0].startHash, undefined);
  assert.equal(board.tasks[0].verifiedHash, undefined);
  for (const action of ['sent', 'running']) board = run(board, action, revised);
  board = toReview(board, revised);
  assert.throws(() => run(board, 'complete', first, 'stale'), mismatch);
  board = run(board, 'complete', revised, 'ok');
  assert.deepEqual(board.tasks.map(t => t.status), ['done', 'assigned', 'assigned']);
});

test('cancelling a queued task requires a reason and does not satisfy dependencies', () => {
  const child = { ...second, id: 'T3', worker: 'C', writes: [], dependsOn: ['T2'] };
  const board = start([first, second, child]);
  for (const [target, reason] of [[first, 'active'], [second, ' '], [{ ...second, version: 2 }, 'old']]) {
    assert.throws(() => run(board, 'cancel-task', target, reason));
  }
  assert.throws(() => run({ ...board, mode: 'paused' }, 'cancel-task', second, 'later'), /paused during handoff/);
  const cancelled = run(board, 'cancel-task', second, 'superseded');
  assert.deepEqual(cancelled.tasks[1], { ...second, status: 'cancelled', cancelReason: 'superseded' });
  assert.equal(cancelled.tasks[2].status, 'queued');
  const resumed = run(cancelled, 'revise', child, JSON.stringify({ ...child, dependsOn: [], version: 2 }));
  assert.equal(resumed.tasks[2].status, 'assigned');
  assert.throws(() => run(resumed, 'sent', child), mismatch);
});

test('a review hold preserves an existing independent assignment but stops further work', () => {
  const other = { ...first, id: 'T3', writes: ['other.js'] };
  const later = { ...first, id: 'T4', writes: [] };
  let board = toReview(run(run(start(), 'sent'), 'running'));
  board = applyCommand(board, ['enqueue', 'D3', JSON.stringify([other, later])]);
  board = run(board, 'block', first, 'investigate');
  assert.deepEqual(board.tasks.map(t => t.status), ['blocked', 'queued', 'assigned', 'queued']);
  for (const action of ['sent', 'running']) board = run(board, action, other);
  board = run(toReview(board, other), 'complete', other, 'done');
  assert.deepEqual(board.tasks.map(t => t.status), ['blocked', 'queued', 'done', 'queued']);
  board = applyCommand(run(board, 'unblock'), ['promote', 'D3']);
  assert.deepEqual(board.tasks.map(t => t.status), ['review', 'queued', 'done', 'assigned']);
});

test('a confirmed failure in review cannot reuse the rejected approval', () => {
  const review = toReview(run(run(start(), 'sent'), 'running'));
  const failed = run(review, 'fail', first, 'Test output shows an error');
  assert.throws(() => run(failed, 'unblock'), /revise/);
  assert.throws(() => run(failed, 'complete', first, 'Passed'), /blocked/);
  const revised = run(failed, 'revise', first, JSON.stringify({ ...first, version: 2 }));
  assert.deepEqual(revised.tasks.map(t => t.status), ['assigned', 'queued']);
  assert.equal(revised.tasks[0].verifiedHash, undefined);
});
