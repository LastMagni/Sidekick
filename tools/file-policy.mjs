import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Use the same Windows path comparisons for assignment conflicts and file policy.
export const pathKey = path => path.normalize('NFC').replaceAll('\\', '/').toLowerCase();

const fixed = new Set(['.ai', '.git', '.codex', '.agents', 'node_modules', '.cache', '__pycache__']);
const generated = ['build', 'dist', 'coverage'];

export function protectedPath(key) {
  return key === 'handoff.md' || key.split('/').some(part =>
    fixed.has(part) || /^\.env(?:\.|$)/.test(part) || part.endsWith('.log'));
}

// Apply the same portable file names to scheduling, policy and recovery.
export function validPart(part) {
  return !!part && !/[. ]$|[<>:"|?*\x00-\x1f]/u.test(part) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part);
}

function ruleKey(path) {
  if (typeof path !== 'string') throw new Error('File policy paths must be strings.');
  const key = pathKey(path);
  if (!key.split('/').every(validPart) || protectedPath(key)) {
    throw new Error('Use project-relative paths outside protected locations in the file policy.');
  }
  return key;
}

export function compilePolicy(config, hash = null) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).some(key => !['include', 'exclude'].includes(key))) {
    throw new Error('File policy accepts only include and exclude.');
  }
  const rules = new Map(generated.map(key => [key, false]));
  const explicit = new Set();
  const included = [];
  for (const field of ['exclude', 'include']) {
    if (!Object.hasOwn(config, field)) continue;
    if (!Array.isArray(config[field])) throw new Error('File policy requires an array of paths.');
    for (const path of config[field]) {
      const key = ruleKey(path);
      if (explicit.has(key)) throw new Error('Duplicate or conflicting file policy path.');
      explicit.add(key);
      rules.set(key, field === 'include');
      if (field === 'include') included.push(key);
    }
  }
  return { hash, rules, included };
}

export const defaultPolicy = compilePolicy({});

export function readPolicy(root) {
  const path = join(root, '.ai', 'file-policy.json');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return defaultPolicy;
  if (!stat.isFile()) throw new Error('File policy must be a regular file.');
  const bytes = readFileSync(path);
  let config;
  try {
    config = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Invalid JSON in .ai/file-policy.json.');
  }
  return compilePolicy(config, createHash('sha256').update(bytes).digest('hex'));
}

// Prefer the most specific rule. Protected paths always stay excluded.
export function excluded(name, policy = defaultPolicy) {
  let key = pathKey(name);
  if (protectedPath(key)) return true;
  while (key) {
    if (policy.rules.has(key)) return !policy.rules.get(key);
    const end = key.lastIndexOf('/');
    if (end < 0) break;
    key = key.slice(0, end);
  }
  return false;
}

export function hasIncludedChild(name, policy) {
  const prefix = pathKey(name) + '/';
  return policy.included.some(key => key.startsWith(prefix));
}
