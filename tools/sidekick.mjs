#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { runBoard } from './board.mjs';
import { runQueue } from './queue.mjs';
import { initProject, projectRoot, setupProject } from './init.mjs';
import { presets } from './presets.mjs';
import { connectProject, parseLinks } from './connect.mjs';
import { diagnose } from './doctor.mjs';
import { installSkill } from './install-skill.mjs';

const help = `Sidekick — coordinate Codex sessions in a shared working tree

Usage
  sidekick [--project DIR] doctor [--director] [--scan] [--json] [--strict]
  sidekick [--project DIR] setup|init [--dry-run] [--director ALIAS]
           [--preset NAME] [--exclude PATH] [--include PATH]
  sidekick [--project DIR] connect DIRECTOR --stdin [--dry-run]
  sidekick [--project DIR] board [workers|resources|changes|git-status|history|...]
  sidekick [--project DIR] queue enqueue DIRECTOR <json|--stdin>
  sidekick [--project DIR] queue revise DIRECTOR ID VERSION WORKER <json|--stdin> [reason]
  sidekick [--project DIR] queue <command> [arguments...]
  sidekick install-skill [--update] [--dry-run]
  sidekick presets
  sidekick --version

DIR defaults to the current directory. No parent lookup is performed.
Run doctor first. Setup detects common presets and appends a scoped AGENTS.md
section. Init keeps instructions untouched. Repeat --preset, --exclude and
--include for project-relative paths. Preview with setup --dry-run.
Connect from the designated Director with private JSON on standard input.
Supply projectId and optional workers and directors maps. Links are additive.
Pipe UTF-8 task JSON with --stdin when the shell might alter quotes.
See sidekick board --help and sidekick queue --help for the complete workflow.`;

const queueHelp = `Usage: sidekick [--project DIR] queue COMMAND

Assignments
  enqueue DIRECTOR <json|--stdin>
  promote DIRECTOR
  sent|running DIRECTOR ID VERSION WORKER
  started DIRECTOR ID VERSION WORKER START_HASH
  review DIRECTOR ID VERSION WORKER VERIFIED_HASH
  complete DIRECTOR ID VERSION WORKER RESULT
  block|fail|cancel-task DIRECTOR ID VERSION WORKER REASON
  unblock DIRECTOR ID VERSION WORKER
  revise DIRECTOR ID VERSION WORKER <json|--stdin> [REASON]

Handoffs
  pause DIRECTOR [SUCCESSOR]
  cancel DIRECTOR SUCCESSOR
  takeover SUCCESSOR DIRECTOR
  resume DIRECTOR
When paused, the outgoing Director can use sidekick connect DIRECTOR --stdin
to link only the nominated successor. Takeover leaves the board paused.

Recovery
  lock-info
  recover DIRECTOR OWNER
  accept-change DIRECTOR PATH TOKEN REASON
  release-resources DIRECTOR ID VERSION WORKER --stopped REASON
  restore-plan DIRECTOR ID VERSION WORKER PATH
  restore DIRECTOR ID VERSION WORKER PATH TOKEN --approved REASON
  finish-restore DIRECTOR
Confirm process exit before releasing resources. Review each plan and
obtain explicit user approval before restoring a file.`;

const boardHelp = `Usage: sidekick [--project DIR] board [COMMAND]

Inspection
  workers | resources | changes | git-status
  history [ID [VERSION] | --directors]

Director
  dispatch|review DIRECTOR ID VERSION WORKER

Worker
  start ID VERSION WORKER
  snapshot ID VERSION WORKER
  verify ID VERSION WORKER SNAPSHOT_HASH

Wait for start confirmation before editing. Take the snapshot just before
the test, verify immediately afterward and report the actual test result.`;

const flag = { type: 'boolean' };
const list = { type: 'string', multiple: true };
const json = value => console.log(JSON.stringify(value, null, 2));

async function privateInput() {
  if (!process.stdin.isTTY) return readFileSync(0, 'utf8');
  // A host with only a terminal transport can send one line after echo is disabled.
  const input = createInterface({ input: process.stdin, terminal: true, historySize: 0 });
  try {
    process.stderr.write('Send one private JSON line (input hidden).\n');
    return await new Promise((resolve, reject) => {
      input.once('line', resolve);
      const cancel = () => reject(new Error('Private input cancelled.'));
      input.once('SIGINT', cancel);
      input.once('close', cancel);
    });
  } finally {
    input.close();
  }
}

async function main(args) {
  if (!args.length || ['-h', '--help', 'help'].includes(args[0])) return console.log(help);
  if (args.length === 1 && args[0] === '--version') {
    return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  }
  if (args.length === 1 && args[0] === 'presets') return json(presets);
  if (args[0] === 'install-skill') {
    if (args[1] === '--help') return console.log(help);
    const { values } = parseArgs({ args: args.slice(1), options: { 'dry-run': flag, update: flag } });
    return json(installSkill(!!values['dry-run'], !!values.update));
  }
  let root = process.cwd();
  if (args[0] === '--project') {
    args.shift();
    root = args.shift();
    if (!root || root.startsWith('--')) throw new Error('Expected a directory after --project.');
  }
  const command = args.shift();
  const asked = args.length === 1 && ['-h', '--help'].includes(args[0]);
  if (command === 'queue' && (asked || !args.length)) return console.log(queueHelp);
  if (command === 'board' && asked) return console.log(boardHelp);
  if (asked) return console.log(help);
  if (command === 'init' || command === 'setup') {
    const { values } = parseArgs({ args, options: {
      'dry-run': flag, director: { type: 'string' }, preset: list, exclude: list, include: list,
    } });
    return json((command === 'init' ? initProject : setupProject)(root, values));
  }
  if (command === 'doctor') {
    const { values } = parseArgs({ args, options: { director: flag, scan: flag, json: flag, strict: flag } });
    const report = await diagnose(root, values);
    if (values.json) json(report);
    else {
      console.log(report.project ?? 'No project selected');
      for (const check of report.checks) console.log(`[${check.status}] ${check.name} — ${check.detail}`);
      if (report.detectedPresets) console.log('Detected presets | ' + report.detectedPresets.join(', '));
      if (report.files !== undefined) console.log('Files checked | ' + report.files);
      console.log(`${report.status} | ${report.next}`);
    }
    if (report.status === 'blocked') process.exitCode = 1;
    else if (values.strict && report.status !== 'ready') process.exitCode = 2;
    return;
  }
  if (command === 'connect') {
    const director = args.shift();
    if (!director || director.startsWith('-') || !args.includes('--stdin') ||
        args.some(a => !['--dry-run', '--stdin'].includes(a)) || new Set(args).size !== args.length) {
      throw new Error('Use sidekick connect DIRECTOR --stdin [--dry-run] with a private JSON input stream.');
    }
    const input = parseLinks(await privateInput());
    return json(connectProject(root, director, input, args.includes('--dry-run')));
  }
  if (!['board', 'queue'].includes(command)) throw new Error('Unknown command. Run sidekick --help.');
  const path = join(projectRoot(root), '.ai', 'board.json');
  if (!existsSync(path)) throw new Error('No board in the selected project. Check the root or run sidekick setup.');
  if (command === 'board') return runBoard(path, args);
  return runQueue(path, args);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
