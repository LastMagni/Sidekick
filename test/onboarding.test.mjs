import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectPresets } from '../tools/presets.mjs';

const cli = fileURLToPath(new URL('../tools/sidekick.mjs', import.meta.url));
const board = '.ai/board.json';
const local = '.ai/local/sessions.json';
const lead = 'simulated-lead';
const first = 'simulated-first';
const second = 'simulated-second';
const workspace = 'simulated-project';
const request = { projectId: workspace, workers: { A: first } };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sidekick adoption-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = name => join(root, name);
  const read = name => readFileSync(path(name), 'utf8');
  function put(name, value = '') {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  function exec(bin, args, { actor, input, status = 0 } = {}) {
    const env = { ...process.env, CODEX_HOME: path('codex-home') };
    for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
    delete env.CODEX_THREAD_ID;
    if (actor) env.CODEX_THREAD_ID = actor;
    const child = spawnSync(bin, args, { cwd: root, env, input, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.ifError(child.error);
    const output = (child.stdout + child.stderr).trim();
    assert.equal(child.status, status, output);
    for (const value of [lead, first, second, workspace]) assert.ok(!output.includes(value), 'Private value in output');
    return output;
  }
  const run = (args, options) => exec(process.execPath, [cli, ...args], options);
  const git = (...args) => exec('git', ['--no-optional-locks', ...args]);
  const doctor = (flags = [], status = 0, actor) => JSON.parse(run(['doctor', '--json', ...flags], { status, actor }));
  const connect = (body = request, status = 0, actor = lead, ...args) => run(['connect', 'D1', '--stdin', ...args],
    { status, actor, input: typeof body === 'string' ? body : JSON.stringify(body) });
  return { root, path, read, put, git, run, doctor, connect };
}

test('doctor and setup preview leave a mixed project intact, then setup converges', t => {
  const { root, path, read, put, run, doctor } = fixture(t);
  const rules = '\uFEFF# Existing instructions\r\n\r\nKeep local tests';
  put('AGENTS.md', rules);
  put('pyproject.toml');
  put('package.json', '{}');
  put('.venv/a');
  put('.next/b');
  const before = readdirSync(root);
  const initial = doctor(['--strict'], 2);
  assert.equal(initial.status, 'needs-setup');
  assert.deepEqual(initial.detectedPresets, ['python', 'node']);
  const plan = JSON.parse(run(['setup', '--dry-run']));
  assert.deepEqual(plan.presets, initial.detectedPresets);
  assert.ok(plan.changes.includes('Append AGENTS.md'));
  assert.deepEqual(before, readdirSync(root));
  assert.equal(read('AGENTS.md'), rules);
  assert.deepEqual(JSON.parse(run(['setup'])).changes, plan.changes);
  const content = read('AGENTS.md');
  assert.ok(content.startsWith(rules + '\r\n\r\n'));
  assert.equal(content.replaceAll('\r\n', '').includes('\n'), false);
  assert.deepEqual(JSON.parse(run(['setup'])).changes, []);
  assert.equal(read('AGENTS.md'), content);
  const ready = doctor(['--scan']);
  assert.equal(ready.status, 'needs-connect');
  assert.equal(ready.files, 4);
  assert.equal(existsSync(path(local)), false);
});

test('explicit roots stay separate and init still leaves instructions untouched', t => {
  const { path, read, put, run } = fixture(t);
  put('AGENTS.md', 'outer project');
  put('inner app/Cargo.toml');
  const prefix = ['--project', 'inner app'];
  run([...prefix, 'init', '--exclude', 'cache']);
  const policy = read('inner app/.ai/file-policy.json');
  assert.ok(!existsSync(path('inner app/AGENTS.md')));
  run([...prefix, 'setup']);
  assert.equal(read('inner app/.ai/file-policy.json'), policy);
  assert.equal(read('AGENTS.md'), 'outer project');
  assert.ok(!existsSync(path(board)));
  assert.equal(JSON.parse(run([...prefix, 'doctor', '--json'])).status, 'needs-connect');
});

test('detects root markers without scanning unrelated child projects, explicit presets win', t => {
  const { root, read, put, run } = fixture(t);
  put('web/package.json');
  assert.deepEqual(detectPresets(root), ['generic']);
  put('Cargo.toml');
  put('Assets/file');
  put('ProjectSettings/file');
  assert.deepEqual(detectPresets(root), ['rust', 'unity']);
  run(['setup', '--preset', 'media']);
  const policy = JSON.parse(read('.ai/file-policy.json'));
  assert.ok(policy.exclude.includes('outputs') && !policy.exclude.includes('target'));
});

test('edited or incomplete guidance blocks a rewrite before any new project state', t => {
  const { path, put, read, run, doctor } = fixture(t);
  const existing = '<!-- sidekick:begin -->\ncustom project rule';
  put('AGENTS.md', existing);
  assert.equal(doctor([], 1).status, 'blocked');
  run(['setup'], { status: 1 });
  assert.equal(read('AGENTS.md'), existing);
  assert.ok(!existsSync(path('.ai')) && !existsSync(path('.gitignore')));
});

test('setup and connect reject hard links and do not follow a redirected control file', t => {
  const { path, read, put, run, connect } = fixture(t);
  put('other', 'unmodified');
  linkSync(path('other'), path('AGENTS.md'));
  run(['setup'], { status: 1 });
  run(['init']);
  linkSync(path('other'), path(local));
  connect(request, 1);
  assert.equal(read('other'), 'unmodified');
  assert.ok(!existsSync(path(board + '.lock')));
});

test('private links support previews, repeated input, additions and a verified Director', t => {
  const { path, read, run, connect, doctor, git } = fixture(t);
  git('init', '--quiet');
  run(['setup']);
  const before = read(board);
  assert.equal(JSON.parse(connect(request, 0, lead, '--dry-run')).changed, true);
  assert.ok(!existsSync(path(local)));
  assert.equal(JSON.parse(connect()).changed, true);
  assert.equal(doctor().status, 'linked');
  assert.equal(doctor(['--director', '--strict'], 0, lead).status, 'ready');
  assert.equal(doctor(['--director'], 1, first).status, 'blocked');
  const saved = read(local);
  assert.equal(JSON.parse(connect()).changed, false);
  assert.equal(read(local), saved);
  const added = { projectId: workspace, workers: { B: second }, directors: { D2: 'next-lead' } };
  assert.equal(JSON.parse(connect(added)).workers, 2);
  assert.deepEqual(JSON.parse(read(local)), { projectId: workspace, directors: { D1: lead, D2: 'next-lead' },
    workers: { A: first, B: second } });
  assert.equal(read(board), before);
  assert.equal(git('check-ignore', '--', local), local);
  assert.deepEqual(readdirSync(path('.ai/local')), ['sessions.json']);
});

test('missing host identity, role conflicts and foreign projects fail without mutating stored links', t => {
  const { path, read, run, connect } = fixture(t);
  run(['setup']);
  run(['connect', 'D1', '--stdin'], { input: JSON.stringify(request), status: 1 });
  run(['connect', 'D1', '--private', first], { actor: lead, status: 1 });
  assert.ok(!existsSync(path(local)));
  connect();
  const saved = read(local);
  for (const input of [
    { ...request, projectId: 'other' }, { ...request, workers: { A: second } },
    { ...request, workers: { B: first } }, { ...request, workers: { B: lead } },
    { ...request, workers: { D1: second } }, { ...request, workers: { B: ' ' } },
    { ...request, directors: { D1: second } }, { ...request, directors: { B: first } },
    { ...request, workers: { constructor: second } }, { ...request, workers: [] },
    { ...request, unknown: 'unrecognized' }, '{' + first,
  ]) connect(input, 1);
  connect(request, 1, second);
  run(['connect', 'D2', '--stdin'], { actor: lead, input: JSON.stringify(request), status: 1 });
  assert.equal(read(local), saved);
  assert.ok(!existsSync(path(board + '.lock')));
});

test('doctor flags pending writes and bad private JSON without echoing any data', t => {
  const { put, run, read, connect, doctor } = fixture(t);
  run(['setup']);
  put(local, '{' + first);
  assert.equal(doctor().status, 'linked');
  assert.equal(doctor(['--director'], 1, lead).status, 'blocked');
  connect(request, 1);
  assert.equal(read(local), '{' + first);
  put(local + '.tmp', 'unfinished');
  run(['setup'], { status: 1 });
  assert.equal(doctor([], 1).status, 'blocked');
  connect(request, 1);
  assert.equal(read(local + '.tmp'), 'unfinished');
});

test('tracked private files, disabled ignores and active locks stop connection', t => {
  const { put, read, run, git, doctor, connect } = fixture(t);
  git('init', '--quiet');
  run(['setup']);
  const savedRules = read('.gitignore');
  put('.gitignore', '');
  connect(request, 1);
  assert.equal(doctor([], 1).status, 'blocked');
  put('.gitignore', savedRules);
  put(board + '.lock/marker');
  connect(request, 1);
  assert.equal(doctor([], 1).status, 'blocked');
  assert.equal(read(board + '.lock/marker'), '');
});

test('doctor and connect fail closed if Git starts tracking a private file', t => {
  const { run, git, doctor, connect, read } = fixture(t);
  git('init', '--quiet');
  run(['setup']);
  connect();
  const saved = read(local);
  git('add', '-f', '--', local);
  connect(request, 1);
  assert.equal(doctor(['--director'], 1, lead).status, 'blocked');
  assert.equal(read(local), saved);
});

test('an actual task uses the new connection and protects work during assignment', t => {
  const { read, put, run, connect, doctor } = fixture(t);
  put('input.txt', 'sample');
  run(['setup']);
  connect();
  const task = { id: 'T1', version: 1, worker: 'A', reads: ['input.txt'], writes: [],
    goal: 'Check the input', acceptance: 'One passing check' };
  const tx = (command, ...rest) => run(['queue', command, 'D1', ...rest], { actor: lead });
  const args = ['T1', '1', 'A'];
  const proof = (command, ...rest) => run(['board', command, ...args, ...rest], { actor: first }).split(' | ').at(-1);
  tx('enqueue', JSON.stringify(task));
  const state = read(board);
  connect({ projectId: workspace, workers: { B: second } }, 1);
  run(['setup'], { status: 1 });
  assert.equal(read(board), state);
  run(['board', 'dispatch', 'D1', ...args], { actor: lead });
  tx('sent', ...args);
  tx('running', ...args);
  run(['board', 'start', ...args], { actor: second, status: 1 });
  tx('started', ...args, proof('start'));
  const before = proof('snapshot');
  assert.equal(read('input.txt'), 'sample');
  const after = proof('verify', before);
  tx('review', ...args, after);
  run(['board', 'review', 'D1', ...args], { actor: lead });
  tx('complete', ...args, 'Input checked, one test passed');
  assert.equal(JSON.parse(read(board)).tasks[0].status, 'done');
  assert.equal(doctor(['--scan', '--director'], 0, lead).status, 'ready');
  for (const secret of [workspace, lead, first]) assert.ok(!read(board).includes(secret));
});

test('skill installation works outside a project and preserves customized skills', t => {
  const { path, put, read, run } = fixture(t);
  const skill = 'codex-home/skills/sidekick/SKILL.md';
  assert.equal(JSON.parse(run(['install-skill', '--dry-run'])).changed, true);
  assert.ok(!existsSync(path('codex-home')));
  assert.equal(JSON.parse(run(['install-skill'])).changed, true);
  assert.equal(read(skill), readFileSync(new URL('../skills/sidekick/SKILL.md', import.meta.url), 'utf8'));
  assert.equal(JSON.parse(run(['install-skill'])).changed, false);
  put(skill, 'project-specific version');
  run(['install-skill'], { status: 1 });
  for (const flags of [['--update'], ['--update', '--dry-run']]) {
    assert.match(run(['install-skill', ...flags], { status: 1 }), /Preserve/);
  }
  assert.equal(read(skill), 'project-specific version');
  assert.ok(!existsSync(path('.ai')));
});

test('a paused Director can link only the named successor without reassigning live work', t => {
  const { run, connect, read, path, doctor } = fixture(t);
  const next = 'simulated-successor';
  const payload = { projectId: workspace, directors: { D2: next } };
  const as = (actor, args, status = 0) => run(['queue', ...args], { actor, status });
  run(['setup']);
  connect();
  as(lead, ['enqueue', 'D1', JSON.stringify({
    id: 'T1', version: 1, worker: 'A', writes: [], resources: ['editor'], goal: 'Check', acceptance: 'Pass',
  })]);
  const links = read(local);
  as(lead, ['pause', 'D1', 'A'], 1);
  as(lead, ['pause', 'D1', 'D2']);
  const paused = read(board);
  const request = ['connect', 'D1', '--stdin'];
  assert.equal(JSON.parse(connect(payload, 0, lead, '--dry-run')).changed, true);
  assert.equal(read(local), links);
  for (const body of [
    { projectId: workspace }, { ...payload, workers: { B: second } },
    { ...payload, directors: { D3: second } }, { ...payload, directors: { D2: next, D3: second } },
    { ...payload, projectId: 'other-project' }, { ...payload, directors: { D2: first } },
  ]) connect(body, 1);
  run(request, { input: JSON.stringify(payload), actor: next, status: 1 });
  as(next, ['takeover', 'D2', 'D1'], 1);
  assert.equal(read(local), links);
  assert.equal(JSON.parse(connect(payload)).changed, true);
  assert.equal(JSON.parse(connect(payload)).changed, false);
  assert.equal(read(board), paused);
  const old = JSON.parse(links);
  assert.deepEqual(JSON.parse(read(local)), { ...old, directors: { ...old.directors, D2: next } });
  connect({ ...payload, directors: { D2: second } }, 1);
  as(next, ['takeover', 'D2', 'D1']);
  as(lead, ['resume', 'D1'], 1);
  assert.equal(JSON.parse(read(board)).mode, 'paused');
  as(next, ['resume', 'D2']);
  const active = JSON.parse(read(board));
  assert.deepEqual(active.tasks, JSON.parse(paused).tasks);
  assert.deepEqual(active.fileHashes, JSON.parse(paused).fileHashes);
  assert.equal(active.director, 'D2');
  assert.equal(doctor(['--director', '--scan', '--strict'], 0, next).status, 'ready');
  assert.ok(!read(board).includes(next));
  assert.ok(!existsSync(path(board + '.lock')));
});

test('setup rejects Director aliases that connect cannot bind', t => {
  const { run, path } = fixture(t);
  for (const name of ['two roles', 'to\tgether', '__proto__', 'prototype', 'constructor']) {
    run(['setup', '--director', name], { status: 1 });
    assert.ok(!existsSync(path('.ai')));
  }
});

test('doctor catches lost active bindings and queue writes preserve pending links', t => {
  const { run, connect, read, put, doctor, path } = fixture(t);
  run(['setup']);
  connect();
  const task = { id: 'T1', version: 1, worker: 'A', writes: [], goal: 'Check', acceptance: 'Pass' };
  run(['queue', 'enqueue', 'D1', JSON.stringify(task)], { actor: lead });
  const initial = read(board);
  put(local + '.tmp', 'unfinished');
  run(['queue', 'sent', 'D1', 'T1', '1', 'A'], { actor: lead, status: 1 });
  assert.equal(read(board), initial);
  assert.equal(read(local + '.tmp'), 'unfinished');
  rmSync(path(local + '.tmp'));
  const damaged = JSON.parse(initial);
  delete damaged.tasks[0].workerBinding;
  put(board, damaged);
  assert.equal(doctor(['--director', '--scan', '--strict'], 1, lead).status, 'blocked');
  assert.deepEqual(JSON.parse(read(board)), damaged);
});

test('queue reads multiline JSON from standard input for enqueue and revise without exposing bad input', t => {
  const { run, connect, read } = fixture(t);
  run(['setup']);
  connect();
  const args = ['queue', 'enqueue', 'D1'];
  const request = { id: 'T1', version: 1, worker: 'A', writes: [], reads: ['future'],
    goal: 'Check "future" input', acceptance: 'Check both spaces and quotes' };
  const input = '\uFEFF' + JSON.stringify([request], null, 2) + '\r\n';
  const before = read(board);
  for (const bad of ['', '{private-text', '{"id":']) {
    const error = run([...args, '--stdin'], { actor: lead, input: bad, status: 1 });
    assert.match(error, /Invalid task JSON/);
    assert.ok(!error.includes('private-text'));
    assert.equal(read(board), before);
  }
  run([...args, '--stdin'], { actor: lead, input });
  assert.deepEqual(JSON.parse(read(board)).tasks[0], { ...request, status: 'queued' });
  run(['queue', 'revise', 'D1', 'T1', '1', 'A', '--stdin', 'New scope'], {
    actor: lead, input: JSON.stringify({ ...request, reads: [], version: 2 }),
  });
  const next = JSON.parse(read(board));
  assert.equal(next.tasks[0].version, 2);
  assert.equal(next.tasks[0].status, 'assigned');
  assert.equal(next.history.at(-1).reason, 'New scope');
});

test('diagnostics, review and approval agree on an index change after verification', t => {
  const { run, put, read, git, doctor, connect } = fixture(t);
  git('init', '--quiet');
  put('sample', 'before');
  git('add', '--', 'sample');
  run(['setup']);
  connect();
  const payload = { id: 'T1', version: 1, worker: 'A', writes: ['sample'], goal: 'Change', acceptance: 'Check' };
  const identity = ['T1', '1', 'A'];
  const action = (command, ...values) => run(['queue', command, 'D1', ...identity, ...values], { actor: lead });
  const proof = (phase, ...args) => run(['board', phase, ...identity, ...args], { actor: first }).split(' | ').at(-1);
  run(['queue', 'enqueue', 'D1', JSON.stringify(payload)], { actor: lead });
  action('sent');
  action('running');
  action('started', proof('start'));
  put('sample', 'after');
  action('review', proof('verify', proof('snapshot')));
  const before = read(board);
  git('add', '--', 'sample');
  const diagnostic = doctor(['--director', '--scan', '--strict'], 1, lead);
  assert.equal(diagnostic.status, 'blocked');
  assert.ok(diagnostic.checks.some(c => c.name === 'checkpoint' && c.status === 'error'));
  run(['board', 'review', 'D1', ...identity], { actor: lead, status: 1 });
  run(['queue', 'complete', 'D1', ...identity, 'Checked'], { actor: lead, status: 1 });
  assert.equal(read(board), before);
});

test('an existing policy warns when Git starts tracking an excluded deliverable', t => {
  const { run, put, git, doctor } = fixture(t);
  git('init', '--quiet');
  run(['setup']);
  put('dist/manual', 'source');
  git('add', '--', 'dist/manual');
  const report = doctor(['--scan']);
  assert.ok(report.checks.some(c => c.name === 'coverage' && c.status === 'warning'));
  assert.equal(report.excludedTracked, 1);
});

test('a skill refresh is idempotent and cannot replace a linked skill file', t => {
  const { run, read, path } = fixture(t);
  const file = 'codex-home/skills/sidekick/SKILL.md';
  const options = ['install-skill', '--update'];
  assert.equal(JSON.parse(run([...options, '--dry-run'])).changed, true);
  assert.equal(JSON.parse(run(options)).changed, true);
  const installed = read(file);
  assert.equal(JSON.parse(run(options)).changed, false);
  linkSync(path(file), path('shared-copy'));
  run(options, { status: 1 });
  assert.equal(read('shared-copy'), installed);
  assert.equal(read(file), installed);
});

test('damaged board input and invalid requests do not print private fragments', t => {
  const { run, connect, put, read } = fixture(t);
  run(['setup']);
  connect();
  const saved = read(board);
  const request = { id: first, version: -1, worker: 'A', writes: [], goal: 'Inspect', acceptance: 'Pass' };
  const error = run(['queue', 'enqueue', 'D1', JSON.stringify(request)], { actor: lead, status: 1 });
  assert.match(error, /session ID/);
  assert.equal(read(board), saved);
  for (const text of ['private-example', '{"broken": private-example}']) {
    put(board, text);
    for (const args of [['board'], ['queue', 'pause', 'D1']]) {
      const response = run(args, { actor: lead, status: 1 });
      assert.match(response, /board JSON/);
      assert.ok(!response.includes('private-'));
      assert.equal(read(board), text);
    }
  }
});

test('queue and board help work without a board and explain handoff argument order', t => {
  const { root, run } = fixture(t);
  const queue = run(['queue']);
  assert.equal(queue, run(['queue', '--help']));
  assert.match(queue, /pause DIRECTOR \[SUCCESSOR\]/);
  assert.match(queue, /takeover SUCCESSOR DIRECTOR/);
  assert.match(queue, /resume DIRECTOR/);
  assert.match(run(['board', '--help']), /verify ID VERSION WORKER SNAPSHOT/);
  assert.deepEqual(readdirSync(root), []);
});
