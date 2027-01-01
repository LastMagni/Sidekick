import { hash } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Only released, unmodified skill text is eligible for an in-place refresh.
// A Git checkout may use either LF or CRLF line endings.
const releases = new Map([
  ['7921d0f8a5b2b8164b5a2f1b0ae2470e2a0f4a393978e2c26676c1fb613084c1', '0.2.0'],
]);
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const content = bytes => bytes.toString('utf8').replaceAll('\r\n', '\n');
const preserve = 'Preserve the existing sidekick skill and review the local version.';

function installed(folder, file) {
  if (!stat(folder)?.isDirectory()) throw new Error(preserve);
  const entry = stat(file);
  if (!entry?.isFile() || entry.nlink !== 1) throw new Error(preserve);
  return readFileSync(file);
}

function refresh(folder, file, previous, source) {
  const temp = file + '.tmp';
  writeFileSync(temp, source, { flag: 'wx', flush: true });
  try {
    if (!installed(folder, file).equals(previous)) throw new Error(preserve);
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

export function installSkill(dryRun, update = false) {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  if (!isAbsolute(home)) throw new Error('Set CODEX_HOME to an absolute directory.');
  const source = readFileSync(new URL('../skills/sidekick/SKILL.md', import.meta.url));
  const skills = join(home, 'skills');
  const folder = join(skills, 'sidekick');
  const destination = join(folder, 'SKILL.md');
  if (stat(skills) && !stat(skills).isDirectory()) throw new Error('Expected a regular skills directory.');
  if (stat(folder)) {
    const previous = installed(folder, destination);
    if (content(previous) === content(source)) return { dryRun, changed: false };
    const from = releases.get(hash('sha256', content(previous)));
    if (!from) throw new Error(preserve);
    if (!update) throw new Error('A previous release is installed. Preview with install-skill --update --dry-run.');
    if (stat(destination + '.tmp')) throw new Error('Check the unfinished skill update before continuing.');
    if (!dryRun) refresh(folder, destination, previous, source);
    return { dryRun, changed: true, from };
  }
  if (!dryRun) {
    mkdirSync(skills, { recursive: true });
    mkdirSync(folder);
    writeFileSync(destination, source, { flag: 'wx' });
  }
  return { dryRun, changed: true };
}
