// The frozen widget suite supplies the DOM, but predates viewport resizing.
// Give the active build one real viewport dimension without altering the
// original suite. Historical builds execute the original file byte for byte.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = 'tests/api/turnstile-boundary.mjs';
export function activeFixture() {
  const text = readFileSync(source, 'utf8');
  const anchor = 'const context = createContext({';
  assert.equal(text.split(anchor).length, 2);
  return text.replace(anchor, anchor + '\n    innerHeight: 800,');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 2);
  assert(process.env.V1_DIST && process.env.HFLA_INTAKE_V2_ENABLED === 'true');
  mkdirSync('.astro', { recursive: true });
  const dir = mkdtempSync(resolve('.astro', 'widget-'));
  try {
    const fixture = join(dir, 'current.mjs');
    writeFileSync(fixture, activeFixture(), { flag: 'wx' });
    execFileSync(process.execPath, ['--experimental-strip-types', '--experimental-vm-modules',
      '--test', '--test-reporter=tap', fixture], { stdio: 'inherit', windowsHide: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
