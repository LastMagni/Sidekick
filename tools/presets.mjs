import { readdirSync } from 'node:fs';
import { compilePolicy, pathKey } from './file-policy.mjs';

// Expand each preset once. Existing projects keep their policy across CLI updates.
export const presets = {
  generic: [],
  python: ['.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox',
    '.hypothesis', '.coverage', 'htmlcov'],
  node: ['.next', '.nuxt', '.output', '.turbo', '.parcel-cache', '.vite', '.svelte-kit',
    '.nyc_output', 'playwright-report', 'test-results'],
  rust: ['target'],
  unity: ['Library', 'Temp', 'obj', 'Logs', 'UserSettings', '.vs', 'Builds', 'MemoryCaptures', 'Recordings'],
  media: ['.film', '.voice-cache', '.render-cache', 'renders', 'outputs'],
};

// Only inspect root entries. A nested application may have its own board.
export function detectPresets(root) {
  const entries = readdirSync(root, { withFileTypes: true });
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  const directories = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
  const selected = [];
  if (['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'].some(f => files.has(f))) selected.push('python');
  if (files.has('package.json')) selected.push('node');
  if (files.has('Cargo.toml')) selected.push('rust');
  if (directories.has('Assets') && directories.has('ProjectSettings')) selected.push('unity');
  return selected.length ? selected : ['generic'];
}

export function presetPolicy(root, { preset = ['generic'], exclude = [], include = [] }) {
  const paths = new Map();
  for (const name of preset) {
    if (!Object.hasOwn(presets, name)) throw new Error('Unknown preset. Run sidekick presets for available names.');
    for (const dir of presets[name]) paths.set(pathKey(dir), dir);
  }

  // The file policy supports literal paths only. Capture existing generated names at the root.
  if (preset.includes('unity') || preset.includes('python')) {
    for (const item of readdirSync(root, { withFileTypes: true })) {
      if ((preset.includes('unity') && item.isFile() && /\.(?:csproj|slnx?)$/i.test(item.name)) ||
          (preset.includes('python') && item.isDirectory() && /\.egg-info$/i.test(item.name))) {
        paths.set(pathKey(item.name), item.name);
      }
    }
  }

  // Explicit options use the same validation as a saved policy. An include may override a preset.
  compilePolicy({ exclude, include });
  for (const name of exclude) paths.set(pathKey(name), name);
  for (const name of include) paths.delete(pathKey(name));
  return { exclude: [...paths.values()], include };
}
