import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lockInfo, withBoardLock } from '../tools/board-lock.mjs';
import { scanFiles } from '../tools/files.mjs';
import { bindWorker } from '../tools/session.mjs';

// Run the real CLI with a copy of the tools and synthetic session links.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'board-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tools'));
  for (const file of ['queue.mjs', 'board.mjs', 'session.mjs', 'board-lock.mjs', 'workers.mjs', 'files.mjs',
    'file-policy.mjs', 'hash-worker.mjs', 'checkpoint.mjs', 'history.mjs', 'restore.mjs']) {
    writeFileSync(join(root, 'tools', file), readFileSync(new URL('../tools/' + file, import.meta.url)));
  }
  const local = join(root, '.ai', 'local');
  mkdirSync(local, { recursive: true });
  const path = join(root, '.ai', 'board.json');
  const sessions = join(local, 'sessions.json');
  const links = {
    projectId: 'example', directors: { D2: 'former', D3: 'current', D4: 'next' },
    workers: { A: 'worker-a', B: 'worker-b' },
  };
  writeFileSync(sessions, JSON.stringify(links));
  const task = { version: 1, writes: ['shared.js'], goal: 'Edit', acceptance: 'Verify' };
  const original = JSON.stringify({ director: 'D3', mode: 'active', fileHashes: scanFiles(root), tasks: [
    bindWorker({ ...task, id: 'T1', worker: 'A', status: 'assigned' }, links),
    { ...task, id: 'T2', worker: 'B', status: 'queued' },
  ] });
  writeFileSync(path, original);
  const read = () => readFileSync(path, 'utf8');
  function run(actor, args, expected = 0) {
    const env = { ...process.env };
    if (actor) env.CODEX_THREAD_ID = actor;
    else delete env.CODEX_THREAD_ID;
    const child = spawnSync(process.execPath, args, {
      cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 10000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, expected, child.stderr + child.stdout);
    return child.stdout + child.stderr;
  }
  const command = (actor, args, expected) => run(actor, ['tools/queue.mjs', ...args], expected);
  const proof = (phase, ...args) => {
    const output = run('worker-a', ['tools/board.mjs', phase, 'T1', '1', 'A', ...args]);
    const hash = output.trim().split(' | ').at(-1);
    assert.match(hash, /^[a-f0-9]{64}$/);
    return hash;
  };
  const confirmStart = () => command('current', ['started', 'D3', 'T1', '1', 'A', proof('start')]);
  const verify = () => proof('verify', proof('snapshot'));
  return { root, path, sessions, local, original, read, run, command, proof, confirmStart, verify };
}

const sent = ['sent', 'D3', 'T1', '1', 'A'];

// Handoffs must preserve tasks and baselines and append exactly one event.
function assertState(raw, expected, action) {
  const { history, ...state } = JSON.parse(raw);
  const { history: prior, ...wanted } = expected;
  assert.deepEqual(state, wanted);
  assert.equal(history.at(-1).action, action);
  if (prior) assert.deepEqual(history.slice(0, prior.length), prior);
}

function changeToken(run, name) {
  const report = run(null, ['tools/board.mjs', 'changes'], 1);
  const line = report.split(/\r?\n/).find(line => line.includes(' ' + name + ' | '));
  assert.ok(line, report);
  const token = line.match(/token ([a-f0-9]{64})$/);
  assert.ok(token, line);
  return token[1];
}

test('a Director accepts one reviewed external change while preserving blocked files and other edits', t => {
  const { root, read, command, run, confirmStart, verify } = fixture(t);
  const args = ['D3', 'T1', '1', 'A'];
  command('current', sent);
  command('current', ['running', ...args]);
  confirmStart();
  writeFileSync(join(root, 'shared.js'), 'work in progress');
  const name = 'User notes Δ.md';
  const note = join(root, name);
  writeFileSync(note, 'alpha');
  writeFileSync(join(root, 'other.txt'), 'other');
  const runningToken = changeToken(run, name);
  command('current', ['block', ...args, 'user edit']);
  const held = read();
  const accept = (file, token) => ['accept-change', 'D3', file, token, 'user edit confirmed'];
  assert.match(command('current', accept(name, runningToken), 1), /token/);
  const first = changeToken(run, name);
  command('worker-a', accept(name, first), 1);
  command('current', accept('other.txt', first), 1);
  command('current', accept('shared.js', first), 1);
  command('current', [...accept(name, first).slice(0, -1), ' '], 1);
  writeFileSync(note, 'bravo');
  assert.match(command('current', accept(name, first), 1), /token/);
  assert.equal(read(), held);
  const valid = changeToken(run, name);
  command('current', accept(name, valid));
  const after = JSON.parse(read());
  assert.deepEqual(after.tasks, JSON.parse(held).tasks);
  assert.deepEqual(after.fileHashes, { ...JSON.parse(held).fileHashes, [name]: scanFiles(root)[name] });
  assert.equal(readFileSync(note, 'utf8'), 'bravo');
  assert.equal(readFileSync(join(root, 'shared.js'), 'utf8'), 'work in progress');
  assert.match(command('current', ['unblock', ...args], 1), /Outside write scope.*other\.txt/);
  command('current', accept(name, valid), 1);
  command('current', accept('other.txt', changeToken(run, 'other.txt')));
  command('current', ['unblock', ...args]);
  command('current', ['review', ...args, verify()]);
  const final = JSON.parse(read());
  assert.equal(final.acceptedChanges.length, 2);
  const [entry] = final.acceptedChanges;
  assert.equal(entry.director, 'D3');
  assert.equal(entry.before, null);
  assert.equal(entry.after, final.fileHashes[name]);
  assert.equal(entry.reason, 'user edit confirmed');
  assert.ok(!read().includes('bravo'));
});

test('external modifications and deletions require the current Director and cannot absorb review changes', t => {
  const { root, path, read, command, run, confirmStart, verify } = fixture(t);
  const note = join(root, 'notes.txt');
  const output = join(root, 'shared.js');
  const input = join(root, 'input.txt');
  writeFileSync(note, 'one');
  writeFileSync(input, 'fixed');
  const board = JSON.parse(read());
  board.tasks[0].reads = ['input.txt'];
  board.fileHashes = scanFiles(root);
  writeFileSync(path, JSON.stringify(board));
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  confirmStart();
  writeFileSync(output, 'ready');
  command('current', ['review', 'D3', 'T1', '1', 'A', verify()]);
  writeFileSync(note, 'two');
  const oldToken = changeToken(run, 'notes.txt');
  command('current', ['pause', 'D3', 'D4']);
  assert.match(command('current', ['accept-change', 'D3', 'notes.txt', oldToken, 'edit'], 1), /paused during handoff/);
  command('next', ['takeover', 'D4', 'D3']);
  command('next', ['resume', 'D4']);
  const accept = (file, token) => ['accept-change', 'D4', file, token, 'confirmed'];
  command('next', accept('notes.txt', oldToken), 1);
  writeFileSync(input, 'altered');
  writeFileSync(output, 'altered');
  const changes = run(null, ['tools/board.mjs', 'changes'], 1);
  assert.equal(changes.match(/token/g).length, 1);
  assert.match(changes, /Input changed.*input\.txt/);
  assert.match(changes, /Changed after review.*shared\.js/);
  const token = changeToken(run, 'notes.txt');
  for (const file of ['input.txt', 'shared.js', '../notes.txt', '.ai/board.json']) {
    command('next', accept(file, token), 1);
  }
  command('next', accept('notes.txt', token));
  assert.match(command('next', ['complete', 'D4', 'T1', '1', 'A', 'old'], 1), /Changed after review/);
  const beforeDelete = JSON.parse(read()).fileHashes['notes.txt'];
  rmSync(note);
  command('next', accept('notes.txt', changeToken(run, 'notes.txt')));
  const saved = JSON.parse(read());
  assert.ok(!Object.hasOwn(saved.fileHashes, 'notes.txt'));
  assert.equal(saved.acceptedChanges[0].before, board.fileHashes['notes.txt']);
  assert.equal(saved.acceptedChanges[1].before, beforeDelete);
  assert.equal(saved.acceptedChanges[1].after, null);
  assert.ok(!existsSync(note));
  assert.equal(readFileSync(output, 'utf8'), 'altered');
  assert.equal(readFileSync(input, 'utf8'), 'altered');
});

test('project rules distinguish nested sources from root outputs and allow exact exceptions', t => {
  const { root, path, command, read, run } = fixture(t);
  const add = (dir, file) => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, file), 'demo');
  };
  add('src/build', 'config.js');
  add('build', 'output.js');
  add('build/keep', 'source.js');
  add('build/keep', '.env');
  add('build/keep/node_modules', 'hidden.js');
  add('Library', 'index.bin');
  add('LibraryBackup', 'index.bin');
  const initial = scanFiles(root);
  assert.ok(initial['src/build/config.js']);
  assert.ok(!initial['build/output.js']);
  assert.ok(!initial['build/keep/source.js']);
  writeFileSync(path, JSON.stringify({ director: 'D3', mode: 'active', tasks: [] }));
  const config = join(root, '.ai/file-policy.json');
  writeFileSync(config, JSON.stringify({ exclude: ['library'], include: ['BUILD\\Keep'] }));
  const files = scanFiles(root);
  assert.ok(files['build/keep/source.js']);
  assert.ok(files['LibraryBackup/index.bin']);
  assert.ok(files['src/build/config.js']);
  for (const p of ['build/output.js', 'Library/index.bin', 'build/keep/.env', 'build/keep/node_modules/hidden.js']) {
    assert.ok(!Object.hasOwn(files, p));
  }
  const task = { id: 'T1', version: 1, worker: 'A', goal: 'Edit', acceptance: 'Verify', writes: [] };
  const original = read();
  for (const access of ['reads', 'writes']) {
    const bad = { ...task, [access]: ['Library/index.bin'] };
    assert.match(command('current', ['enqueue', 'D3', JSON.stringify(bad)], 1), /Excluded path/);
    assert.equal(read(), original);
  }
  command('current', ['enqueue', 'D3', JSON.stringify({ ...task, writes: ['build/keep/source.js'] })]);
  assert.deepEqual(JSON.parse(read()).fileHashes, files);
  writeFileSync(join(root, 'Library/index.bin'), 'regenerated');
  assert.match(run(null, ['tools/board.mjs', 'changes']), /No file changes/);
  writeFileSync(join(root, 'src/build/config.js'), 'changed');
  assert.match(run(null, ['tools/board.mjs', 'changes'], 1), /Outside write scope.*src\/build\/config\.js/);
});

test('the active policy survives handoff and cannot be changed to hide an external edit', t => {
  const { root, path, read, run, command, confirmStart, verify } = fixture(t);
  const config = join(root, '.ai/file-policy.json');
  const policy = JSON.stringify({ exclude: ['Temp'] });
  const initial = read();
  writeFileSync(config, policy);
  assert.match(command('current', sent, 1), /[Ff]ile policy/);
  assert.equal(read(), initial);
  const task = { id: 'T1', version: 1, worker: 'A', writes: ['shared.js'], goal: 'Edit', acceptance: 'Verify' };
  writeFileSync(path, JSON.stringify({ director: 'D3', mode: 'active', tasks: [] }));
  command('current', ['enqueue', 'D3', JSON.stringify(task)]);
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  confirmStart();
  const hash = verify();
  const pin = JSON.parse(read()).filePolicyHash;
  assert.match(pin, /^[a-f0-9]{64}$/);
  command('current', ['pause', 'D3', 'D4']);
  command('next', ['takeover', 'D4', 'D3']);
  command('next', ['resume', 'D4']);
  const running = read();
  assert.equal(JSON.parse(running).filePolicyHash, pin);
  const extra = join(root, 'user.txt');
  writeFileSync(extra, 'keep');
  writeFileSync(config, JSON.stringify({ exclude: ['Temp', 'user.txt'] }));
  assert.match(run(null, ['tools/board.mjs', 'changes'], 1), /[Ff]ile policy/);
  const review = ['review', 'D4', 'T1', '1', 'A', hash];
  assert.match(command('next', review, 1), /[Ff]ile policy/);
  rmSync(config);
  assert.match(command('next', review, 1), /[Ff]ile policy/);
  assert.equal(read(), running);
  writeFileSync(config, policy);
  assert.match(command('next', review, 1), /Outside write scope/);
  rmSync(extra);
  command('next', review);
  command('next', ['complete', 'D4', 'T1', '1', 'A', 'ok']);
  assert.ok(!Object.hasOwn(JSON.parse(read()), 'filePolicyHash'));
});

test('policy parsing rejects ambiguous, malformed and protected entries', t => {
  const { root } = fixture(t);
  const config = join(root, '.ai/file-policy.json');
  for (const rule of [
    { unknown: [] }, { include: null }, { exclude: 'src' }, { include: ['foo'], exclude: ['FOO'] },
    ...['../src', 'D:/src', '/src', 'a//b', './src', 'src/**', '', '.AI/local', '.git/config',
      '.env.stage', 'data/.env', 'src/secret.log', 'HANDOFF.md'].map(name => ({ include: [name] })),
  ]) {
    writeFileSync(config, JSON.stringify(rule));
    assert.throws(() => scanFiles(root), /[Ff]ile policy/);
  }
  writeFileSync(config, '{invalid');
  assert.throws(() => scanFiles(root), /JSON/);
});

test('only the assigned Worker can start and verify without reading local session links', t => {
  const { read, run, sessions, command, proof, confirmStart } = fixture(t);
  const args = ['T1', '1', 'A'];
  const links = readFileSync(sessions, 'utf8');
  command('current', sent);
  command('current', ['running', 'D3', ...args]);
  rmSync(sessions);
  const running = read();
  const hash = proof('start');
  for (const actor of [null, 'current', 'worker-b', 'other']) {
    const error = run(actor, ['tools/board.mjs', 'start', ...args], 1);
    assert.match(error, /session/);
    assert.doesNotMatch(error, /worker-a|worker-b/);
  }
  assert.equal(read(), running);
  writeFileSync(sessions, links);
  confirmStart();
  assert.equal(JSON.parse(read()).tasks[0].startHash, hash);
  rmSync(sessions);
  const before = proof('snapshot');
  for (const cmd of [['snapshot', ...args], ['verify', ...args, before]]) {
    assert.match(run('worker-b', ['tools/board.mjs', ...cmd], 1), /session/);
  }
  assert.ok(proof('verify', before));
  assert.doesNotMatch(read(), /worker-a|worker-b/);
});

test('unregistered or remapped Workers cannot be assigned, dispatched or confirmed', t => {
  const { read, run, sessions, command, proof } = fixture(t);
  const request = { id: 'T3', version: 1, worker: 'C', writes: [], goal: 'Read', acceptance: 'Report' };
  const original = read();
  assert.match(command('current', ['enqueue', 'D3', JSON.stringify(request)], 1), /Worker link/);
  const links = JSON.parse(readFileSync(sessions, 'utf8'));
  const replaceA = value => writeFileSync(sessions, JSON.stringify({ ...links, workers: { A: value, B: 'worker-b' } }));
  for (const value of [undefined, 'replaced']) {
    replaceA(value);
    assert.match(run('current', ['tools/board.mjs', 'dispatch', 'D3', 'T1', '1', 'A'], 1), /Worker/);
    assert.match(command('current', sent, 1), /Worker/);
    assert.equal(read(), original);
  }
  replaceA('worker-a');
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  const before = read();
  replaceA('replaced');
  assert.match(command('current', ['started', 'D3', 'T1', '1', 'A', proof('start')], 1), /Worker/);
  assert.equal(read(), before);
  command('current', ['block', 'D3', 'T1', '1', 'A', 'mapping changed']);
  assert.match(command('current', ['unblock', 'D3', 'T1', '1', 'A'], 1), /Worker/);
});

test('approval defers a disconnected successor until its mapping is restored', t => {
  const { read, sessions, command, confirmStart, verify } = fixture(t);
  const links = JSON.parse(readFileSync(sessions, 'utf8'));
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  confirmStart();
  command('current', ['review', 'D3', 'T1', '1', 'A', verify()]);
  writeFileSync(sessions, JSON.stringify({ ...links, workers: { A: 'worker-a' } }));
  assert.match(command('current', ['complete', 'D3', 'T1', '1', 'A', 'ok']), /Waiting for Worker link/);
  const state = JSON.parse(read());
  assert.deepEqual(state.tasks.map(task => task.status), ['done', 'queued']);
  assert.ok(state.tasks.every(task => !task.workerBinding));
  assert.equal(state.fileHashes, undefined);
  writeFileSync(sessions, JSON.stringify(links));
  command('current', ['promote', 'D3']);
  const next = JSON.parse(read()).tasks[1];
  assert.equal(next.status, 'assigned');
  assert.ok(next.workerBinding);
  assert.equal(next.waitingForWorker, undefined);
});

test('the CLI checks the caller even when the supplied director is correct', t => {
  const { path, sessions, original, read, run, command } = fixture(t);
  const dispatch = ['tools/board.mjs', 'dispatch', 'D3', 'T1', '1', 'A'];
  assert.match(run('current', dispatch), /Check passed/);
  assert.match(run('worker-a', dispatch, 1), /session/);
  for (const actor of ['worker-a', 'worker-b', 'former', null]) {
    assert.match(command(actor, sent, 1), /session/);
  }
  writeFileSync(sessions, 'broken-private-value');
  assert.doesNotMatch(command('current', sent, 1), /broken-private-value/);
  rmSync(sessions);
  assert.match(command('current', sent, 1), /link/);
  assert.match(run(null, ['tools/board.mjs', 'workers']), /T1\/v1/);
  assert.equal(read(), original);
  assert.equal(lockInfo(path), null);
  assert.equal(existsSync(path + '.tmp'), false);
});

test('only the nominated session can take over and it must resume separately', t => {
  const { read, command, confirmStart, verify } = fixture(t);
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  confirmStart();
  const hash = verify();
  const { tasks, fileHashes } = JSON.parse(read());
  command('current', ['pause', 'D3', 'D4']);
  const paused = read();
  command('current', ['resume', 'D3'], 1);
  command('former', ['takeover', 'D2', 'D3'], 1);
  command('current', ['takeover', 'D4', 'D3'], 1);
  assert.equal(read(), paused);
  command('next', ['takeover', 'D4', 'D3']);
  assertState(read(), { director: 'D4', mode: 'paused', tasks, fileHashes }, 'takeover');
  command('next', ['review', 'D4', 'T1', '1', 'A', hash], 1);
  command('next', ['resume', 'D4']);
  command('current', ['review', 'D3', 'T1', '1', 'A', hash], 1);
  assertState(read(), { director: 'D4', mode: 'active', tasks, fileHashes }, 'resume');
  command('next', ['review', 'D4', 'T1', '1', 'A', hash]);
  command('next', ['complete', 'D4', 'T1', '1', 'A', 'Verified']);
  assert.deepEqual(JSON.parse(read()).tasks.map(task => task.status), ['done', 'assigned']);
});

test('another process cannot write or recover a live lock, then can retry after release', t => {
  const { path, read, command, original } = fixture(t);
  withBoardLock(path, () => {
    const { owner } = lockInfo(path);
    assert.match(command('current', sent, 1), /lock/);
    assert.match(command('current', ['recover', 'D3', owner], 1), /running process/);
    assert.equal(lockInfo(path).owner, owner);
    assert.equal(read(), original);
  });
  assert.equal(lockInfo(path), null);
  command('current', sent);
  assert.equal(JSON.parse(read()).tasks[0].status, 'sent');
});

test('an interrupted writer leaves a recoverable lock and preserves incomplete data', t => {
  const { path, local, original, read, run, command } = fixture(t);
  run('current', ['--input-type=module', '-e', `
    import { withBoardLock } from './tools/board-lock.mjs';
    import { writeFileSync } from 'node:fs';
    withBoardLock('.ai/board.json', () => {
      writeFileSync('.ai/board.json.tmp', 'interrupted');
      process.exit(23);
    });
  `], 23);
  const { owner, alive } = lockInfo(path);
  assert.equal(alive, false);
  assert.ok(command('current', ['lock-info']).includes(owner));
  command('current', sent, 1);
  command('former', ['recover', 'D2', owner], 1);
  command('worker-b', ['recover', 'D3', owner], 1);
  command('current', ['recover', 'D3', 'wrong-owner'], 1);
  assert.equal(read(), original);
  assert.equal(readFileSync(path + '.tmp', 'utf8'), 'interrupted');
  command('current', ['recover', 'D3', owner]);
  assert.equal(read(), original);
  assert.equal(lockInfo(path), null);
  assert.equal(readFileSync(join(local, `board-recovery-${owner}.tmp`), 'utf8'), 'interrupted');
  command('current', sent);
});

test('an unidentifiable lock stays in place for manual inspection', t => {
  const { path, original, read, command } = fixture(t);
  mkdirSync(path + '.lock');
  command('current', ['recover', 'D3', 'unknown'], 1);
  command('current', sent, 1);
  assert.ok(existsSync(path + '.lock'));
  assert.equal(read(), original);
});

test('a changed output prevents dispatch, sending, running and the Worker start check', t => {
  const { root, original, read, run, command } = fixture(t);
  const output = join(root, 'shared.js');
  writeFileSync(output, 'unexpected');
  assert.match(run('current', ['tools/board.mjs', 'dispatch', 'D3', 'T1', '1', 'A'], 1), /Changed before start.*shared.js/);
  assert.match(command('current', sent, 1), /Changed before start/);
  assert.equal(read(), original);
  rmSync(output);
  command('current', sent);
  const running = ['running', 'D3', 'T1', '1', 'A'];
  writeFileSync(output, 'changed while sent');
  assert.match(command('current', running, 1), /Changed before start/);
  rmSync(output);
  command('current', running);
  const start = ['tools/board.mjs', 'start', 'T1', '1', 'A'];
  assert.match(run(null, start, 1), /session/);
  assert.match(run('worker-a', start), /Start check passed/);
  writeFileSync(output, 'changed before first edit');
  assert.match(run('worker-a', start, 1), /Changed before start/);
  assert.equal(readFileSync(output, 'utf8'), 'changed before first edit');
});

test('outside changes survive a hold and reviewed output is checked again before promotion', t => {
  const { root, read, run, command, confirmStart, verify } = fixture(t);
  const output = join(root, 'shared.js');
  const extra = join(root, 'untracked.txt');
  const task = ['D3', 'T1', '1', 'A'];
  command('current', sent);
  command('current', ['running', ...task]);
  confirmStart();
  writeFileSync(output, 'expected');
  const hash = verify();
  writeFileSync(extra, 'keep this');
  const running = read();
  assert.match(command('current', ['review', ...task, hash], 1), /Outside write scope.*Added.*untracked.txt/);
  assert.equal(read(), running);
  command('current', ['block', ...task, 'investigate']);
  const held = JSON.parse(read());
  assert.deepEqual(held.fileHashes, JSON.parse(running).fileHashes);
  assert.ok(held.tasks[0].heldHashes['shared.js']);
  assert.match(command('current', ['unblock', ...task], 1), /Outside write scope/);
  assert.equal(readFileSync(extra, 'utf8'), 'keep this');
  rmSync(extra);
  writeFileSync(output, 'modified');
  assert.match(command('current', ['unblock', ...task], 1), /Changed while blocked/);
  writeFileSync(output, 'expected');
  command('current', ['unblock', ...task]);
  command('current', ['review', ...task, verify()]);
  const before = read();
  writeFileSync(output, 'modified');
  assert.match(run('current', ['tools/board.mjs', 'review', ...task], 1), /Changed after review.*shared.js/);
  const complete = ['complete', ...task, 'Verified'];
  assert.match(command('current', complete, 1), /Changed after review/);
  assert.equal(read(), before);
  assert.equal(JSON.parse(read()).tasks[1].status, 'queued');
  writeFileSync(output, 'expected');
  command('current', complete);
  assert.equal(JSON.parse(read()).tasks[1].status, 'assigned');
  run('current', ['tools/board.mjs', 'dispatch', 'D3', 'T2', '1', 'B']);
});

test('same-length binary input changes and deletions are detected without recording private data', t => {
  const { root, path, read, command, confirmStart, verify } = fixture(t);
  const input = join(root, 'input.bin');
  const bytes = Buffer.from([0, 255, 128, 0]);
  writeFileSync(input, bytes);
  writeFileSync(join(root, '.env'), 'local-only');
  writeFileSync(path, JSON.stringify({ director: 'D3', mode: 'active', tasks: [] }));
  const task = { id: 'T1', version: 1, worker: 'A', reads: ['INPUT.bin'], writes: [],
    goal: 'Inspect', acceptance: 'Check bytes' };
  command('current', ['enqueue', 'D3', JSON.stringify(task)]);
  const files = JSON.parse(read()).fileHashes;
  assert.match(files['input.bin'], /^[a-f0-9]{64}$/);
  assert.ok(!Object.keys(files).some(p => p.startsWith('.ai/') || p === '.env'));
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  confirmStart();
  const running = read();
  const review = ['review', 'D3', 'T1', '1', 'A', verify()];
  writeFileSync(input, Buffer.from([0, 254, 128, 0]));
  assert.match(command('current', review, 1), /Input changed.*Modified.*input.bin/);
  rmSync(input);
  assert.match(command('current', review, 1), /Input changed.*Deleted.*input.bin/);
  assert.equal(read(), running);
  writeFileSync(input, bytes);
  command('current', review);
  command('current', ['complete', 'D3', 'T1', '1', 'A', 'Verified']);
  assert.ok(!Object.hasOwn(JSON.parse(read()), 'fileHashes'));
});

test('a missing or malformed baseline cannot be recreated by starting a pending task', t => {
  const { path, original, command, read } = fixture(t);
  for (const fileHashes of [undefined, { 'shared.js': 'bad' }]) {
    const broken = JSON.stringify({ ...JSON.parse(original), fileHashes });
    writeFileSync(path, broken);
    assert.match(command('current', sent, 1), /hash/);
    assert.equal(read(), broken);
  }
});

test('handoff preserves the file baseline and the successor still rejects outside changes', t => {
  const { root, read, command, confirmStart, verify } = fixture(t);
  const extra = join(root, 'added-during-handoff.txt');
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  confirmStart();
  const hash = verify();
  const { tasks, fileHashes } = JSON.parse(read());
  assert.deepEqual(tasks.map(task => task.status), ['running', 'queued']);

  command('current', ['pause', 'D3', 'D4']);
  assertState(read(), {
    director: 'D3', mode: 'paused', successor: 'D4', tasks, fileHashes,
  }, 'pause');
  writeFileSync(extra, 'outside the write scope');

  command('next', ['takeover', 'D4', 'D3']);
  assertState(read(), { director: 'D4', mode: 'paused', tasks, fileHashes }, 'takeover');
  command('next', ['resume', 'D4']);
  const resumed = read();
  assertState(resumed, { director: 'D4', mode: 'active', tasks, fileHashes }, 'resume');

  const review = ['review', 'D4', 'T1', '1', 'A', hash];
  assert.match(command('next', review, 1), /Outside write scope.*Added.*added-during-handoff\.txt/);
  assert.equal(read(), resumed);
  assert.equal(readFileSync(extra, 'utf8'), 'outside the write scope');

  rmSync(extra);
  command('next', review);
  assert.deepEqual(JSON.parse(read()).tasks.map(task => task.status), ['review', 'queued']);
});

test('the nominated successor recovers an interrupted handoff before taking over', t => {
  const { path, local, read, run, command } = fixture(t);
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  const { tasks, fileHashes } = JSON.parse(read());
  assert.deepEqual(tasks.map(task => task.status), ['running', 'queued']);
  command('current', ['pause', 'D3', 'D4']);
  const paused = read();

  run('current', ['--input-type=module', '-e', `
    import { withBoardLock } from './tools/board-lock.mjs';
    import { writeFileSync } from 'node:fs';
    withBoardLock('.ai/board.json', () => {
      writeFileSync('.ai/board.json.tmp', 'partial handoff');
      process.exit(23);
    });
  `], 23);
  const { owner, alive } = lockInfo(path);
  assert.equal(alive, false);
  const takeover = ['takeover', 'D4', 'D3'];
  command('next', takeover, 1);
  command('former', ['recover', 'D2', owner], 1);
  command('next', ['recover', 'D4', 'wrong-owner'], 1);
  assert.equal(lockInfo(path).owner, owner);
  assert.equal(read(), paused);
  assert.equal(readFileSync(path + '.tmp', 'utf8'), 'partial handoff');

  command('next', ['recover', 'D4', owner]);
  assert.equal(lockInfo(path), null);
  assert.equal(read(), paused);
  assert.equal(readFileSync(join(local, `board-recovery-${owner}.tmp`), 'utf8'), 'partial handoff');
  command('next', takeover);
  assertState(read(), { director: 'D4', mode: 'paused', tasks, fileHashes }, 'takeover');
  command('next', ['resume', 'D4']);
  assertState(read(), { director: 'D4', mode: 'active', tasks, fileHashes }, 'resume');
});

test('blocking a failed start never replaces the assigned bytes with an unexpected edit', t => {
  const { root, path, read, run, command, proof, confirmStart } = fixture(t);
  const output = join(root, 'shared.js');
  const args = ['D3', 'T1', '1', 'A'];
  writeFileSync(output, 'original');
  const baseline = scanFiles(root);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(read()), fileHashes: baseline }));
  command('current', sent);
  command('current', ['running', ...args]);
  const first = proof('start');
  writeFileSync(output, 'external');
  assert.match(run('worker-a', ['tools/board.mjs', 'start', ...args.slice(1)], 1), /Changed before start/);
  assert.match(command('current', ['started', ...args, first], 1), /Changed before start/);
  command('current', ['block', ...args, 'unexpected edit']);
  const held = read();
  assert.deepEqual(JSON.parse(held).fileHashes, baseline);
  assert.match(command('current', ['unblock', ...args], 1), /Changed while blocked/);
  assert.match(command('current', ['revise', ...args, JSON.stringify({
    id: 'T1', worker: 'A', version: 2, goal: 'retry', acceptance: 'check', writes: ['shared.js'],
  })], 1), /Changed while blocked/);
  assert.equal(read(), held);
  assert.equal(readFileSync(output, 'utf8'), 'external');
  writeFileSync(output, 'original');
  command('current', ['unblock', ...args]);
  assert.match(command('current', ['started', ...args, '0'.repeat(64)], 1), /Start hash/);
  confirmStart();
  assert.deepEqual(JSON.parse(read()).fileHashes, baseline);
});

test('verification binds the Worker report to the bytes before, during and after review', t => {
  const { root, read, run, command, proof, confirmStart, verify } = fixture(t);
  const args = ['D3', 'T1', '1', 'A'];
  const output = join(root, 'shared.js');
  command('current', sent);
  command('current', ['running', ...args]);
  assert.match(command('current', ['review', ...args, 'a'.repeat(64)], 1), /Start confirmation|confirm the start/);
  assert.match(run('worker-a', ['tools/board.mjs', 'snapshot', ...args.slice(1)], 1), /Start confirmation|confirm the start/);
  confirmStart();
  writeFileSync(output, 'first');
  const before = proof('snapshot');
  writeFileSync(output, 'other');
  assert.match(run('worker-a', ['tools/board.mjs', 'verify', ...args.slice(1), before], 1), /during verification/);
  const verified = verify();
  const running = read();
  for (const values of [[], [before], [JSON.parse(running).tasks[0].startHash]]) {
    command('current', ['review', ...args, ...values], 1);
  }
  writeFileSync(output, 'third');
  assert.match(command('current', ['review', ...args, verified], 1), /since verification/);
  assert.equal(read(), running);
  const latest = verify();
  command('current', ['review', ...args, latest]);
  const review = read();
  assert.equal(JSON.parse(review).tasks[0].verifiedHash, latest);
  writeFileSync(output, 'fourth');
  assert.match(command('current', ['complete', ...args, 'stale'], 1), /Changed after review/);
  assert.equal(read(), review);
  writeFileSync(output, 'third');
  command('current', ['complete', ...args, 'verified']);
  assert.deepEqual(JSON.parse(read()).tasks.map(task => task.status), ['done', 'assigned']);
});

test('deleting a queued input allows approval, then an explicit revision repairs the wait', t => {
  const { root, path, read, run, command, confirmStart, verify } = fixture(t);
  const output = join(root, 'shared.js');
  writeFileSync(output, 'old');
  const board = JSON.parse(read());
  const reader = { id: 'T2', version: 1, worker: 'B', reads: ['SHARED.js'], writes: [],
    goal: 'Read', acceptance: 'Report', dependsOn: ['T1'] };
  board.tasks[1] = { ...reader, status: 'queued' };
  writeFileSync(path, JSON.stringify({ ...board, fileHashes: scanFiles(root) }));
  const first = ['D3', 'T1', '1', 'A'];
  command('current', sent);
  command('current', ['running', ...first]);
  confirmStart();
  rmSync(output);
  command('current', ['review', ...first, verify()]);
  command('current', ['complete', ...first, 'deleted']);
  const waiting = JSON.parse(read());
  assert.deepEqual(waiting.tasks.map(task => task.status), ['done', 'queued']);
  assert.ok(!Object.hasOwn(waiting, 'fileHashes'));
  assert.match(run(null, ['tools/board.mjs', 'workers']), /Waiting for input.*SHARED.js/);
  command('current', ['promote', 'D3']);
  assert.deepEqual(JSON.parse(read()), waiting);
  writeFileSync(join(root, 'replacement.js'), 'new');
  const next = { ...reader, version: 2, reads: ['replacement.js'] };
  command('current', ['revise', 'D3', 'T2', '1', 'B', JSON.stringify(next)]);
  const saved = JSON.parse(read());
  const { workerBinding, ...assigned } = saved.tasks[1];
  assert.ok(workerBinding);
  assert.deepEqual(assigned, { ...next, status: 'assigned' });
  assert.deepEqual(saved.fileHashes, scanFiles(root));
  run('current', ['tools/board.mjs', 'dispatch', 'D3', 'T2', '2', 'B']);
});

test('handoff keeps a failed start blocked until the assigned Worker can restart safely', t => {
  const { root, read, run, command, proof } = fixture(t);
  const output = join(root, 'shared.js');
  const task = ['T1', '1', 'A'];
  const start = ['tools/board.mjs', 'start', ...task];
  command('current', sent);
  command('current', ['running', 'D3', ...task]);
  const running = read();
  const { tasks, fileHashes } = JSON.parse(running);
  assert.equal(Object.hasOwn(fileHashes, 'shared.js'), false);

  writeFileSync(output, 'unexpected early output');
  assert.match(run('worker-a', start, 1), /Changed before start.*shared\.js/);
  assert.equal(read(), running);
  command('current', ['block', 'D3', ...task, 'early output']);
  const held = JSON.parse(read());
  assert.equal(held.tasks[0].status, 'blocked');
  assert.deepEqual(held.tasks[0].workerBinding, tasks[0].workerBinding);
  assert.equal(held.tasks[1].status, 'queued');
  assert.deepEqual(held.tasks[1], tasks[1]);
  assert.deepEqual(held.fileHashes, fileHashes);

  command('current', ['pause', 'D3', 'D4']);
  assertState(read(), { ...held, mode: 'paused', successor: 'D4' }, 'pause');
  command('next', ['takeover', 'D4', 'D3']);
  assertState(read(), { ...held, director: 'D4', mode: 'paused' }, 'takeover');
  command('next', ['resume', 'D4']);
  const resumed = read();
  assertState(resumed, { ...held, director: 'D4' }, 'resume');

  const unblock = ['unblock', 'D4', ...task];
  assert.match(command('next', unblock, 1), /Changed while blocked.*shared\.js/);
  assert.equal(read(), resumed);
  assert.equal(readFileSync(output, 'utf8'), 'unexpected early output');

  rmSync(output);
  command('next', unblock);
  const restored = read();
  assertState(restored, { ...JSON.parse(running), director: 'D4' }, 'unblock');
  assert.match(run('worker-b', start, 1), /session/);
  assert.equal(read(), restored);
  const hash = proof('start');
  command('next', ['started', 'D4', ...task, hash]);
  assertState(read(), {
    ...JSON.parse(restored), tasks: [{ ...tasks[0], startHash: hash }, tasks[1]],
  }, 'started');
});

test('handoff preserves a held review, its queued successor and an independent assignment', t => {
  const { root, read, run, command, confirmStart, verify } = fixture(t);
  const task = ['T1', '1', 'A'];
  const state = () => JSON.parse(read());
  command('current', sent);
  command('current', ['running', 'D3', ...task]);
  confirmStart();
  writeFileSync(join(root, 'shared.js'), 'reviewed output');
  command('current', ['review', 'D3', ...task, verify()]);
  command('current', ['enqueue', 'D3', JSON.stringify({
    id: 'T3', version: 1, worker: 'A', writes: ['other.js'], goal: 'Edit', acceptance: 'Verify',
  })]);
  const { tasks, fileHashes } = state();
  assert.deepEqual(tasks.map(task => task.status), ['review', 'queued', 'assigned']);
  command('current', ['block', 'D3', ...task, 'Pending approval']);
  const held = state().tasks;
  assert.equal(held[0].status, 'blocked');
  assert.equal(held[0].blockedFrom, 'review');
  assert.deepEqual(held.slice(1), tasks.slice(1));
  assert.deepEqual(state().fileHashes, fileHashes);

  for (const [actor, args] of [
    ['current', ['pause', 'D3', 'D4']],
    ['next', ['takeover', 'D4', 'D3']],
    ['next', ['resume', 'D4']],
  ]) {
    command(actor, args);
    assert.deepEqual(state().tasks, held);
    assert.deepEqual(state().fileHashes, fileHashes);
  }

  command('next', ['unblock', 'D4', ...task]);
  assert.deepEqual(state().tasks, tasks);
  run('next', ['tools/board.mjs', 'review', 'D4', ...task]);
  command('next', ['complete', 'D4', ...task, 'Verified']);
  const completed = state();
  assert.deepEqual(completed.tasks.map(task => task.status), ['done', 'assigned', 'assigned']);
  assert.equal(completed.tasks[1].id, 'T2');
  assert.deepEqual(completed.tasks[2], tasks[2]);
  assert.deepEqual(completed.fileHashes, fileHashes);
});

test('the history CLI follows versions, failures, handoffs and automatic assignments without session data', t => {
  const { read, run, command, confirmStart } = fixture(t);
  const query = (...args) => JSON.parse(run(null, ['tools/board.mjs', 'history', ...args]));
  const task = ['T1', '1', 'A'];
  assert.deepEqual(query(), []);
  assert.equal(query('T1').current.status, 'assigned');
  command('current', sent);
  command('current', ['running', 'D3', ...task]);
  confirmStart();
  command('current', ['fail', 'D3', ...task, 'tests failed']);
  const v2 = { id: 'T1', version: 2, worker: 'A', writes: ['shared.js'], goal: 'Retry', acceptance: 'Retest' };
  command('current', ['revise', 'D3', ...task, JSON.stringify(v2), 'correct output']);
  for (const action of ['sent', 'running']) command('current', [action, 'D3', 'T1', '2', 'A']);
  const proof = (phase, ...args) =>
    run('worker-a', ['tools/board.mjs', phase, 'T1', '2', 'A', ...args]).trim().split(' | ').at(-1);
  command('current', ['started', 'D3', 'T1', '2', 'A', proof('start')]);
  const verified = proof('verify', proof('snapshot'));
  command('current', ['review', 'D3', 'T1', '2', 'A', verified]);
  command('current', ['pause', 'D3', 'D4']);
  command('next', ['takeover', 'D4', 'D3']);
  command('next', ['resume', 'D4']);
  command('next', ['complete', 'D4', 'T1', '2', 'A', 'five tests passed']);
  const raw = read();
  const entries = query();
  assert.deepEqual(entries.map(e => e.seq), entries.map((_, i) => i + 1));
  assert.deepEqual(entries, JSON.parse(raw).history);
  const first = query('T1', '1').events;
  assert.deepEqual(first.map(e => e.action), ['sent', 'running', 'started', 'fail', 'revise']);
  assert.equal(first.at(-2).changes[0].blockReason, 'tests failed');
  assert.equal(first.at(-1).changes[0].previous.goal, 'Edit');
  assert.equal(first.at(-1).reason, 'correct output');
  const last = query('T1', '2').events.at(-1);
  assert.equal(last.changes[0].verifiedHash, verified);
  assert.equal(last.changes[0].result, 'five tests passed');
  assert.equal(last.director, 'D4');
  assert.equal(query('T1', '2').events.find(e => e.action === 'takeover').handoff.from.director, 'D3');
  assert.equal(query('T2').events.at(-1).changes[0].checkpoint.files[0].hash, null);
  assert.deepEqual(query('--directors').map(e => e.action), ['pause', 'takeover', 'resume']);
  assert.doesNotMatch(JSON.stringify(entries), /worker-a|worker-b|workerBinding|nonce|CODEX_THREAD_ID/);
  run(null, ['tools/board.mjs', 'history', 'T1', '3'], 1);
  assert.equal(read(), raw);
});

test('restore CLI previews without edits and keeps a failed job blocked for a new version', t => {
  const { command, confirmStart, root, read, run } = fixture(t);
  assert.deepEqual(JSON.parse(run(null, ['tools/board.mjs', 'git-status'])), { git: null });
  const task = ['D3', 'T1', '1', 'A'];
  command('current', sent);
  command('current', ['running', ...task]);
  confirmStart();
  const file = join(root, 'shared.js');
  writeFileSync(file, 'unwanted');
  command('current', ['fail', ...task, '1 test failed']);
  const raw = read();
  const { token, after } = JSON.parse(command('current', ['restore-plan', ...task, 'shared.js']));
  assert.equal(after, null);
  assert.equal(read(), raw);
  assert.equal(readFileSync(file, 'utf8'), 'unwanted');
  command('current', ['restore', ...task, 'shared.js', token, '--approved', 'approved removal']);
  assert.equal(existsSync(file), false);
  assert.equal(JSON.parse(read()).tasks[0].needsRevision, true);
  assert.match(command('current', ['unblock', ...task], 1), /revise/);
  assert.match(run(null, ['tools/board.mjs', 'changes']), /No file changes/);
});

test('CLI preserves exclusive claims during takeover and hands them off only after a confirmed stop', t => {
  const { root, path, read, run, command, confirmStart } = fixture(t);
  const state = () => JSON.parse(read());
  const resources = () => run(null, ['tools/board.mjs', 'resources']);
  const common = { version: 1, goal: 'Build', acceptance: 'Check', resources: ['Unity:Main'] };
  const first = { ...common, id: 'T1', worker: 'A', writes: ['a.cs'] };
  const second = { ...common, id: 'T2', worker: 'B', writes: ['b.cs'], resources: ['unity:main'] };
  writeFileSync(path, JSON.stringify({ director: 'D3', mode: 'active', tasks: [] }));
  command('current', ['enqueue', 'D3', JSON.stringify([first, second])]);
  assert.match(resources(), /unity:main \| T1\/v1 \| A \| assigned/);
  assert.match(run(null, ['tools/board.mjs', 'workers']), /Queued T2\/v1.*Waiting for resource/);
  assert.match(run('current', ['tools/board.mjs', 'dispatch', 'D3', 'T2', '1', 'B'], 1), /queued/);
  command('current', sent);
  command('current', ['running', 'D3', 'T1', '1', 'A']);
  confirmStart();
  writeFileSync(join(root, 'a.cs'), 'unfinished');
  command('current', ['pause', 'D3', 'D4']);
  command('next', ['takeover', 'D4', 'D3']);
  assert.match(resources(), /paused.*held 1[\s\S]*T1\/v1.*running/);
  command('next', ['resume', 'D4']);
  command('next', ['fail', 'D4', 'T1', '1', 'A', 'runner exited']);
  const held = state().tasks[0].heldHashes;
  assert.equal(held['a.cs'], scanFiles(root)['a.cs']);
  const release = ['release-resources', 'D4', 'T1', '1', 'A', '--stopped', 'confirmed process exit'];
  const before = read();
  command('current', release, 1);
  command('next', release.slice(0, -1), 1);
  assert.equal(read(), before);
  writeFileSync(join(root, 'a.cs'), 'drift');
  assert.match(command('next', release, 1), /Changed while blocked/);
  assert.equal(read(), before);
  writeFileSync(join(root, 'a.cs'), 'unfinished');
  command('next', release);
  assert.match(resources(), /held 1[\s\S]*unity:main \| T2\/v1 \| B \| assigned/);
  assert.deepEqual(state().tasks[0].heldHashes, held);
  assert.match(command('next', ['unblock', 'D4', 'T1', '1', 'A'], 1), /revise/);
  const event = JSON.parse(run(null, ['tools/board.mjs', 'history'])).at(-1);
  assert.equal(event.action, 'release-resources');
  assert.equal(event.reason, 'confirmed process exit');
  assert.equal(event.changes[0].resourcesReleased, true);
  assert.deepEqual(event.changes[0].resources, first.resources);
  assert.deepEqual(event.changes[1].resources, second.resources);
  assert.equal(event.changes[1].checkpoint.files[0].path, 'b.cs');
  run('next', ['tools/board.mjs', 'dispatch', 'D4', 'T2', '1', 'B']);
});

test('a failed parallel CLI scan leaves the entire board intact and releases its lock',
  { skip: availableParallelism() < 2 }, t => {
    const { root, path, read, run, command } = fixture(t);
    const script = join(root, 'tools', 'hash-worker.mjs');
    const original = readFileSync(script);
    for (let i = 0; i < 260; i++) writeFileSync(join(root, 'f' + i), 'source');
    const initial = JSON.parse(read());
    initial.fileHashes = scanFiles(root);
    writeFileSync(path, JSON.stringify(initial));
    const before = read();
    writeFileSync(script, 'process.exit(2);');
    assert.match(command('current', sent, 1), /hashing thread/);
    assert.equal(read(), before);
    assert.equal(lockInfo(path), null);
    assert.equal(existsSync(path + '.tmp'), false);
    writeFileSync(script, original);
    command('current', sent);
    command('current', ['running', 'D3', 'T1', '1', 'A']);
    const start = run('worker-a', ['tools/board.mjs', 'start', 'T1', '1', 'A']);
    assert.match(start, /Start check passed/);
    writeFileSync(join(root, 'f259'), 'SOURCE');
    assert.match(command('current', ['started', 'D3', 'T1', '1', 'A', start.trim().split(' | ').at(-1)], 1),
      /Outside write scope.*f259/);
    assert.equal(JSON.parse(read()).tasks[0].startHash, undefined);
  });
