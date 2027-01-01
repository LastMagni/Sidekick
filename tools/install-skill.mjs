import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function installSkill(dryRun) {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  if (!isAbsolute(home)) throw new Error('Set CODEX_HOME to an absolute directory.');
  const source = readFileSync(new URL('../skills/sidekick/SKILL.md', import.meta.url));
  const skills = join(home, 'skills');
  const folder = join(skills, 'sidekick');
  const destination = join(folder, 'SKILL.md');
  const stat = file => lstatSync(file, { throwIfNoEntry: false });
  if (stat(skills) && !stat(skills).isDirectory()) throw new Error('Expected a regular skills directory.');
  if (stat(folder)) {
    if (stat(folder).isDirectory() && stat(destination)?.isFile() && readFileSync(destination).equals(source)) {
      return { dryRun, changed: false };
    }
    throw new Error('The sidekick skill directory already exists. Preserve it and review the local version.');
  }
  if (!dryRun) {
    mkdirSync(skills, { recursive: true });
    mkdirSync(folder);
    writeFileSync(destination, source, { flag: 'wx' });
  }
  return { dryRun, changed: true };
}
