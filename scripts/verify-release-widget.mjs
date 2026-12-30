// Supply only the viewport, status sibling and first form used during mount.
// Historical builds execute the original suite byte for byte.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = 'tests/api/turnstile-boundary.mjs';
export function activeFixture() {
  let text = readFileSync(source, 'utf8');
  function insertAfter(anchor, line) {
    assert.equal(text.split(anchor).length, 2, anchor);
    text = text.replace(anchor, anchor + '\n' + line);
  }
  insertAfter('const context = createContext({', '    innerHeight: 800,');
  insertAfter("if (selector === 'div[data-challenge]') return host;",
    "      if (selector === '[data-inner]') return this.inner ??= { ...element(), after(node) { this.nextSibling = node; } };");
  insertAfter('...element(), head: { append: node => scripts.push(node) },',
    '    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },');
  return text;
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
