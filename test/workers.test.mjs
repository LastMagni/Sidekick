import assert from 'node:assert/strict';
import { test } from 'node:test';

import { indexWorkers } from '../tools/workers.mjs';

test('indexes an empty task list', () => {
  assert.deepStrictEqual(indexWorkers([]), new Map());
});

for (const status of ['assigned', 'sent', 'running', 'blocked']) {
  test(`${status} occupies the worker and prevents another assignment`, () => {
    const task = { id: 'T100', worker: 'A', status };
    assert.strictEqual(indexWorkers([task]).get('A'), task);

    const other = { id: 'T101', worker: 'A', status: 'assigned' };
    for (const tasks of [[task, other], [other, task]]) {
      assert.throws(() => indexWorkers(tasks), /Worker A.*(?:T100.*T101|T101.*T100)/);
    }
  });
}

for (const status of ['review', 'done']) {
  test(`${status} registers the worker without occupying them, in either task order`, () => {
    const released = { id: 'T100', worker: 'A', status };
    const active = { id: 'T101', worker: 'A', status: 'running' };

    assert.deepStrictEqual([...indexWorkers([released])], [['A', null]]);
    for (const tasks of [[released, active], [active, released]]) {
      const workers = indexWorkers(tasks);
      assert.strictEqual(workers.size, 1);
      assert.strictEqual(workers.get('A'), active);
    }
  });
}

test('two workers can hold assignments, with aliases ordered by first appearance', () => {
  const tasks = Object.freeze([
    Object.freeze({ id: 'T100', worker: 'B', status: 'done' }),
    Object.freeze({ id: 'T101', worker: 'A', status: 'assigned' }),
    Object.freeze({ id: 'T102', worker: 'B', status: 'running' }),
  ]);
  const workers = indexWorkers(tasks);

  assert.deepStrictEqual([...workers.keys()], ['B', 'A']);
  assert.strictEqual(workers.get('B'), tasks[2]);
  assert.strictEqual(workers.get('A'), tasks[1]);
});
