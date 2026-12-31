import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskHash, trackFiles } from '../tools/files.mjs';

const initial = { 'a.js': '1'.repeat(64), 'b.js': '2'.repeat(64) };
const changed = { 'a.js': '3'.repeat(64), 'b.js': '4'.repeat(64) };

function tasks(a, b, current = changed) {
  return [
    { id: 'T1', version: 1, worker: 'A', status: a, writes: ['a.js'] },
    { id: 'T2', version: 1, worker: 'B', status: b, writes: ['b.js'] },
  ].map(task => {
    if (task.status !== 'assigned') task.startHash = taskHash(task, initial, 'start');
    if (task.status === 'review') task.verifiedHash = taskHash(task, current, 'verified');
    return task;
  });
}

function startPair() {
  const assigned = trackFiles({ tasks: [] }, { tasks: tasks('assigned', 'assigned') }, initial, 'enqueue');
  assert.deepEqual(assigned.fileHashes, initial);
  return { ...assigned, tasks: tasks('running', 'running') };
}

test('review updates only the reviewed output and the last completion clears the baseline', () => {
  const pair = startPair();
  const review = trackFiles(pair, { ...pair, tasks: tasks('review', 'running') }, changed, 'review');
  const expected = { ...initial, 'a.js': changed['a.js'] };
  assert.deepEqual(review.fileHashes, expected);

  const latest = { ...changed, 'b.js': '5'.repeat(64) };
  const oneLeft = trackFiles(review, { ...review, tasks: tasks('done', 'running') }, latest, 'complete');
  assert.deepEqual(oneLeft.fileHashes, expected);
  const last = trackFiles(oneLeft, { ...oneLeft, tasks: tasks('done', 'review', latest) }, latest, 'review');
  assert.deepEqual(last.fileHashes, latest);
  const finished = trackFiles(last, { ...last, tasks: tasks('done', 'done') }, latest, 'complete');
  assert.equal(Object.hasOwn(finished, 'fileHashes'), false);
});

test('completion rejects edits to a reviewed output while another worker is running', () => {
  const pair = startPair();
  const review = trackFiles(pair, { ...pair, tasks: tasks('review', 'running') }, changed, 'review');
  const modified = { ...changed, 'a.js': '6'.repeat(64) };
  assert.throws(
    () => trackFiles(review, { ...review, tasks: tasks('done', 'running') }, modified, 'complete'),
    /Changed after review.*a\.js.*T1/,
  );
});
