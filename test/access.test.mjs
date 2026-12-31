import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateBoard } from '../tools/board.mjs';

const path = 'src/Café.js';
const reader = {
  id: 'T1', version: 1, worker: 'A', status: 'assigned',
  goal: 'Inspect source', acceptance: 'Report findings', writes: [], reads: [path],
};
const writer = { ...reader, id: 'T2', worker: 'B', reads: [], writes: ['SRC\\Cafe\u0301.JS'] };
const validate = (...tasks) => validateBoard({ director: 'D', mode: 'active', tasks });

test('readers can share files and a task can read its own output', () => {
  validate(reader, { ...writer, reads: [path], writes: [] });
  validate({ ...writer, reads: [path] });
});

test('normalized read/write conflicts apply in either order, including blocked tasks', () => {
  for (const status of ['assigned', 'sent', 'running', 'review', 'blocked']) {
    assert.throws(() => validate({ ...reader, status }, writer), /Read\/write conflict.*T1, T2/);
    assert.throws(() => validate({ ...writer, status }, reader), /Read\/write conflict.*T2, T1/);
  }
  assert.throws(() => validate(reader, { ...writer, reads: [path] }), /conflict/);
});

test('completed tasks release both kinds of access', () => {
  const done = { status: 'done', result: 'Verified' };
  validate({ ...reader, ...done }, writer);
  validate({ ...writer, ...done }, reader);
});

test('reads must be an array of valid relative file paths', () => {
  for (const reads of [null, path, {}, [3], [''], ['../x'], ['C:\\x'], ['/x'], ['a//b']]) {
    assert.throws(() => validate({ ...reader, reads }), /task format|file path|relative path/);
  }
});

test('project instructions and board are readable but local session data stays private', () => {
  const reads = ['AGENTS.md', '.ai/board.json'];
  validate({ ...reader, reads });
  for (const file of reads) {
    assert.throws(() => validate({ ...reader, writes: [file] }), /Director-managed path/);
  }
  assert.throws(() => validate({ ...reader, reads: ['.AI\\LOCAL\\sessions.json'] }), /Director-managed path/);
});

test('a writer must wait until both readers are done', () => {
  const done = { status: 'done', result: 'Verified' };
  const first = { ...reader, ...done };
  const second = { ...reader, id: 'T3', worker: 'C', status: 'review' };
  assert.throws(() => validate(first, second, writer), /Read\/write conflict.*T3, T2/);
  validate(first, { ...second, ...done }, writer);
});
