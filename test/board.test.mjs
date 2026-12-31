import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkAction, validateBoard } from '../tools/board.mjs';

function makeTask(overrides = {}) {
  return {
    id: 'T100',
    version: 2,
    worker: 'A',
    status: 'assigned',
    writes: ['test/board.test.mjs'],
    goal: 'Verify board rules',
    acceptance: 'Run the board tests',
    ...overrides,
  };
}

function makeBoard(...tasks) {
  return { director: 'D2', mode: 'active', tasks };
}

const dispatch = {
  action: 'dispatch',
  director: 'D2',
  id: 'T100',
  version: 2,
  worker: 'A',
};
const review = { ...dispatch, action: 'review' };

test('dispatch accepts an assigned task and review accepts a task awaiting review', () => {
  const assigned = makeTask();
  const awaitingReview = makeTask({ status: 'review' });

  assert.strictEqual(checkAction(makeBoard(assigned), dispatch), assigned);
  assert.strictEqual(checkAction(makeBoard(awaitingReview), review), awaitingReview);
});

test('handoff pauses both dispatch and review', () => {
  const dispatchBoard = { ...makeBoard(makeTask()), mode: 'paused' };
  const reviewBoard = { ...makeBoard(makeTask({ status: 'review' })), mode: 'paused' };

  assert.throws(() => checkAction(dispatchBoard, dispatch), /paused during handoff/);
  assert.throws(() => checkAction(reviewBoard, review), /paused during handoff/);
});

for (const [reason, overrides, expected] of [
  ['a previous Director', { director: 'D1' }, /Director mismatch/],
  ['an older task version', { version: 1 }, /Task ID, version or Worker mismatch/],
  ['a different Worker', { worker: 'B' }, /Task ID, version or Worker mismatch/],
  ['an unknown task', { id: 'T999' }, /Task ID, version or Worker mismatch/],
]) {
  test(`dispatch rejects ${reason}`, () => {
    assert.throws(() => checkAction(makeBoard(makeTask()), { ...dispatch, ...overrides }), expected);
  });
}

test('a sent task cannot be dispatched again or reviewed yet', () => {
  const board = makeBoard(makeTask({ status: 'sent' }));

  assert.throws(() => checkAction(board, dispatch), /Cannot run dispatch while sent/);
  assert.throws(() => checkAction(board, review), /Cannot run review while sent/);
});

test('active tasks cannot claim the same Windows path with different case and separators', () => {
  const board = makeBoard(
    makeTask(),
    makeTask({ id: 'T101', worker: 'B', writes: ['TEST\\Board.test.mjs'] }),
  );

  assert.throws(() => validateBoard(board), /Write conflict.*T100, T101/);
});

test('a blocked task keeps its write path reserved and cannot be dispatched', () => {
  const blocked = makeTask({ status: 'blocked' });
  const competing = makeTask({ id: 'T101', worker: 'B' });

  assert.throws(() => validateBoard(makeBoard(blocked, competing)), /Write conflict.*T100, T101/);
  assert.throws(() => checkAction(makeBoard(blocked), dispatch), /Cannot run dispatch while blocked/);
});

test('a completed task releases its write path for a new assignment', () => {
  const completed = makeTask({ status: 'done', acceptance: undefined, result: 'Board tests passed' });
  const assigned = makeTask({ id: 'T101', version: 1, worker: 'B' });
  const board = makeBoard(completed, assigned);

  assert.doesNotThrow(() => validateBoard(board));
  assert.strictEqual(
    checkAction(board, { ...dispatch, id: 'T101', version: 1, worker: 'B' }),
    assigned,
  );
});

test('dispatch checks both Worker occupancy and shared inputs before sending', () => {
  const assigned = makeTask({ reads: ['src/input.js'] });
  const other = makeTask({ id: 'T101', status: 'running', writes: ['src/output.js'] });
  assert.throws(() => checkAction(makeBoard(assigned, other), dispatch), /Worker A assigned twice/);

  const independent = { ...other, worker: 'B', reads: ['src/input.js'] };
  assert.strictEqual(checkAction(makeBoard(assigned, independent), dispatch), assigned);
  const conflict = { ...independent, writes: ['SRC/INPUT.JS'] };
  assert.throws(() => checkAction(makeBoard(assigned, conflict), dispatch), /Read\/write conflict/);
});

test('a report arriving first releases its Worker but preserves its files until approval', () => {
  const running = makeTask({ status: 'running' });
  const report = makeTask({ id: 'T101', worker: 'B', status: 'review', writes: ['src/b.js'] });
  const board = makeBoard(running, report);
  const workers = validateBoard(board);
  assert.equal(workers.get('A'), running);
  assert.equal(workers.get('B'), null);
  assert.equal(checkAction(board, { ...review, id: 'T101', worker: 'B' }), report);

  const next = makeTask({ id: 'T102', worker: 'B', writes: [], reads: ['src/b.js'] });
  const request = { ...dispatch, id: 'T102', worker: 'B' };
  assert.throws(() => checkAction(makeBoard(running, report, next), request), /conflict/);
  const approved = { ...report, status: 'done', result: 'Verified' };
  assert.equal(checkAction(makeBoard(running, approved, next), request), next);
  assert.equal(running.status, 'running');
});

test('review rejects a previous Director, an older version, and a different Worker', () => {
  const task = makeTask({ status: 'review' });
  const board = makeBoard(task);

  assert.throws(
    () => checkAction(board, { ...review, director: 'D1' }),
    /Director mismatch/,
  );
  assert.throws(
    () => checkAction(board, { ...review, version: 1 }),
    /Task ID, version or Worker mismatch/,
  );
  assert.throws(
    () => checkAction(board, { ...review, worker: 'B' }),
    /Task ID, version or Worker mismatch/,
  );
  assert.strictEqual(checkAction(board, review), task);
});

test('dispatch rejects both workers when their assignments share a write path', () => {
  const a = makeTask({ writes: ['src/shared.js'] });
  const b = makeTask({ id: 'T101', worker: 'B', writes: ['src/shared.js'] });
  const dispatchB = { ...dispatch, id: b.id, worker: b.worker };
  const conflicting = makeBoard(a, b);
  const conflict = { message: 'Write conflict: src/shared.js (T100, T101)' };

  assert.throws(() => checkAction(conflicting, dispatch), conflict);
  assert.throws(() => checkAction(conflicting, dispatchB), conflict);

  const separate = { ...b, writes: ['src/other.js'] };
  const independent = makeBoard(a, separate);
  assert.strictEqual(checkAction(independent, dispatch), a);
  assert.strictEqual(checkAction(independent, dispatchB), separate);
});

test('dispatch allows a follow-up writer only after the first task is done', () => {
  const a = makeTask();
  const b = makeTask({ id: 'T101', worker: 'B', writes: a.writes });
  const dispatchB = { ...dispatch, id: b.id, worker: b.worker };

  for (const status of ['sent', 'running', 'review']) {
    const board = makeBoard({ ...a, status }, b);
    assert.throws(() => checkAction(board, dispatchB), /Write conflict/, status);
  }

  const completed = makeBoard({ ...a, status: 'done', result: 'Verified' }, b);
  assert.strictEqual(checkAction(completed, dispatchB), b);
});

test('board rejects two versions of the same task during reassignment', () => {
  const previous = makeTask({ version: 1, status: 'review', writes: [] });
  const reassigned = makeTask({ id: previous.id, version: 2, worker: 'B', writes: [] });

  assert.doesNotThrow(() => validateBoard(makeBoard(previous)));
  assert.doesNotThrow(() => validateBoard(makeBoard(reassigned)));
  assert.throws(() => validateBoard(makeBoard(previous, reassigned)), {
    message: `Missing or duplicate task ID: ${previous.id}`,
  });
});

test('review after reassignment requires both the current version and worker', () => {
  const previous = makeTask({ version: 1, worker: 'A', status: 'review' });
  const original = { ...review, version: 1, worker: 'A' };
  assert.strictEqual(checkAction(makeBoard(previous), original), previous);

  const current = { ...previous, version: 2, worker: 'B' };
  const board = makeBoard(current);
  const mismatch = /Task ID, version or Worker mismatch/;
  assert.throws(() => checkAction(board, original), mismatch);
  assert.throws(() => checkAction(board, { ...original, worker: 'B' }), mismatch);
  assert.throws(() => checkAction(board, { ...original, version: 2 }), mismatch);
  assert.strictEqual(checkAction(board, { ...original, version: 2, worker: 'B' }), current);
});

test('dispatch and review reject a completed task even when the request matches', () => {
  const completed = makeTask({ status: 'done', result: 'Verified' });
  const board = makeBoard(completed);

  assert.throws(() => checkAction(board, dispatch), {
    message: 'Cannot run dispatch while done',
  });
  assert.throws(() => checkAction(board, review), {
    message: 'Cannot run review while done',
  });
});
