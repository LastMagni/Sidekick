#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runBoard } from './board.mjs';
import { runQueue } from './queue.mjs';
import { initProject, projectRoot } from './init.mjs';
import { presets } from './presets.mjs';

const help = `Sidekick — coordinate Codex sessions in a shared working tree

Usage
  sidekick [--project DIR] init [--dry-run] [--director ALIAS]
           [--preset NAME] [--exclude PATH] [--include PATH]
  sidekick [--project DIR] board [workers|resources|changes|git-status|history|...]
  sidekick [--project DIR] queue <command> [arguments...]
  sidekick presets
  sidekick --version

DIR defaults to the current directory. No parent lookup is performed.
Repeat --preset, --exclude and --include to combine settings.
Use project-relative literal paths. Run init --dry-run to inspect the plan.`;

async function main(args) {
  if (!args.length || ['-h', '--help', 'help'].includes(args[0])) return console.log(help);
  if (args.length === 1 && args[0] === '--version') {
    return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  }
  if (args.length === 1 && args[0] === 'presets') {
    return console.log(JSON.stringify(presets, null, 2));
  }
  let root = process.cwd();
  if (args[0] === '--project') {
    args.shift();
    root = args.shift();
    if (!root || root.startsWith('--')) throw new Error('Expected a directory after --project.');
  }
  const command = args.shift();
  if (command === 'init') {
    if (args.length === 1 && ['-h', '--help'].includes(args[0])) return console.log(help);
    const list = { type: 'string', multiple: true };
    const { values } = parseArgs({ args, options: {
      'dry-run': { type: 'boolean' }, director: { type: 'string' },
      preset: list, exclude: list, include: list,
    } });
    console.log(JSON.stringify(initProject(root, values), null, 2));
    return;
  }
  if (!['board', 'queue'].includes(command)) throw new Error('Unknown command. Run sidekick --help.');
  const path = join(projectRoot(root), '.ai', 'board.json');
  if (!existsSync(path)) throw new Error('No board in the selected project. Check the root or run sidekick init.');
  if (command === 'board') return runBoard(path, args);
  return runQueue(path, args);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
