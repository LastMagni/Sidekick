import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { planQueue } from '../tools/board.mjs';
import {
  fileChanges, scanHeldOutputs, scanWorkspace, scanWorkspaceParallel, taskHash, workerProof, workspaceInputs,
} from '../tools/files.mjs';

const median = samples => +samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)].toFixed(2);
async function measure(run) {
  await run();
  const samples = [];
  for (let i = 0; i < 5; ++i) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

// Exclude setup and cleanup from timing. All inputs live in disposable directories.
async function scenario(count, kib) {
  const root = mkdtempSync(join(tmpdir(), 'workspace-bench-'));
  try {
    const path = join(root, '.ai', 'board.json');
    const name = i => 'src' + Math.floor(i / 128) + '/asset-' + i + '.bin';
    const data = Buffer.alloc(kib * 1024, 37);
    for (let i = 0; i < count; ++i) {
      if (i % 128 === 0) mkdirSync(join(root, 'src' + i / 128));
      data.writeUInt32LE(i);
      writeFileSync(join(root, name(i)), data);
    }
    const common = { version: 1, goal: 'Scan', acceptance: 'Check', reads: [name(count - 1)] };
    const task = { ...common, id: 'T1', worker: 'A', status: 'running', writes: [name(0)] };
    const board = { director: 'D', mode: 'active', tasks: [task,
      { ...common, id: 'T2', worker: 'B', status: 'queued', writes: [] }] };
    board.fileHashes = scanWorkspace(path, board);
    task.startHash = taskHash(task, board.fileHashes, 'start');
    data.writeUInt32LE(count);
    writeFileSync(join(root, name(0)), data);
    const current = scanWorkspace(path, board);
    const before = taskHash(task, current, 'snapshot');
    const expected = taskHash(task, current, 'verified');
    const changes = fileChanges(board, current);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].path, name(0));
    assert.deepEqual(await scanWorkspaceParallel(path, board), current);
    const scanMs = await measure(() => scanWorkspaceParallel(path, board));
    const workersMs = await measure(() => {
      assert.equal(planQueue(board, workspaceInputs(path, board))[0].reason, null);
    });
    const verifyMs = await measure(async () => {
      const sample = await scanWorkspaceParallel(path, board);
      assert.equal(workerProof(board, task, sample, 'verify', before), expected);
    });
    const holdMs = await measure(() => {
      assert.deepEqual(scanHeldOutputs(path, board, task), { [name(0)]: current[name(0)] });
    });
    console.log(JSON.stringify({ count, MiB: count * kib / 1024, scanMs, workersMs, verifyMs, holdMs }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('Node', process.version, process.platform, 'median ms, 1 warmup + 5 samples');
for (const [count, kib] of [[256, 4], [4096, 4], [12288, 4], [128, 2048]]) await scenario(count, kib);
