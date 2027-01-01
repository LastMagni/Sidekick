import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPolicy } from '../tools/file-policy.mjs';
import { scanWorkspace } from '../tools/files.mjs';
import { initProject } from '../tools/init.mjs';

const cli = fileURLToPath(new URL('../tools/sidekick.mjs', import.meta.url));
const board = '.ai/board.json';
const policy = '.ai/file-policy.json';
const sessions = '.ai/local/sessions.json';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sidekick scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = name => join(root, name);
  const read = name => readFileSync(file(name), 'utf8');
  const write = (name, data = name) => {
    mkdirSync(dirname(file(name)), { recursive: true });
    writeFileSync(file(name), data);
  };
  const exec = (program, args, status = 0, actor) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
    if (actor) env.CODEX_THREAD_ID = actor;
    else delete env.CODEX_THREAD_ID;
    const result = spawnSync(program, args, { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return (result.stdout + result.stderr).trim();
  };
  const run = (args, status, actor) => exec(process.execPath, [cli, ...args], status, actor);
  const git = (...args) => exec('git', ['--no-optional-locks', ...args]);
  return { root, file, read, write, run, git };
}

test('dry run previews an explicit project without touching either working tree', t => {
  const { root, file, write, run } = fixture(t);
  write('demo space/AGENTS.md', 'local rules');
  const list = JSON.parse(run(['presets']));
  assert.match(run(['--version']), /^\d+\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(list).sort(), ['generic', 'media', 'node', 'python', 'rust', 'unity']);
  const preview = JSON.parse(run(['--project', 'demo space', 'init', '--preset', 'python', '--dry-run']));
  assert.equal(preview.dryRun, true);
  assert.ok(preview.policy.exclude.includes('.venv'));
  assert.deepEqual(readdirSync(root), ['demo space']);
  assert.deepEqual(readdirSync(file('demo space')), ['AGENTS.md']);
  assert.match(run(['board'], 1), /No board/);
  assert.match(run(['--project', 'missing', 'init'], 1), /existing project/);
  assert.ok(!existsSync(file('missing')));
});

test('initialization keeps project files, local links and custom policy bytes across runs', t => {
  const { root, file, read, write, run } = fixture(t);
  const before = 'custom-rule\r\n# keep me';
  write('.gitignore', before);
  write('tools/board.mjs', 'existing project tool');
  write('AGENTS.md', 'existing rules');
  write('README.md', 'existing docs');
  write(policy, '{ "exclude": ["my-cache"] }\n');
  const initial = JSON.parse(run(['init', '--director', 'Lead']));
  assert.equal(initial.director, 'Lead');
  assert.deepEqual(JSON.parse(read(board)), { director: 'Lead', mode: 'active', tasks: [] });
  assert.ok(existsSync(file('.ai/local')));
  assert.ok(!existsSync(file(sessions)));
  write(sessions, 'synthetic links');
  write('.ai/local/recovery/held', 'original');
  const updated = read('.gitignore');
  assert.ok(updated.startsWith(before + '\r\n'));
  assert.match(updated, /\/\.ai\/local\//);
  const current = read(board);
  assert.deepEqual(initProject(root, {}).changes, []);
  assert.throws(() => initProject(root, { director: 'Other' }), /Director differs/);
  assert.throws(() => initProject(root, { preset: ['rust'] }), /policy differs/);
  assert.equal(read('.gitignore'), updated);
  assert.equal(read(policy), '{ "exclude": ["my-cache"] }\n');
  assert.equal(read(board), current);
  assert.equal(read(sessions), 'synthetic links');
  assert.equal(read('.ai/local/recovery/held'), 'original');
  assert.equal(read('tools/board.mjs'), 'existing project tool');
  assert.equal(read('AGENTS.md'), 'existing rules');
  assert.equal(read('README.md'), 'existing docs');
  assert.match(run(['board']), /Director Lead .* active/);
});

for (const [name, omitted, kept] of [
  ['generic', ['build/out', 'dist/app.js', 'coverage/results'], ['src/build/config.js']],
  ['python', ['.venv/bin/python', 'pkg.egg-info/PKG-INFO', '.pytest_cache/result'], ['pyproject.toml', 'src/app.py']],
  ['node', ['.next/app', 'node_modules/pkg/main.js', '.vite/file'], ['public/index.html', 'package-lock.json']],
  ['rust', ['target/debug/app'], ['Cargo.lock', 'src/lib.rs']],
  ['unity', ['Library/db', 'Temp/worker', 'obj/data', 'Game.csproj', 'Game.slnx'], [
    'Assets/Script.cs.meta', 'Assets/Script.cs', 'Packages/manifest.json', 'ProjectSettings/ProjectVersion.txt',
  ]],
  ['media', ['.voice-cache/file', 'outputs/video.mp4', '.film/preview'], ['public/source.wav', 'film/script.json']],
]) {
  test(name + ' applies literal paths through the production scanner', t => {
    const { root, file, write } = fixture(t);
    for (const f of [...omitted, ...kept, '.env', '.env.local', 'debug.log']) write(f);
    const opts = { preset: [name] };
    initProject(root, opts);
    const data = scanWorkspace(file(board), { tasks: [] });
    assert.deepEqual(Object.keys(data).sort(), ['.gitignore', ...kept].sort());
    assert.deepEqual(initProject(root, opts).changes, []);
    assert.ok(readPolicy(root).hash);
  });
}

test('combine presets and keep selected paths inside excluded directories', t => {
  const { file, run, write } = fixture(t);
  for (const n of ['.venv/a', '.next/b', 'assets/generated/c', 'assets/generated/keep', 'outputs/out']) write(n);
  const args = ['init', '--preset', 'python', '--preset', 'node', '--preset', 'media',
    '--exclude', 'assets/generated', '--include', 'assets/generated/keep', '--include', 'outputs'];
  run(args);
  assert.deepEqual(Object.keys(scanWorkspace(file(board), { tasks: [] })).sort(),
    ['.gitignore', 'assets/generated/keep', 'outputs/out']);
  assert.deepEqual(JSON.parse(run(args)).changes, []);
});

test('invalid options, unknown presets and unsafe paths fail before writes', t => {
  const { root, run } = fixture(t);
  for (const args of [['--preset', 'unknown'], ['--preset', 'constructor'], ['--exclude', '../outside'],
    ['--include', '.ai/local'], ['--exclude', '*.tmp'], ['--director', ' '], ['--unexpected'],
    ['--exclude', 'Cache', '--include', 'CACHE']]) {
    run(['init', ...args], 1);
    assert.deepEqual(readdirSync(root), []);
  }
});

test('existing malformed or unfinished state cannot be reset by init', t => {
  const { root, file, write, read } = fixture(t);
  const empty = { director: 'D1', mode: 'active', tasks: [] };
  for (const old of ['broken', { ...empty, mode: 'paused' }, { ...empty, pendingRestore: {} },
    { ...empty, tasks: [{ id: 'T1', version: 1, worker: 'A', status: 'queued', goal: 'x', acceptance: 'y', writes: [] }] }]) {
    write(board, JSON.stringify(old));
    assert.throws(() => initProject(root, {}), /Invalid existing board|Cannot initialize/);
    assert.equal(read(board), JSON.stringify(old));
    assert.ok(!existsSync(file('.gitignore')));
    assert.ok(!existsSync(file(policy)));
  }
  write(board, JSON.stringify(empty));
  write(board + '.tmp', 'pending save');
  assert.throws(() => initProject(root, {}), /pending board save/);
  assert.equal(read(board + '.tmp'), 'pending save');
});

test('local recovery files, active locks and invalid policies are preserved', t => {
  const { root, file, write, read } = fixture(t);
  write('.ai/local/recovery/data', 'backup');
  assert.throws(() => initProject(root, {}), /without a board/);
  assert.equal(read('.ai/local/recovery/data'), 'backup');
  write(board, JSON.stringify({ director: 'D1', mode: 'active', tasks: [] }));
  write(policy, 'invalid');
  assert.throws(() => initProject(root, {}), /Invalid JSON/);
  write(board + '.lock/marker', 'owner');
  assert.throws(() => initProject(root, {}), /lock/);
  assert.equal(read(board + '.lock/marker'), 'owner');
  assert.ok(!existsSync(file('.gitignore')));
});

test('a linked control directory or hard-linked ignore file cannot redirect setup', t => {
  const { root, file, read, write } = fixture(t);
  write('existing', 'untouched');
  linkSync(file('existing'), file('.gitignore'));
  assert.throws(() => initProject(root, {}), /single-link/);
  assert.equal(read('existing'), 'untouched');
  mkdirSync(file('target'));
  mkdirSync(file('second'));
  symlinkSync(file('target'), file('second/.ai'), 'junction');
  assert.throws(() => initProject(file('second'), {}), /ordinary project/);
  assert.deepEqual(readdirSync(file('target')), []);
});

test('Git privacy and tracked file conflicts are checked before a policy is saved', t => {
  const { root, file, write, read, git } = fixture(t);
  git('init', '--quiet');
  write('target/manual.txt');
  git('add', '--', 'target/manual.txt');
  assert.throws(() => initProject(root, { preset: ['rust'] }), /tracked path/);
  assert.deepEqual(readdirSync(root).sort(), ['.git', 'target']);
  const options = { preset: ['rust'], include: ['target/manual.txt'] };
  initProject(root, options);
  assert.deepEqual(initProject(root, options).changes, []);
  for (const f of [board, sessions, '.ai/local/recovery/blob', board + '.tmp', board + '.lock/owner', 'HANDOFF.md']) {
    assert.equal(git('check-ignore', '--', f), f);
  }
  assert.match(git('status', '--porcelain', '--untracked-files=all'), /file-policy\.json/);
  const original = read(board);
  git('add', '-f', '--', board);
  assert.throws(() => initProject(root, {}), /already tracks/);
  assert.equal(read(board), original);
  assert.ok(existsSync(file(policy)));
});

test('preflight detects tracked files under built-in output directories', t => {
  const { root, file, write, git } = fixture(t);
  git('init', '--quiet');
  write('build/source.c');
  git('add', '--force', '--', 'build/source.c');
  assert.throws(() => initProject(root, { 'dry-run': true }), /tracked path/);
  assert.ok(!existsSync(file('.ai')));
  initProject(root, { include: ['build/source.c'] });
  assert.ok(scanWorkspace(file(board), { tasks: [] })['build/source.c']);
});

test('init checks actual private links even if Git ignores other local files', t => {
  const { root, write, git } = fixture(t);
  git('init', '--quiet');
  write('.gitignore', ['/.ai/board.json*', '/.ai/local/*', '!/.ai/local/sessions.json', '/HANDOFF.md', ''].join('\n'));
  const plan = initProject(root);
  assert.ok(plan.changes.includes('Append .gitignore'));
  assert.equal(git('check-ignore', '--', sessions), sessions);
});

test('shared CLI routes every phase to the selected board and enforces session checks', t => {
  const { file, read, write, run, git } = fixture(t);
  git('init', '--quiet');
  run(['init']);
  const original = read(board);
  const project = 'other project';
  const at = ['--project', project];
  write(project + '/src/input.js');
  run([...at, 'init', '--preset', 'node']);
  write(project + '/' + sessions, JSON.stringify({
    projectId: 'example', directors: { D1: 'director-test' }, workers: { A: 'assigned-test' },
  }));
  const args = ['T1', '1', 'A'];
  const tx = (action, ...rest) => run([...at, 'queue', action, 'D1', ...rest], 0, 'director-test');
  const proof = (action, ...rest) => run([...at, 'board', action, ...args, ...rest], 0, 'assigned-test').split(' | ').at(-1);
  const request = JSON.stringify({ id: 'T1', version: 1, worker: 'A', reads: ['src/input.js'],
    writes: ['src/out.js'], goal: 'Write output', acceptance: 'Output is present' });
  assert.equal(JSON.parse(run([...at, 'board', 'git-status'])).git.head, null);
  assert.match(run([...at, 'queue', 'enqueue', 'D1', request], 1, 'other-test'), /session/);
  tx('enqueue', request);
  run([...at, 'board', 'dispatch', 'D1', ...args], 0, 'director-test');
  tx('sent', ...args);
  tx('running', ...args);
  assert.match(run([...at, 'board', 'start', ...args], 1, 'other-test'), /Worker session/);
  tx('started', ...args, proof('start'));
  write(project + '/src/out.js', 'output');
  const before = proof('snapshot');
  assert.equal(read(project + '/src/out.js'), 'output');
  const verified = proof('verify', before);
  tx('review', ...args, verified);
  run([...at, 'board', 'review', 'D1', ...args], 0, 'director-test');
  tx('complete', ...args, 'Output exists');
  const completed = JSON.parse(read(project + '/' + board));
  assert.equal(completed.tasks[0].status, 'done');
  assert.equal(completed.history.at(-1).action, 'complete');
  assert.equal(read(board), original);
  assert.match(run([...at, 'queue', 'lock-info']), /No lock/);
  assert.deepEqual(JSON.parse(run(['board', 'history'])), []);
});

test('setup preserves a non-UTF-8 ignore file without adding project files', t => {
  const { root, file } = fixture(t);
  const invalid = Buffer.from([255, 255, 10]);
  writeFileSync(file('.gitignore'), invalid);
  assert.throws(() => initProject(root), /UTF-8/);
  assert.deepEqual(readFileSync(file('.gitignore')), invalid);
  assert.deepEqual(readdirSync(root), ['.gitignore']);
});
