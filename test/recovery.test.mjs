import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, gitState } from '../tools/checkpoint.mjs';
import { scanFiles, taskHash } from '../tools/files.mjs';
import { updateBoard } from '../tools/queue.mjs';
import { restoreCommand } from '../tools/restore.mjs';
import { withBoardLock } from '../tools/board-lock.mjs';

// Keep the target, synthetic sessions and Git repository inside this fixture.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'director-restore-'));
  const original = process.env.CODEX_THREAD_ID;
  // Keep Git hooks and inherited settings from redirecting writes outside the fixture.
  const inherited = Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key));
  for (const [key] of inherited) delete process.env[key];
  t.after(() => {
    for (const [key, value] of inherited) process.env[key] = value;
    if (original === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = original;
    rmSync(root, { recursive: true, force: true });
  });
  const path = name => join(root, name);
  const bytes = name => readFileSync(path(name));
  const write = (name, value) => writeFileSync(path(name), value);
  const board = '.ai/board.json';
  mkdirSync(path('.ai/local'), { recursive: true });
  write('.ai/local/sessions.json', JSON.stringify({
    projectId: 'fixture', directors: { D1: 'old-session', D2: 'next-session' },
    workers: { A: 'worker-a', B: 'worker-b' },
  }));
  process.env.CODEX_THREAD_ID = 'old-session';
  write(board, JSON.stringify({ director: 'D1', mode: 'active', tasks: [] }));
  const read = () => JSON.parse(bytes(board));
  const run = (action, ...args) => updateBoard(path(board), [action, read().director, ...args]);
  const assign = (writes, extra = {}) => run('enqueue', JSON.stringify({
    id: 'T1', version: 1, worker: 'A', writes, goal: 'Edit', acceptance: 'Test', ...extra,
  }));
  const task = (action, ...args) => run(action, 'T1', '1', 'A', ...args);
  const proof = phase => taskHash(read().tasks[0], scanFiles(root), phase);
  const start = () => {
    task('sent');
    task('running');
    task('started', proof('start'));
  };
  const plan = name => JSON.parse(task('restore-plan', name)[0]);
  const restore = (name, token = plan(name).token) => task('restore', name, token, '--approved', 'user confirmed');
  const git = (...args) => {
    const child = spawnSync('git', ['--no-optional-locks', '-c', 'user.name=Fixture',
      '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false',
      '-c', 'core.hooksPath=.git/no-hooks', ...args], { cwd: root, windowsHide: true });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr.toString());
    return child.stdout.toString().trim();
  };
  return { root, path, bytes, write, read, run, assign, task, proof, start, plan, restore, git };
}

test('a path-specific restore preserves staged, unstaged, untracked and deleted originals across takeover', t => {
  const { path, bytes, write, read, run, assign, task, start, plan, restore, git } = fixture(t);
  const name = 'Task Δ.bin';
  const dirty = Buffer.from([255, 1, 0, 13, 10]);
  git('init', '-q', '-b', 'main');
  write('.gitignore', '/.ai/local/\n');
  write(name, 'committed');
  write('deleted', 'tracked');
  git('add', '--', name, 'deleted', '.gitignore');
  git('commit', '-qm', 'base');
  write(name, 'staged');
  git('add', '--', name);
  write(name, dirty);
  write('untracked', 'private draft');
  write('keep', 'unrelated');
  rmSync(path('deleted'));
  const index = git('ls-files', '--stage');
  const head = git('rev-parse', 'HEAD');
  assign([name, 'untracked', 'new', 'deleted']);
  const baseline = read().history[0].changes[0].checkpoint;
  assert.equal(baseline.git.head, head);
  assert.equal(baseline.git.branch, 'main');
  assert.deepEqual(baseline.files.map(file => file.status), ['MM', '?', 'ignored/absent', '.D']);
  assert.equal(baseline.files[0].hash, digest(dirty));
  assert.equal(baseline.files[3].hash, null);
  assert.equal(git('check-ignore', '.ai/local/recovery/' + digest(dirty)), '.ai/local/recovery/' + digest(dirty));
  start();
  write(name, 'worker output');
  rmSync(path('untracked'));
  write('new', 'generated');
  write('deleted', 'unexpected recreation');
  assert.throws(() => plan(name), /[Bb]lock/);
  task('fail', 'validation failed');
  const held = read();
  const first = plan(name);
  assert.equal(first.after, digest(dirty));
  assert.deepEqual(read(), held);
  assert.throws(() => task('restore', name, first.token, 'reason'), /approval/);
  assert.throws(() => restore('new', first.token), /token/);
  assert.throws(() => restore(name, '0'.repeat(64)), /token/);
  assert.throws(() => plan('keep'), /output path/);
  assert.throws(() => plan('../outside'), /relative path/);
  assert.deepEqual(read(), held);
  run('pause', 'D2');
  assert.throws(() => restore(name, first.token), /paused during handoff/);
  process.env.CODEX_THREAD_ID = 'next-session';
  updateBoard(path('.ai/board.json'), ['takeover', 'D2', 'D1']);
  run('resume');
  assert.throws(() => restore(name, first.token), /token/);
  process.env.CODEX_THREAD_ID = 'worker-a';
  assert.throws(() => plan(name), /session/);
  process.env.CODEX_THREAD_ID = 'next-session';
  restore(name);
  assert.deepEqual(bytes(name), dirty);
  assert.equal(bytes('new').toString(), 'generated');
  assert.equal(bytes('.ai/local/recovery/' + read().history.at(-1).restore.archive).toString(), 'worker output');
  assert.throws(() => task('unblock'), /revise/);
  restore('untracked');
  restore('new');
  restore('deleted');
  assert.equal(bytes('untracked').toString(), 'private draft');
  assert.equal(bytes('keep').toString(), 'unrelated');
  assert.ok(!existsSync(path('new')) && !existsSync(path('deleted')));
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('ls-files', '--stage'), index);
  assert.equal(git('show', ':' + name), 'staged');
  assert.equal(read().history.filter(entry => entry.action === 'restore').length, 4);
  assert.doesNotMatch(JSON.stringify(read()), /worker output|private draft|old-session|next-session|worker-a/);
  task('revise', JSON.stringify({
    id: 'T1', version: 2, worker: 'B', writes: [name], goal: 'Fix', acceptance: 'Retest',
  }), 'retry after restore');
  assert.equal(read().tasks[0].status, 'assigned');
  assert.equal(read().tasks[0].startHash, undefined);
  assert.equal(read().history.at(-1).changes[0].checkpoint.files[0].hash, digest(dirty));
  assert.throws(() => restore(name, first.token), /version/);
});

test('a stale working file, damaged snapshot, changed index or changed HEAD prevents recovery', t => {
  const { path, write, read, assign, start, task, plan, restore, git, bytes } = fixture(t);
  git('init', '-q', '-b', 'main');
  write('out', 'old');
  assign(['out']);
  assert.equal(read().history[0].changes[0].checkpoint.git.head, null);
  start();
  write('out', 'new');
  task('block', 'suspended');
  const before = read();
  const token = plan('out').token;
  write('out', 'usr');
  assert.throws(() => restore('out', token), /while blocked/);
  assert.equal(bytes('out').toString(), 'usr');
  write('out', 'new');
  const backup = '.ai/local/recovery/' + digest('old');
  write(backup, 'bad');
  assert.throws(() => restore('out', token), /[Cc]orrupt/);
  rmSync(path(backup));
  assert.throws(() => plan('out'), /[Cc]orrupt/);
  write(backup, 'old');
  git('add', '--', 'out');
  assert.throws(() => restore('out', token), /index/);
  git('rm', '--cached', '-q', '--', 'out');
  git('commit', '--allow-empty', '-qm', 'advance');
  assert.throws(() => restore('out', token), /HEAD/);
  assert.equal(bytes('out').toString(), 'new');
  assert.deepEqual(read(), before);
});

test('an index edit before started invalidates the assignment even when working bytes match', t => {
  const { git, write, read, assign, task, proof, path } = fixture(t);
  git('init', '-q', '-b', 'main');
  mkdirSync(path('nested'));
  write('nested/out', 'stage one');
  git('add', '--', 'nested/out');
  write('nested/out', 'stage two');
  const scope = gitState(path('nested'));
  assert.equal(scope.files.get('out').status, 'AM');
  assert.match(scope.files.get('out').index, /^100644 /);
  assign(['nested/out']);
  task('sent');
  task('running');
  const before = read();
  const start = proof('start');
  git('add', '--', 'nested/out');
  assert.throws(() => task('started', start), /index/);
  assert.deepEqual(read(), before);
});

test('without Git, a held review can be restored only after explicit approval and must be revised', t => {
  const { write, bytes, read, assign, start, task, plan, restore, proof } = fixture(t);
  write('shared', 'before');
  assign(['shared']);
  assert.equal(read().history[0].changes[0].checkpoint.git, null);
  start();
  write('shared', 'edited');
  task('review', proof('verified'));
  assert.throws(() => plan('shared'), /[Bb]lock/);
  task('block', 'needs correction');
  const { token } = plan('shared');
  assert.throws(() => task('restore', 'shared', token, '--approved', ' '), /approval/);
  restore('shared', token);
  assert.equal(bytes('shared').toString(), 'before');
  assert.equal(read().fileHashes.shared, digest('before'));
  assert.equal(read().tasks[0].verifiedHash, undefined);
  assert.throws(() => task('unblock'), /revise/);
  assert.throws(() => restore('shared', token), /Nothing to restore/);
});

test('restoring a completed task invalidates its approval but preserves the previous evidence', t => {
  const { write, bytes, read, assign, start, task, plan, restore, proof } = fixture(t);
  assign(['new'], { resources: ['editor'] });
  start();
  write('new', 'new file');
  task('review', proof('verified'));
  task('complete', 'verified');
  const { token } = plan('new');
  write('new', 'later user change');
  assert.throws(() => restore('new', token), /after approval/);
  write('new', 'new file');
  restore('new', token);
  assert.equal(read().tasks[0].status, 'blocked');
  assert.equal(read().tasks[0].resourcesReleased, true);
  assert.equal(read().tasks[0].result, undefined);
  assert.equal(read().history.find(e => e.action === 'complete').changes[0].result, 'verified');
  assert.equal(bytes('.ai/local/recovery/' + read().history.at(-1).restore.archive).toString(), 'new file');
  assert.throws(() => task('unblock'), /revise/);
});

test('automatic promotion captures the preceding output and protects it against an earlier rollback', t => {
  const { write, read, assign, start, task, plan, proof } = fixture(t);
  assign(['shared']);
  assign(['shared'], { id: 'T2', worker: 'B', dependsOn: ['T1'] });
  assert.equal(read().history.at(-1).changes[0].checkpoint, undefined);
  start();
  write('shared', 'v1 output');
  task('review', proof('verified'));
  task('complete', 'verified');
  const changes = read().history.at(-1).changes;
  assert.equal(changes[1].checkpoint.files[0].hash, digest('v1 output'));
  assert.throws(() => plan('shared'), /later assignment/);
});

test('hard links and junctions cannot redirect recovery to another path', t => {
  const { write, read, path, assign, start, task, plan, restore, bytes } = fixture(t);
  write('out', 'before');
  assign(['out']);
  start();
  write('out', 'worker');
  task('block', 'stop');
  const current = read();
  const { token } = plan('out');
  linkSync(path('out'), path('alias'));
  assert.throws(() => restore('out', token), /regular file/);
  assert.equal(bytes('alias').toString(), 'worker');
  assert.deepEqual(read(), current);
  rmSync(path('alias'));
  renameSync(path('.ai/local/recovery'), path('.ai/local/real'));
  symlinkSync(path('.ai/local/real'), path('.ai/local/recovery'), 'junction');
  assert.throws(() => restore('out', token), /linked path/);
  assert.equal(bytes('out').toString(), 'worker');
});

for (const stage of ['before', 'after']) {
  test('a stop ' + stage + ' changing the file leaves a recoverable intention and prevents new work', t => {
    const { write, bytes, read, path, assign, start, task, plan, run } = fixture(t);
    write('out', 'v0');
    assign(['out']);
    start();
    write('out', 'v1');
    task('block', 'investigate');
    const { token } = plan('out');
    const boardPath = path('.ai/board.json');
    const raw = readFileSync(boardPath, 'utf8');
    const args = ['restore', 'D1', 'T1', '1', 'A', 'out', token, '--approved', 'approved by user'];
    // Simulate interruption just before the file move and just before the final save.
    const interrupt = (file, original, next) => {
      if (!next.pendingRestore) throw new Error('stop');
      writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
      if (stage === 'before') throw new Error('stop');
      return readFileSync(file, 'utf8');
    };
    assert.throws(() => withBoardLock(boardPath, () =>
      restoreCommand(boardPath, raw, read(), args, interrupt)), /stop/);
    const state = read();
    assert.equal(state.pendingRestore.path, 'out');
    assert.throws(() => run('pause', 'D2'), /pending recovery/);
    assert.throws(() => run('promote'), /pending recovery/);
    assert.deepEqual(read(), state);
    if (stage === 'after') {
      write('out', 'other');
      assert.throws(() => run('finish-restore'), /mismatch/);
      assert.equal(bytes('out').toString(), 'other');
      assert.deepEqual(read(), state);
      write('out', 'v0');
    }
    run('finish-restore');
    assert.equal(read().pendingRestore, undefined);
    assert.equal(read().history.at(-1).action, stage === 'before' ? 'restore-aborted' : 'restore');
    assert.equal(bytes('out').toString(), stage === 'before' ? 'v1' : 'v0');
    assert.throws(() => run('finish-restore'), /pending recovery record/);
  });
}

test('a waiting cancellation and a rejected request cannot erase or fabricate history', t => {
  const { assign, task, read, write, run } = fixture(t);
  assign([], { reads: ['missing'] });
  const registered = read();
  assert.equal(registered.tasks[0].status, 'queued');
  assert.throws(() => task('cancel-task', ''), /cancel-task/);
  assert.deepEqual(read(), registered);
  task('cancel-task', 'no longer needed');
  assert.equal(read().history.at(-1).changes[0].cancelReason, 'no longer needed');
  assert.deepEqual(read().history[0], registered.history[0]);
  assert.throws(() => assign([], { id: 'T2', checkpoint: {} }), /New tasks/);
  const broken = read();
  broken.history[0].seq = 7;
  write('.ai/board.json', JSON.stringify(broken));
  assert.throws(() => run('pause'), /history/);
  assert.deepEqual(read(), broken);
});

test('the board refuses local connection identifiers in failure and restore reasons', t => {
  const { write, bytes, read, assign, task, start, plan } = fixture(t);
  assign(['out']);
  start();
  write('out', 'worker change');
  const running = read();
  assert.throws(() => task('fail', 'from worker-a'), /session ID/);
  assert.deepEqual(read(), running);
  task('fail', 'test failed');
  const held = read();
  assert.throws(() => task('restore', 'out', plan('out').token, '--approved', 'from old-session'), /session ID/);
  assert.equal(bytes('out').toString(), 'worker change');
  assert.deepEqual(read(), held);
});

test('policy drift or a corrupted checkpoint cannot turn a replacement into a deletion', t => {
  const { write, read, assign, task, start, plan, restore, bytes, path } = fixture(t);
  write('out', 'original');
  assign(['out']);
  start();
  write('out', 'new');
  task('block', 'investigate');
  const { token } = plan('out');
  write('.ai/file-policy.json', '{}');
  assert.throws(() => restore('out', token), /policy/);
  rmSync(path('.ai/file-policy.json'));
  const broken = read();
  broken.history[0].changes[0].checkpoint.files[0].hash = null;
  write('.ai/board.json', JSON.stringify(broken));
  assert.throws(() => plan('out'), /[Cc]orrupt/);
  assert.equal(bytes('out').toString(), 'new');
  assert.deepEqual(read(), broken);
});

test('reject private identifiers and unsupported fields before saving tasks or history', t => {
  const { assign, task, write, bytes, start } = fixture(t);
  const original = bytes('.ai/board.json');
  for (const fields of [
    { extra: 'worker-a' }, { resultText: 'unexpected' }, { goal: 'Check report-worker-a.md' },
    { acceptance: 'Confirm old-session_status' }, { writes: ['copy-worker-b.txt'] },
  ]) {
    assert.throws(() => assign([], fields), /New tasks|session ID/);
    assert.deepEqual(bytes('.ai/board.json'), original);
  }
  write('note', 'allowed');
  assign(['note']);
  start();
  const running = bytes('.ai/board.json');
  assert.throws(() => task('block', 'See log-old-session.txt'), /session ID/);
  assert.deepEqual(bytes('.ai/board.json'), running);
});

test('staging a private file after setup prevents a new assignment', t => {
  const { git, bytes, assign } = fixture(t);
  git('init', '-q');
  git('add', '-f', '--', '.ai/local/sessions.json');
  const before = bytes('.ai/board.json');
  assert.throws(() => assign([]), /tracks private/);
  assert.deepEqual(bytes('.ai/board.json'), before);
});

test('review and approval recheck the output index and preserve staged changes', t => {
  const { git, bytes, write, assign, start, task, proof, read } = fixture(t);
  git('init', '-q', '-b', 'main');
  write('out', 'base');
  git('add', '--', 'out');
  git('commit', '-qm', 'base');
  write('out', 'unstaged input');
  write('unrelated', 'user');
  assign(['out']);
  start();
  write('out', 'tested result');
  const checked = proof('verified');
  for (const [action, value] of [['review', checked], ['complete', 'Passed']]) {
    git('add', '--', 'out');
    const staged = git('ls-files', '--stage');
    const before = bytes('.ai/board.json');
    assert.throws(() => task(action, value), /index changed/);
    assert.deepEqual(bytes('.ai/board.json'), before);
    assert.equal(git('ls-files', '--stage'), staged);
    assert.equal(bytes('out').toString(), 'tested result');
    git('restore', '--staged', '--', 'out');
    git('add', '--', 'unrelated');
    task(action, value);
  }
  assert.equal(read().tasks[0].status, 'done');
});

test('a new Git HEAD during a read-only assignment invalidates the review', t => {
  const { git, assign, start, task, proof, bytes } = fixture(t);
  git('init', '-q', '-b', 'main');
  assign([]);
  start();
  const checked = proof('verified');
  git('commit', '--allow-empty', '-qm', 'another change');
  const before = bytes('.ai/board.json');
  assert.throws(() => task('review', checked), /Git HEAD/);
  assert.deepEqual(bytes('.ai/board.json'), before);
  task('block', 'Review the new commit');
});

test('a queued-only request and a handoff cannot update a newly tracked private board', t => {
  const { run, git, bytes, assign } = fixture(t);
  git('init', '-q');
  git('add', '-f', '--', '.ai/board.json');
  const original = bytes('.ai/board.json');
  assert.throws(() => assign([], { reads: ['not-created'] }), /tracks private/);
  assert.throws(() => run('pause', 'D2'), /tracks private/);
  assert.deepEqual(bytes('.ai/board.json'), original);
});
