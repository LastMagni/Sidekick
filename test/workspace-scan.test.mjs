import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lockInfo, withBoardLock } from '../tools/board-lock.mjs';
import { planQueue } from '../tools/board.mjs';
import {
  checkFiles, scanHeldOutputs, scanWorkspace, scanWorkspaceParallel, taskHash, trackFiles, workerProof, workspaceInputs,
} from '../tools/files.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'board-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, '.ai', 'board.json');
  const file = name => join(root, name);
  for (const dir of ['.ai', 'src', 'build/keep', 'node_modules']) mkdirSync(file(dir), { recursive: true });
  const write = (name, bytes) => writeFileSync(file(name), bytes);
  write('.ai/file-policy.json', JSON.stringify({ include: ['build/keep'] }));
  write('build/keep/input', 'manual');
  write('build/generated', 'ignore');
  write('node_modules/ignored', 'ignore');
  write('src/a', Buffer.from([0, 0xff, 0]));
  write('src/b', 'old');
  write('other', 'other');
  const task = { id: 'T1', worker: 'A', version: 1, status: 'running', reads: ['build/keep/input'],
    writes: ['SRC\\a', 'src/b', 'added'], goal: 'Build', acceptance: 'Pass' };
  const board = { director: 'D', mode: 'active', tasks: [task] };
  const assign = () => {
    board.fileHashes = scanWorkspace(path, board);
    board.filePolicyHash = sha(file('.ai/file-policy.json'));
    task.startHash = taskHash(task, board.fileHashes, 'start');
  };
  return { path, file, write, board, task, assign };
}
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');

test('parallel and serial scans agree with direct hashes for small, empty, binary and multi-buffer files', async t => {
  const { path, file, write, board, task, assign } = fixture(t);
  for (let i = 0; i < 300; i++) write('src/f' + i, Buffer.alloc(i, i % 256));
  for (const n of [262143, 262144, 262145, 1050017]) write('src/large' + n, Buffer.alloc(n, 67));
  assign();
  const current = await scanWorkspaceParallel(path, board);
  assert.deepEqual(Object.keys(current), Object.keys(board.fileHashes));
  assert.deepEqual(current, board.fileHashes);
  assert.equal(Object.keys(current).length, 308);
  for (const [name, value] of Object.entries(current)) assert.equal(value, sha(file(name)));
  const snapshot = workerProof(board, task, current, 'snapshot');
  assert.equal(snapshot, taskHash(task, current, 'snapshot'));
  assert.equal(workerProof(board, task, current, 'verify', snapshot), taskHash(task, current, 'verified'));
  write('src/a', Buffer.from([0, 254, 0]));
  assert.throws(() => workerProof(board, task, scanWorkspace(path, board), 'verify', snapshot), /during verification/);
  const fixed = new Date('2025-01-01T00:00:00Z');
  utimesSync(file('other'), fixed, fixed);
  const before = await scanWorkspaceParallel(path, board);
  write('other', 'OTHER');
  utimesSync(file('other'), fixed, fixed);
  const after = await scanWorkspaceParallel(path, board);
  assert.notEqual(after.other, before.other);
  assert.deepEqual(after, scanWorkspace(path, board));
  assert.throws(() => workerProof(board, task, after, 'snapshot'), /Outside write scope.*other/);
});

test('the selective hold matches full hashing for added, deleted and modified files without absorbing outside changes', t => {
  const { path, file, write, board, task, assign } = fixture(t);
  assign();
  write('src/a', 'edited');
  renameSync(file('src/b'), file('added'));
  write('other', 'OTHER');
  const hold = { ...board, tasks: [{ ...task, status: 'blocked', blockedFrom: 'running' }] };
  const full = scanWorkspace(path, board);
  const subset = scanHeldOutputs(path, board, task);
  assert.deepEqual(subset, { 'src/a': full['src/a'], added: full.added });
  const next = trackFiles(board, hold, subset, 'block');
  assert.deepEqual(next, trackFiles(board, hold, full, 'block'));
  assert.deepEqual(next.tasks[0].heldHashes, subset);
  assert.throws(() => checkFiles(path, next), /Outside write scope.*other/);
  assert.deepEqual(scanHeldOutputs(path, board, { ...task, startHash: undefined }), {});
  write('other', 'other');
  write('added', 'new');
  assert.throws(() => checkFiles(path, next), /Changed while blocked/);
});

test('queue input checks follow the full scan for missing, normalized, excluded and restored paths', t => {
  const { path, file, board, task, write, assign } = fixture(t);
  assign();
  const request = { ...task, id: 'T2', worker: 'B', status: 'queued', writes: [] };
  board.tasks.push(request);
  for (const reads of [['BUILD\\KEEP/input'], ['build/generated'], ['new'], ['node_modules/ignored']]) {
    request.reads = reads;
    assert.deepEqual(planQueue(board, workspaceInputs(path, board)), planQueue(board, scanWorkspace(path, board)));
  }
  request.reads = ['NEW'];
  write('new', 'ok');
  assert.equal(planQueue(board, workspaceInputs(path, board))[0].reason, null);
  rmSync(file('new'));
  assert.match(planQueue(board, workspaceInputs(path, board))[0].reason, /Waiting for input/);
  write('.ai/file-policy.json', '{}');
  assert.throws(() => workspaceInputs(path, board), /during assignment/);
  assert.throws(() => scanHeldOutputs(path, board, task), /during assignment/);
});

test('an asynchronous board lock survives a pending scan and releases on success and rejection', async t => {
  const { path } = fixture(t);
  for (const fail of [false, true]) {
    let resume;
    const pause = new Promise(resolve => { resume = resolve; });
    const result = withBoardLock(path, async () => {
      await pause;
      assert.equal(lockInfo(path).pid, process.pid);
      if (fail) throw new Error('scan failed');
      return 'ok';
    });
    assert.throws(() => withBoardLock(path, () => {}), /board is locked/);
    resume();
    if (fail) await assert.rejects(result, /scan failed/);
    else assert.equal(await result, 'ok');
    assert.equal(existsSync(path + '.lock'), false);
  }
});

test('policy drift during a parallel scan rejects the entire result', { skip: availableParallelism() < 2 }, async t => {
  const { path, board, write, assign } = fixture(t);
  for (let i = 0; i < 260; i++) write('src/' + i, 'x');
  assign();
  const scanning = scanWorkspaceParallel(path, board);
  write('.ai/file-policy.json', '{}');
  await assert.rejects(scanning, /[Ff]ile policy/);
});

test('ambiguous normalized names stop inspection even on an idle board', async t => {
  const { path, write, file } = fixture(t);
  write('src/Cafe\u0301.data', 'first');
  write('src/Caf\u00e9.data', 'second');
  const empty = { tasks: [] };
  if (readFileSync(file('src/Cafe\u0301.data'), 'utf8') === 'second') {
    return t.skip('The filesystem normalizes Unicode filenames.');
  }
  assert.throws(() => scanWorkspace(path, empty), /Duplicate path/);
  assert.throws(() => workspaceInputs(path, empty), /Duplicate path/);
  await assert.rejects(scanWorkspaceParallel(path, empty), /Duplicate path/);
});
