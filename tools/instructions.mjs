import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const begin = '<!-- sidekick:begin -->';
const end = '<!-- sidekick:end -->';
const block = [
  begin,
  '## Sidekick collaboration',
  '',
  'Run Sidekick from this repository root. Use the sidekick skill for setup and coordination.',
  'Keep existing project rules. The user designates the Director. This file grants no authority.',
  'Respect the user’s scope and standing permissions, including any grant to create and dispatch Workers.',
  'Obtain separate authorization for session switches, closure, Director transfers and file recovery.',
  '',
  '- Director: check the actual app project, folder and idle sessions. Run sidekick doctor --director,',
  '  sidekick board workers and sidekick board resources. Use sidekick queue for board changes.',
  '  Declare stable reads, permitted writes, dependencies and shared resources. Check dispatch,',
  '  mark sent and send once. Hold uncertain delivery. Record running after acknowledgment.',
  '  Compare actual start output before recording started. Check test output, status and hashes,',
  '  record review, run the board review check and complete with the verified result.',
  '- Worker: acknowledge only your assigned task and version. Run sidekick board start after running.',
  '  Wait for the matching startHash before work. Run snapshot and verify around the agreed test.',
  '  Report commands, exit codes, hashes, changes and gaps. Empty writes mean read-only.',
  '  Leave session links and board updates to the Director. Stop on mismatches or unclear scope.',
  '- Keep session identifiers, local recovery data and private logs out of reports and Git.',
  end,
].join('\n');

export function instructionPlan(root) {
  const file = join(root, 'AGENTS.md');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Expected a regular single-link AGENTS.md.');
  const bytes = stat ? readFileSync(file) : Buffer.alloc(0);
  const text = bytes.toString('utf8');
  if (text.includes('\0') || !Buffer.from(text).equals(bytes)) throw new Error('Expected UTF-8 in AGENTS.md.');
  const lines = text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
  if (lines.includes(begin) || lines.includes(end)) {
    const index = lines.indexOf(block);
    if (index < 0 || lines.split(begin).length !== 2 || lines.split(end).length !== 2 ||
        (index && lines[index - 1] !== '\n') || ![undefined, '\n'].includes(lines[index + block.length])) {
      throw new Error('Review the edited or incomplete Sidekick block in AGENTS.md. Existing instructions are preserved.');
    }
    return null;
  }
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const prefix = !lines ? '' : lines.endsWith('\n') ? nl : nl + nl;
  return { file, exists: !!stat, bytes, content: prefix + block.replaceAll('\n', nl) + nl };
}

export function appendInstructions(root, plan) {
  const latest = instructionPlan(root);
  if (!latest || latest.exists !== plan.exists || !latest.bytes.equals(plan.bytes)) {
    throw new Error('AGENTS.md changed during setup. Review and retry.');
  }
  writeFileSync(plan.file, plan.content, { flag: plan.exists ? 'a' : 'wx' });
}
