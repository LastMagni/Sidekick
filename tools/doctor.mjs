import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkLinkedWorker, checkSession } from './session.mjs';
import { parseLinks } from './connect.mjs';
import { checkedGitState, verifyCheckpoint } from './checkpoint.mjs';
import { checkPath, currentBoard, excludedTracked, ignorePlan, projectRoot } from './init.mjs';
import { instructionPlan } from './instructions.mjs';
import { checkFiles, scanWorkspaceParallel, workspacePolicy } from './files.mjs';
import { detectPresets } from './presets.mjs';

const present = path => !!lstatSync(path, { throwIfNoEntry: false });

// Ordinary diagnostics never open the private session file. The Director opts in explicitly.
export async function diagnose(directory, { director = false, scan = false } = {}) {
  const checks = [];
  const report = { checks };
  const check = (name, status, detail) => checks.push({ name, status, detail });
  const [major, minor] = process.versions.node.split('.').map(Number);
  check('node', major > 22 || (major === 22 && minor >= 19) ? 'ok' : 'error', process.versions.node);

  let root, path, board, policy;
  let step = 'project';
  try {
    root = projectRoot(directory);
    path = join(root, '.ai', 'board.json');
    const local = join(root, '.ai', 'local');
    const links = join(local, 'sessions.json');
    report.project = root;
    report.detectedPresets = detectPresets(root);
    step = 'board';
    board = currentBoard(path);
    check('board', !board ? 'missing' : board.mode === 'active' ? 'ok' : 'error',
      board ? board.mode : 'Run sidekick setup --dry-run.');
    if (board) report.tasks = board.tasks.length;
    if (present(path + '.lock')) check('lock', 'error', 'Inspect sidekick queue lock-info.');
    if (present(path + '.tmp') || present(links + '.tmp') || board?.pendingRestore) {
      check('recovery', 'error', 'Preserve the pending save or restore and reconcile it first.');
    }
    if (!board && (present(links) || present(join(local, 'recovery')))) {
      check('recovery', 'error', 'Reconcile the original board with existing local state.');
    }
    step = 'policy';
    checkPath(join(root, '.ai', 'file-policy.json'));
    policy = workspacePolicy(path, board);
    check('policy', policy.hash ? 'ok' : 'missing', policy.hash ? 'Loaded' : 'Missing file policy.');
    step = 'git';
    checkPath(join(root, '.gitignore'));
    const state = checkedGitState(root);
    const git = state.summary;
    report.git = git ? { staged: git.staged, unstaged: git.unstaged, untracked: git.untracked, conflicts: git.conflicts } : null;
    check('git', git?.conflicts ? 'error' : 'ok', git ? 'Working tree' : 'No Git checkpoints.');
    if (git && policy.hash) {
      report.excludedTracked = Array.from(excludedTracked(state.files, policy)).length;
      if (report.excludedTracked) {
        check('coverage', 'warning', report.excludedTracked + ' tracked paths excluded. Review .ai/file-policy.json.');
      }
    }
    const privacy = !ignorePlan(root, git);
    check('privacy', privacy ? 'ok' : board || present(links) ? 'error' : 'missing',
      privacy ? 'Private paths excluded.' : 'Check ignore rules before storing links.');
    step = 'instructions';
    const plan = instructionPlan(root);
    check('instructions', plan ? 'missing' : 'ok', plan ? 'Review sidekick setup --dry-run.' : 'AGENTS.md');
    step = 'sessions';
    if (!checkPath(local, true)) check('local', 'missing', 'Missing local directory.');
    if (!checkPath(links)) {
      check('sessions', board?.tasks.length || board?.history?.length ? 'error' : 'missing', 'No local links.');
    } else if (!director || !board) {
      check('sessions', 'unchecked', 'The designated Director can run sidekick doctor --director.');
    } else {
      const saved = parseLinks(readFileSync(links, 'utf8'));
      checkSession(saved, board.director, process.env.CODEX_THREAD_ID);
      for (const task of board.tasks) {
        if (task.status === 'queued' && !Object.hasOwn(saved.workers, task.worker)) {
          throw new Error('Missing Worker link.');
        }
        if (!['queued', 'done', 'cancelled'].includes(task.status) && task.blockedFrom !== 'done') {
          checkLinkedWorker(task, saved);
        }
      }
      report.workers = Object.keys(saved.workers).length;
      check('sessions', report.workers ? 'ok' : 'missing', report.workers ? 'Director verified.' : 'Director only.');
    }
    if (scan && board && policy.hash) {
      step = 'scan';
      const current = await scanWorkspaceParallel(path, board);
      checkFiles(path, board, { current });
      report.files = Object.keys(current).length;
      check('scan', 'ok', 'File scope checked.');
      if (director) {
        step = 'checkpoint';
        for (const task of board.tasks) {
          if (task.workerBinding) verifyCheckpoint(path, board, task, state, !task.startHash);
        }
        check(step, 'ok', 'Assignment checkpoints checked.');
      }
    }
  } catch (error) {
    check(step, 'error', step === 'sessions' ? 'Check private links and the current Director session.' :
      error.code ? 'Check filesystem access and regular files.' : error.message);
  }

  const has = status => checks.some(c => c.status === status);
  report.status = has('error') ? 'blocked' :
    checks.some(c => c.status === 'missing' && c.name !== 'sessions') ? 'needs-setup' :
    has('missing') ? 'needs-connect' : has('unchecked') ? 'linked' : 'ready';
  report.next = {
    blocked: 'Resolve failed checks before changing the workspace.',
    'needs-setup': 'sidekick setup --dry-run',
    'needs-connect': 'Verify the project and sessions in the app, then run sidekick connect from the Director.',
    linked: 'The Director can run sidekick doctor --director.',
    ready: 'Check live Worker availability and sidekick board workers before dispatch.',
  }[report.status];
  return report;
}
