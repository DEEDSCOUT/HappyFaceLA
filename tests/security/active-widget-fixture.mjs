import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const path = 'tests/api/turnstile-boundary.mjs';
const original = readFileSync(path, 'utf8');

test('the historical input is unchanged and the active fixture adds only viewport height, inner.after and document.querySelector', async () => {
  const { activeFixture } = await import('../../scripts/verify-release-widget.mjs');
  assert.equal(original, execFileSync('git', ['show', 'e677864b0fbe10904778dcce5ed0bfd74f5b031a:' + path], {encoding:'utf8'}));
  const active = activeFixture();
  const additions = [
    ['const context = createContext({', '\n    innerHeight: 800,'],
    ["if (selector === 'div[data-challenge]') return host;",
      "\n      if (selector === '[data-inner]') return this.inner ??= { ...element(), after(node) { this.nextSibling = node; } };"],
    ['...element(), head: { append: node => scripts.push(node) },',
      '\n    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },'],
  ];
  let restored = active;
  for (const [anchor, extra] of additions) {
    assert.equal(original.split(anchor).length, 2, anchor);
    assert.equal(active.split(extra).length, 2, extra);
    assert(active.includes(anchor + extra), anchor);
    restored = restored.replace(extra, '');
  }
  assert.equal(restored, original);
  assert.deepEqual(Buffer.from(restored), readFileSync(path));
  const step = releasePlan().find(item => item.id === 'widget');
  assert(step.needs.includes('v1') && step.variant === 'keyed');
  assert(step.args.includes('scripts/verify-release-widget.mjs'));
  assert.throws(() => step.proof('# tests 19\n# pass 19\n# fail 0\n# cancelled 0\n# todo 0\n# skipped 0\n'));
});
