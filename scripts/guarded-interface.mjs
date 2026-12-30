// Build the peer's browser graph from this checkout and the reviewed, reversible
// presentation diff. Never take runtime code or configuration from another host.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const patch = join(import.meta.dirname, 'guarded-interface.patch');
const changes = [
  'src/components/intake/IntakeV2.astro', 'src/components/intake/intake-v2.css',
  'src/layouts/BaseLayout.astro', 'src/styles/global.css',
];
const git = (args, options = {}) => execFileSync('git',
  ['--no-lazy-fetch', '--no-replace-objects', '-c', 'core.autocrlf=false', ...args],
  { windowsHide: true, ...options });
const same = (project, file) => readFileSync(join(project, file)).equals(readFileSync(file));

export function projectPeer(scratch) {
  assert(lstatSync(patch).isFile());
  const diff = readFileSync(patch);
  assert.equal(createHash('sha256').update(diff).digest('base64'), 'dT/mvx4wosix8tmggU2MMkAkpBNV0fCbwyoUm2OPp1k=',
    'Unreviewed presentation patch');
  assert.deepEqual([...diff.toString().matchAll(/^diff --git a\/(\S+) b\/\1$/gm)].map(m => m[1]), changes);
  const cwd = join(scratch, 'peer');
  mkdirSync(cwd);
  // Copy tracked sources only. No dependency on another Git object, external
  // clone or dist cache. The compiler and installed dependencies stay shared.
  const tracked = git(['ls-files', '-z']).toString().split('\0').filter(Boolean);
  for (const name of tracked) {
    if (/^\.env(?:\.|$)|^\.dev\.vars(?:\.|$)/.test(name)) continue;
    assert(lstatSync(name).isFile(), 'Unsupported tracked source ' + name);
    const target = join(cwd, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(name, target);
  }
  const active = readFileSync(changes[2], 'utf8').includes('data-intake-page=');
  const args = ['apply', '--whitespace=error-all', ...(active ? [] : ['--reverse'])];
  // Avoid Git discovering the outer worktree while applying the fixed patch.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  env.GIT_CEILING_DIRECTORIES = resolve(scratch);
  env.GIT_ALLOW_PROTOCOL = 'file';
  env.GIT_TERMINAL_PROMPT = '0';
  git([...args, '--check', '-'], { cwd, env, input: diff });
  git([...args, '-'], { cwd, env, input: diff });
  for (const file of changes) assert(!same(cwd, file), 'Presentation projection missing ' + file);
  assert.notEqual(readFileSync(join(cwd, changes[2]), 'utf8').includes('data-intake-page='), active);
  for (const file of ['package-lock.json', 'src/components/intake/mount.ts',
    'src/components/intake/recovery.ts', 'scripts/compile-csp.mjs', 'public/_headers']) {
    assert(same(cwd, file), 'Unexpected change in peer ' + file);
  }
  return cwd;
}
