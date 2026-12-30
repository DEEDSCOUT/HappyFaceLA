// A missing or truncated case must invalidate the complete release command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const plan = releasePlan();
const pin = (file, digest) =>
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('base64'), digest, file);
const totals = n => '# tests ' + n + '\n# pass ' + n +
  '\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';

for (const [file, count, digest] of [
  ['tests/c9-transport/consistent-spellings.mjs', 24, '9EfdmfzDN9n//5RBBhgCLLW5zz4Tr9R53Y+LDNFx/1I='],
  ['tests/api/receipt-projection-ownership.mjs', 44, 'Kyl9XmQG+MNx/YDzKSLbAGAv9Uh2PuKgotJ4bbyuXbs='],
  ['tests/api/receipt-projection-prefix.mjs', 10, 'X1KILgCOGuIcGbyRUm/8ZWJIaPCk00LY9TZvBXeChpY='],
]) {
  test('every new case is mandatory ' + file, () => {
    pin(file, digest);
    const steps = plan.filter(s => s.args.includes(file));
    assert.equal(steps.length, 1, file);
    const [step] = steps;
    assert.equal(step.tool, 'node');
    assert.deepEqual(step.args, ['--experimental-strip-types','--test','--test-reporter=tap',file]);
    assert.equal(step.proof(totals(count)), count);
    for (const n of [0, count - 1, count + 1]) assert.throws(() => step.proof(totals(n)));
    assert.throws(() => step.proof(totals(count).replace('skipped 0','skipped 1')));
  });
}

test('both engines must execute the pinned recovery driver and assert the full matrix', () => {
  pin('tests/api/safe-retry.py', '2GYZsnwixI8gA+vKMJGzVVVVhYez1bL24WqXiJujiw8=');
  pin('tests/api/safe-retry-d1.mjs', 'poYw6J+leF/7O55o9BrbCTHvZdatSygGdSY3zl+uLIU=');
  pin('tests/api/safe-retry-local.py', '7lvl2ESAYFVmObscdAtfMmhmttv339nHuIRs3vBf5jo=');
  pin('tests/api/recovery-assets.mjs', 'SKUDPK+yVJ0+Y9bT6al3xVLZaeKYxZJAQXYCkDMcPcg=');
  const steps = plan.filter(s => s.args.includes('tests/api/safe-retry-local.py'));
  assert.equal(steps.length, 2);
  for (const engine of ['chromium','webkit']) {
    const step = steps.find(s => s.args.at(-1) === engine);
    assert.equal(step.tool, 'python');
    assert.deepEqual(step.args, ['-B','tests/api/safe-retry-local.py','--engine',engine]);
    const line = 'PASS ' + engine + ' 18 mixed-version cases, 0 outbound requests';
    assert.equal(step.proof(line), 18);
    assert.throws(() => step.proof(line.replace('18','17')));
    assert.throws(() => step.proof(line.replace('0 outbound','1 outbound')));
  }
});

test('the release command runs this contract once', () => {
  const entries = plan.filter(s => s.args.includes('tests/security/release-continuity.mjs'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].proof(totals(5)), 5);
  assert.throws(() => entries[0].proof(totals(4)));
});
