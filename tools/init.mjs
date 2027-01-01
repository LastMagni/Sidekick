import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateBoard } from './board.mjs';
import { withBoardLock } from './board-lock.mjs';
import { gitState } from './checkpoint.mjs';
import { compilePolicy, excluded, protectedPath, readPolicy } from './file-policy.mjs';
import { appendInstructions, instructionPlan } from './instructions.mjs';
import { detectPresets, presetPolicy } from './presets.mjs';
import { createBoard } from './queue.mjs';

const stat = file => lstatSync(file, { throwIfNoEntry: false });

export function checkPath(file, directory = false) {
  const entry = stat(file);
  if (entry && !(directory ? entry.isDirectory() : entry.isFile() && entry.nlink === 1)) {
    throw new Error('Sidekick requires ordinary project directories and single-link control files.');
  }
  return !!entry;
}

export function projectRoot(directory) {
  if (!directory?.trim() || !checkPath(directory, true)) throw new Error('Choose an existing project directory.');
  const root = realpathSync(directory);
  checkPath(join(root, '.ai'), true);
  checkPath(join(root, '.ai', 'local'), true);
  checkPath(join(root, '.ai', 'board.json'));
  return root;
}

const privatePaths = ['.ai/board.json', '.ai/board.json.tmp', '.ai/board.json.lock/', '.ai/local/', 'HANDOFF.md'];
const rules = privatePaths.map(name => '/' + name);

function ignored(root) {
  const probes = privatePaths.map(name => name.endsWith('/') ? name + 'file' : name);
  probes.push('.ai/local/sessions.json', '.ai/local/sessions.json.tmp', '.ai/local/recovery/file');
  const result = spawnSync('git', ['--no-optional-locks', 'check-ignore', '--no-index', ...probes],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (![0, 1].includes(result.status)) throw new Error('Cannot check Git ignore rules.');
  const matches = new Set(result.stdout.split(/\r?\n/));
  return probes.every(name => matches.has(name));
}

export function ignorePlan(root, git) {
  const file = join(root, '.gitignore');
  const exists = checkPath(file);
  const original = exists ? readFileSync(file, 'utf8') : '';
  if (original.includes('\0')) throw new Error('Expected a UTF-8 .gitignore file.');
  const lines = original.split(/\r?\n/);
  if (git ? ignored(root) : rules.every(rule => lines.includes(rule))) return null;
  const nl = original.includes('\r\n') ? '\r\n' : '\n';
  const block = ['# Sidekick local state', ...rules, ''].join(nl);
  if (original.endsWith(block)) throw new Error('Git still exposes local state. Check nested ignore rules.');
  const content = (original && !original.endsWith('\n') ? nl : '') + block;
  return { file, original, exists, content };
}

export function currentBoard(file) {
  if (!checkPath(file)) return;
  try {
    const board = JSON.parse(readFileSync(file, 'utf8'));
    validateBoard(board);
    return board;
  } catch {
    throw new Error('Invalid existing board. Preserve it and inspect it before initialization.');
  }
}

function samePolicy(a, b) {
  return a.rules.size === b.rules.size && [...a.rules].every(([name, value]) => b.rules.get(name) === value);
}

export function checkTrackedFiles(root, newPolicy) {
  const { summary, files } = gitState(root);
  for (const [name, info] of files) {
    if (!info.index) continue;
    if (privatePaths.some(p => p.endsWith('/') ? name.startsWith(p) : name === p.toLowerCase())) {
      throw new Error('Git already tracks private Sidekick state or HANDOFF.md. Review the index first.');
    }
    if (newPolicy && !protectedPath(name) && excluded(name, newPolicy)) {
      throw new Error(`The proposed policy hides a tracked path: ${name}. Review --include before proceeding.`);
    }
  }
  return summary;
}

export function initProject(directory, options = {}) {
  return initialize(directory, options, false);
}

export function setupProject(directory, options = {}) {
  return initialize(directory, options, true);
}

function initialize(directory, options, setup) {
  const root = projectRoot(directory);
  const ai = join(root, '.ai');
  const local = join(ai, 'local');
  const boardPath = join(ai, 'board.json');
  const policyPath = join(ai, 'file-policy.json');
  const director = options.director ?? 'D1';
  if (!director.trim() || director.trim() !== director || /[\x00-\x1f]/.test(director)) {
    throw new Error('Provide a non-empty Director alias without surrounding whitespace.');
  }
  if (stat(boardPath + '.tmp') || stat(boardPath + '.lock')) {
    throw new Error('Resolve the pending board save or lock before initialization.');
  }
  const current = currentBoard(boardPath);
  if (current && (current.mode !== 'active' || current.pendingRestore || current.fileHashes ||
      current.tasks.some(task => !['done', 'cancelled'].includes(task.status)))) {
    throw new Error('Cannot initialize during a handoff, pending recovery or unfinished work.');
  }
  if (current && options.director && current.director !== director) {
    throw new Error('Director differs from the existing board. Use the handoff workflow.');
  }
  if (stat(join(local, 'sessions.json.tmp'))) throw new Error('Preserve the unfinished session link save before setup.');
  if (!current && (stat(join(local, 'sessions.json')) || stat(join(local, 'recovery')))) {
    throw new Error('Local data exists without a board. Reconcile the original board before initialization.');
  }

  const exists = checkPath(policyPath);
  const configured = readPolicy(root);
  const preset = options.preset ?? (setup && !exists ? detectPresets(root) : undefined);
  const policy = presetPolicy(root, { ...options, preset });
  const requested = compilePolicy(policy);
  if (exists && (options.preset || options.exclude || options.include) && !samePolicy(configured, requested)) {
    throw new Error('Existing file policy differs. Review it manually while the board is idle.');
  }

  const summary = checkTrackedFiles(root, exists ? null : requested);
  const ignore = ignorePlan(root, summary);
  const instructions = setup && instructionPlan(root);
  const changes = [];
  if (ignore) changes.push(ignore.exists ? 'Append .gitignore' : 'Create .gitignore');
  if (!exists) changes.push('Create .ai/file-policy.json');
  if (!stat(local)) changes.push('Create .ai/local/');
  if (!current) changes.push('Create .ai/board.json');
  if (instructions) changes.push(instructions.exists ? 'Append AGENTS.md' : 'Create AGENTS.md');
  const result = { ...(setup && { presets: exists ? null : preset }), project: root, dryRun: !!options['dry-run'], changes,
    director: current?.director ?? director, policy: exists ? 'Keep existing policy' : policy };
  if (result.dryRun || !changes.length) return result;

  // Serialize setup with ordinary updates and publish the new board last.
  if (!checkPath(ai, true)) mkdirSync(ai);
  withBoardLock(boardPath, () => {
    const latest = currentBoard(boardPath);
    if (JSON.stringify(latest) !== JSON.stringify(current) || stat(boardPath + '.tmp') ||
        readPolicy(root).hash !== configured.hash) {
      throw new Error('Board or policy changed during initialization. Review and retry.');
    }
    if (ignore) {
      if (ignore.exists && (!checkPath(ignore.file) || readFileSync(ignore.file, 'utf8') !== ignore.original)) {
        throw new Error('.gitignore changed during initialization. Review and retry.');
      }
      writeFileSync(ignore.file, ignore.content, { flag: ignore.exists ? 'a' : 'wx' });
    }
    if (summary && !ignored(root)) throw new Error('Git still exposes local state. Check nested ignore rules.');
    if (!exists) writeFileSync(policyPath, JSON.stringify(policy, null, 2) + '\n', { flag: 'wx' });
    if (!checkPath(local, true)) mkdirSync(local, { mode: 0o700 });
    if (instructions) appendInstructions(root, instructions);
    if (!current) createBoard(boardPath, director);
  });
  return result;
}
