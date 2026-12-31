import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkAction, planQueue, validateBoard } from '../tools/board.mjs';
import { taskHash } from '../tools/files.mjs';
import { complete, enqueue, promote, updateBoard } from '../tools/queue.mjs';

const board = (...tasks) => ({ director: 'D2', mode: 'active', tasks });
const request = (id, worker, overrides = {}) => ({
  id, version: 1, worker, writes: ['src/shared.js'],
  goal: 'Update source', acceptance: 'Verify change', ...overrides,
});
const a = request('T1', 'A');
const b = request('T2', 'B');
const report = { director: 'D2', id: a.id, version: 1, worker: 'A', result: 'Verified' };

test('enqueue preserves the requested scope and dispatches only the first writer', () => {
  const second = { ...b, writes: ['SRC\\Shared.JS'] };
  const initial = board();
  const queued = enqueue(initial, 'D2', [a, second, request('T3', 'C', { writes: ['other.js'] })]);
  assert.deepEqual(initial.tasks, []);
  assert.deepEqual(queued.tasks.map(t => t.status), ['assigned', 'queued', 'assigned']);
  assert.deepEqual(queued.tasks[1], { ...second, status: 'queued' });
  assert.match(planQueue(queued)[0].reason, /Write conflict.*T1, T2/);
  assert.equal(validateBoard(queued).get('B'), null);
  const dispatch = { action: 'dispatch', director: 'D2', version: 1 };
  assert.equal(checkAction(queued, { ...dispatch, id: 'T1', worker: 'A' }), queued.tasks[0]);
  assert.throws(() => checkAction(queued, { ...dispatch, id: 'T2', worker: 'B' }), /while queued/);
});

test('existing claims outrank queued tasks, including during review and manual holds', () => {
  for (const status of ['assigned', 'sent', 'running', 'review', 'blocked']) {
    const current = board({ ...b, status: 'queued' }, { ...a, status });
    assert.equal(promote(current, 'D2'), current);
  }
  const manual = board({ ...a, status: 'blocked' });
  assert.equal(promote(manual, 'D2'), manual);
});

test('a busy worker waits even for disjoint files and cannot receive two promotions', () => {
  const queued = enqueue(board({ ...a, status: 'running' }), 'D2', [
    request('T2', 'A', { writes: [] }), request('T3', 'A', { writes: [] }),
  ]);
  assert.deepEqual(queued.tasks.map(t => t.status), ['running', 'queued', 'queued']);
  assert.match(planQueue(queued)[0].reason, /Worker A.*T1/);
  queued.tasks[0].status = 'review';
  const next = complete(queued, report);
  assert.deepEqual(next.tasks.map(t => t.status), ['done', 'assigned', 'queued']);
  assert.equal(promote(next, 'D2'), next);
});

test('queue respects normalized read/write conflicts in both directions and shares reads', () => {
  const reader = { ...a, reads: ['src/Café.js'], writes: [] };
  const writer = { ...b, writes: ['SRC\\Cafe\u0301.JS'] };
  for (const order of [[reader, writer], [writer, reader]]) {
    const queued = enqueue(board(), 'D2', order);
    assert.match(planQueue(queued)[0].reason, /Read\/write conflict/);
  }
  const both = enqueue(board(), 'D2', [reader, { ...reader, id: 'T2', worker: 'B' }]);
  assert.deepEqual(both.tasks.map(t => t.status), ['assigned', 'assigned']);
});

test('waiting does not hide duplicate IDs, invalid scopes or a forged status', () => {
  const active = board({ ...a, status: 'assigned' });
  for (const bad of [
    { ...a, version: 2 }, { ...b, status: 'sent' }, { ...b, result: 'Forged' },
    { ...b, writes: [...b.writes, '../outside'] }, { ...b, reads: ['.ai/local/sessions.json'] },
    { ...b, writes: [...b.writes, 'SRC/SHARED.JS'] }, { ...b, writes: ['.ai/board.json'] },
  ]) assert.throws(() => enqueue(active, 'D2', bad));
  assert.equal(active.tasks.length, 1);
});

test('handoff, stale reports and unreviewed work cannot advance the queue', () => {
  const current = board({ ...a, status: 'review' }, { ...b, status: 'queued' });
  const paused = { ...current, mode: 'paused' };
  assert.throws(() => promote(paused, 'D2'), /paused during handoff/);
  assert.throws(() => complete(paused, report), /paused during handoff/);
  assert.throws(() => enqueue(paused, 'D2', request('T3', 'C')), /paused during handoff/);
  assert.throws(() => promote(current, 'D1'), /Director/);
  for (const change of [{ director: 'D1' }, { version: 2 }, { worker: 'B' }, { result: ' ' }]) {
    assert.throws(() => complete(current, { ...report, ...change }));
  }
  assert.throws(() => complete(board({ ...a, status: 'running' }), report), /while running/);
  assert.deepEqual(current.tasks.map(t => t.status), ['review', 'queued']);
});

function temporaryBoard(t) {
  const dir = mkdtempSync(join(tmpdir(), 'board-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.CODEX_THREAD_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = previous;
  });
  process.env.CODEX_THREAD_ID = 'fixture-director';
  const state = join(dir, '.ai');
  mkdirSync(join(state, 'local'), { recursive: true });
  writeFileSync(join(state, 'local', 'sessions.json'), JSON.stringify({
    projectId: 'fixture', directors: { D2: 'fixture-director' }, workers: { A: 'worker-a', B: 'worker-b' },
  }));
  return join(state, 'board.json');
}

test('a single completion persists both state changes and rejected commands leave the file intact', t => {
  const path = temporaryBoard(t);
  const read = () => readFileSync(path, 'utf8');
  writeFileSync(path, JSON.stringify(board()));
  updateBoard(path, ['enqueue', 'D2', JSON.stringify(a)]);
  const args = ['D2', 'T1', '1', 'A'];
  for (const action of ['sent', 'running']) updateBoard(path, [action, ...args]);
  const active = JSON.parse(read()).tasks[0];
  const startHash = taskHash(active, {}, 'start');
  const verifiedHash = taskHash(active, {}, 'verified');
  updateBoard(path, ['started', ...args, startHash]);
  updateBoard(path, ['review', ...args, verifiedHash]);
  updateBoard(path, ['enqueue', 'D2', JSON.stringify(b)]);
  const before = read();
  assert.equal(JSON.parse(before).tasks[1].status, 'queued');
  assert.throws(() => updateBoard(path, ['complete', 'D2', 'T1', '2', 'A', 'Old']), /version/);
  assert.equal(read(), before);
  const cmd = ['complete', 'D2', 'T1', '1', 'A', 'Verified'];
  updateBoard(path, cmd);
  const saved = read();
  const [done, { workerBinding, ...assigned }] = JSON.parse(saved).tasks;
  assert.ok(workerBinding);
  assert.deepEqual(done, { ...a, status: 'done', result: 'Verified', startHash, verifiedHash });
  assert.deepEqual(assigned, { ...b, status: 'assigned' });
  assert.throws(() => updateBoard(path, cmd), /while done/);
  assert.deepEqual(updateBoard(path, ['promote', 'D2']), []);
  assert.equal(read(), saved);
});

test('an existing staging file prevents a second writer from replacing the board', t => {
  const path = temporaryBoard(t);
  const original = JSON.stringify(board({ ...a, status: 'done', result: 'Verified' }, { ...b, status: 'queued' }));
  writeFileSync(path, original);
  writeFileSync(path + '.tmp', 'in progress');
  assert.throws(() => updateBoard(path, ['promote', 'D2']), { code: 'EEXIST' });
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.equal(readFileSync(path + '.tmp', 'utf8'), 'in progress');
});

test('each completion promotes only the next writer for a shared path', () => {
  const c = request('T3', 'C');
  const queued = enqueue(board(), 'D2', [a, b, c]);
  assert.deepEqual(queued.tasks.map(task => task.status), ['assigned', 'queued', 'queued']);

  queued.tasks[0].status = 'review';
  const afterFirst = complete(queued, report);
  assert.deepEqual(afterFirst.tasks.map(task => task.status), ['done', 'assigned', 'queued']);

  afterFirst.tasks[1].status = 'review';
  const afterSecond = complete(afterFirst, { ...report, id: b.id, worker: b.worker });
  assert.deepEqual(afterSecond.tasks.map(task => task.status), ['done', 'done', 'assigned']);
});

test('a later reader waits for the queued writer on the same path', () => {
  const readOnly = { reads: b.writes, writes: [] };
  const first = { ...a, ...readOnly };
  const last = request('T3', 'C', readOnly);
  const queued = enqueue(board(), 'D2', [first, b, last]);
  assert.deepEqual(queued.tasks.map(task => task.status), ['assigned', 'queued', 'queued']);

  queued.tasks[0].status = 'review';
  const afterReader = complete(queued, report);
  assert.deepEqual(afterReader.tasks.map(task => task.status), ['done', 'assigned', 'queued']);

  afterReader.tasks[1].status = 'review';
  const afterWriter = complete(afterReader, { ...report, id: b.id, worker: b.worker });
  assert.deepEqual(afterWriter.tasks.map(task => task.status), ['done', 'done', 'assigned']);
});

test('handoff preserves the running writer and its queued successor', () => {
  const tasks = [{ ...a, status: 'running' }, { ...b, status: 'queued' }];
  const expected = structuredClone(tasks);
  let current = { ...board(...tasks), mode: 'paused' };

  for (const director of ['D2', 'D3']) {
    current = { ...current, director };
    assert.throws(() => promote(current, director), /paused during handoff/);
    assert.deepEqual(current.tasks, expected);
  }

  const resumed = { ...current, mode: 'active' };
  assert.deepEqual(promote(resumed, 'D3').tasks, expected);
});

test('only the new director can complete the writer and dispatch its successor', () => {
  const current = {
    ...board({ ...a, status: 'review' }, { ...b, status: 'queued' }),
    director: 'D3',
  };
  const original = structuredClone(current);
  assert.throws(() => complete(current, report), /Director mismatch/);
  assert.deepEqual(current, original);

  const next = complete(current, { ...report, director: 'D3' });
  assert.deepEqual(next.tasks, [
    { ...a, status: 'done', result: report.result },
    { ...b, status: 'assigned' },
  ]);
  const dispatch = { action: 'dispatch', id: b.id, version: b.version, worker: b.worker };
  assert.throws(() => checkAction(next, { ...dispatch, director: 'D2' }), /Director mismatch/);
  assert.strictEqual(checkAction(next, { ...dispatch, director: 'D3' }), next.tasks[1]);
});

test('dependencies do not reserve the prerequisite worker or file and wait for every approval', () => {
  const dependent = { ...b, worker: 'A', dependsOn: ['T1', 'T3'] };
  const third = request('T3', 'C', { writes: ['other.js'] });
  const waiting = enqueue(board(), 'D2', [dependent, a, third]);
  assert.deepEqual(waiting.tasks.map(t => t.status), ['queued', 'assigned', 'assigned']);
  assert.match(planQueue(waiting)[0].reason, /T1\/v1.*T3\/v1/);
  waiting.tasks[1].status = 'review';
  const partial = complete(waiting, report);
  assert.equal(partial.tasks[0].status, 'queued');
  partial.tasks[2].status = 'review';
  const next = complete(partial, { ...report, id: 'T3', worker: 'C' });
  assert.equal(next.tasks[0].status, 'assigned');
});

test('invalid dependencies and pre-filled evidence are rejected before assignment', () => {
  for (const dependsOn of ['T1', null, ['T1', 'T1'], ['missing'], ['T2']]) {
    assert.throws(() => enqueue(board(), 'D2', [a, { ...b, dependsOn }]), /[Dd]ependency/);
  }
  assert.throws(() => enqueue(board(), 'D2', [
    { ...a, dependsOn: ['T2'] }, { ...b, dependsOn: ['T1'] },
  ]), /Dependency cycle/);
  for (const key of ['startHash', 'verifiedHash', 'heldHashes', 'cancelReason', 'workerBinding', 'waitingForWorker']) {
    assert.throws(() => enqueue(board(), 'D2', { ...a, [key]: 'forged' }), /New tasks/);
  }
  assert.throws(() => validateBoard(board(
    { ...a, status: 'running' }, { ...b, writes: [], status: 'assigned', dependsOn: ['T1'] },
  )), /Unfinished dependency/);
});

test('a missing input lets the producer proceed and the queued reader be cancelled', t => {
  const path = temporaryBoard(t);
  writeFileSync(path, JSON.stringify(board()));
  const reader = { ...b, reads: ['input.js'], writes: [] };
  updateBoard(path, ['enqueue', 'D2', JSON.stringify(reader)]);
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(read().tasks[0].status, 'queued');
  assert.ok(!Object.hasOwn(read(), 'fileHashes'));
  updateBoard(path, ['enqueue', 'D2', JSON.stringify({ ...a, writes: ['input.js'] })]);
  assert.deepEqual(read().tasks.map(t => t.status), ['queued', 'assigned']);
  const saved = read();
  updateBoard(path, ['cancel-task', 'D2', 'T2', '1', 'B', 'no longer needed']);
  assert.equal(read().tasks[0].status, 'cancelled');
  assert.deepEqual(read().fileHashes, saved.fileHashes);
});
