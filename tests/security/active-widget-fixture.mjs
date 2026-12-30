import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const path = 'tests/api/turnstile-boundary.mjs';
const original = readFileSync(path, 'utf8');

test('the historical input is unchanged and the active widget fixture adds one browser property', async () => {
  const { activeFixture } = await import('../../scripts/verify-release-widget.mjs');
  assert.equal(original, execFileSync('git', ['show', 'e677864b0fbe10904778dcce5ed0bfd74f5b031a:' + path], {encoding:'utf8'}));
  const extra = '\n    innerHeight: 800,';
  const active = activeFixture();
  assert.equal(active.split(extra).length, 2);
  assert.equal(active.replace(extra, ''), original);
  assert(active.includes('const context = createContext({' + extra));
  const step = releasePlan().find(item => item.id === 'widget');
  assert(step.needs.includes('v1') && step.variant === 'keyed');
  assert(step.args.includes('scripts/verify-release-widget.mjs'));
  assert.throws(() => step.proof('# tests 19\n# pass 19\n# fail 0\n# cancelled 0\n# todo 0\n# skipped 0\n'));
});
