// Exercise the original catalog and header checks on the actual release.
// The immutable corruption test needs a removable fixture for each file
// outside its own graph, including the peer's freshly compiled styles.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pins } from './retained-bridge.mjs';
import { reviewedInventory } from './recovery-assets.mjs';

const suites = ['tests/api/current-catalog.mjs', 'tests/security/verify-release-headers.mjs',
  'tests/api/recovery-assets.mjs'];
assert.deepEqual(process.argv.slice(2), suites, 'Unexpected package checks');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function run(cwd, files) {
  const args = ['--experimental-strip-types', '--test', '--test-reporter=tap', ...files];
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.signal || result.status !== 0) process.exitCode = result.status || 1;
}

function stage(root) {
  const input = 'scripts/current-assets.json';
  const active = JSON.parse(readFileSync(input));
  const previous = process.env.HFLA_QUOTE_UI === 'previous' ? active.previous : [];
  const selected = new Set([...Object.keys(pins.union), ...active.v1, ...active.v2, ...previous]);
  const expected = reviewedInventory();
  const archive = 'scripts/recovery-assets';
  const staged = join(root, archive);
  const src = join('dist', '_astro');
  assert(lstatSync(src).isDirectory() && lstatSync(archive).isDirectory());
  assert.deepEqual(readdirSync(src).map(file => '/_astro/' + file).sort(), [...expected.keys()].sort());
  mkdirSync(staged, { recursive: true });
  mkdirSync(join(root, 'dist', '_astro'), { recursive: true });
  mkdirSync(join(root, '.astro'));
  copyFileSync(input, join(root, input));
  const stored = new Set(readdirSync(archive));
  for (const name of stored) assert(expected.has('/_astro/' + name), 'Unexpected archived file ' + name);
  for (const [path, hash] of expected) {
    const name = basename(path);
    const original = join(src, name);
    const copy = join(root, 'dist', '_astro', name);
    assert(lstatSync(original).isFile() && sha(readFileSync(original)) === hash, 'Release digest ' + path);
    copyFileSync(original, copy);
    assert.equal(sha(readFileSync(copy)), hash, 'Test copy drift ' + path);
    if (stored.has(name) || !selected.has(path)) {
      const file = stored.has(name) ? join(archive, name) : original;
      const target = join(staged, name);
      assert(lstatSync(file).isFile());
      copyFileSync(file, target);
      assert.equal(sha(readFileSync(target)), hash, 'Fixture digest ' + path);
    }
  }
}

run(process.cwd(), suites.slice(0, 2));
console.log('# HFLA recovery fixtures');
assert(lstatSync('.astro').isDirectory());
const root = mkdtempSync(resolve('.astro', 'package-check-'));
try {
  stage(root);
  // Keep the tracked test, its module imports and the real private catalog.
  // Only its relative data paths resolve inside the verified scratch package.
  run(root, [resolve(suites[2])]);
} finally {
  rmSync(root, { recursive: true, force: true });
}
