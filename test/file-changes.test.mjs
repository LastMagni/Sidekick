import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fileChanges } from '../tools/files.mjs';

const originalHash = 'a'.repeat(64);
const updatedHash = 'b'.repeat(64);
const startingTask = {
  id: 'T1',
  worker: 'A',
  status: 'running',
  startHash: '1'.repeat(64),
  reads: ['src/updated.js', 'src/removed.js'],
  writes: ['test/own.test.mjs'],
};
const parallelTask = {
  id: 'T2',
  worker: 'B',
  status: 'running',
  startHash: '2'.repeat(64),
  writes: ['test/other.test.mjs'],
};
const board = {
  tasks: [startingTask, parallelTask],
  fileHashes: {
    'src/updated.js': originalHash,
    'src/removed.js': originalHash,
  },
};

test('changing or deleting a declared input is rejected', () => {
  const current = { 'src/updated.js': updatedHash };
  assert.deepEqual(fileChanges(board, current), [
    { path: 'src/updated.js', kind: 'Modified', task: undefined, reason: 'Input changed' },
    { path: 'src/removed.js', kind: 'Deleted', task: undefined, reason: 'Input changed' },
  ]);
});

test('adding a file outside the write scope is rejected', () => {
  const current = { ...board.fileHashes, 'src/unrelated.js': updatedHash };
  assert.deepEqual(fileChanges(board, current), [
    { path: 'src/unrelated.js', kind: 'Added', task: undefined, reason: 'Outside write scope' },
  ]);
});

test('the start check rejects early writes by the starting task but permits parallel writes', () => {
  const [ownPath] = startingTask.writes;
  const [otherPath] = parallelTask.writes;
  const current = { ...board.fileHashes, [ownPath]: updatedHash, [otherPath]: updatedHash };
  const ownChange = { path: ownPath, kind: 'Added', task: startingTask.id, reason: undefined };
  const otherChange = { path: otherPath, kind: 'Added', task: parallelTask.id, reason: undefined };

  assert.deepEqual(fileChanges(board, current, startingTask), [
    { ...ownChange, reason: 'Changed before start' },
    otherChange,
  ]);
  assert.deepEqual(fileChanges(board, current), [ownChange, otherChange]);
});

test('a write is rejected after the same task has entered review', () => {
  const [path] = parallelTask.writes;
  const baseline = { ...board.fileHashes, [path]: originalHash };
  const reviewing = {
    ...board,
    tasks: [startingTask, { ...parallelTask, status: 'review' }],
    fileHashes: baseline,
  };

  assert.deepEqual(fileChanges(reviewing, { ...baseline, [path]: updatedHash }), [
    { path, kind: 'Modified', task: parallelTask.id, reason: 'Changed after review' },
  ]);
});
