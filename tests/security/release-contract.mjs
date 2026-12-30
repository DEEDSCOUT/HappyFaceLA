// Pin the independent cases and the original release oracles separately from
// their input data. A single passing file is not evidence that every case ran.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const plan = releasePlan();
const source = file => readFileSync(file, 'utf8');
const pin = (text, expected) => assert.equal(createHash('sha256').update(text).digest('base64'), expected);
const totals = n => '# tests ' + n + '\n# pass ' + n +
  '\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';

for (const [file, count, sha] of [
  ['tests/api/receipt-independent-boundary.mjs', 36, 'XEMNJ42xzY4rpL23x/OxAtshbcFMprkvbgy3TxKxl8Q='],
  ['tests/c9-transport/receipt-marker-isolation.mjs', 4, 'EnmR/TKrV2jruZEt9p+5v908xHfFreb8lU8eWsFUidQ='],
]) {
  test('locked independent controls run completely ' + file, () => {
    pin(source(file), sha);
    const steps = plan.filter(x => x.args.includes(file));
    assert.equal(steps.length, 1);
    const [step] = steps;
    assert.equal(step.tool, 'node');
    assert.deepEqual(step.args, ['--experimental-strip-types','--test','--test-reporter=tap',file]);
    assert.equal(step.proof(totals(count)), count);
    assert.throws(() => step.proof(totals(count - 1)));
    assert.throws(() => step.proof(totals(count + 1)));
    assert.throws(() => step.proof(totals(count).replace('skipped 0', 'skipped 1')));
  });
}

test('all supplemental defenses belong to the same required run', () => {
  for (const file of ['tests/security/release-contract.mjs','tests/security/release-identity.mjs',
    'tests/api/receipt-projection.mjs','tests/c9-transport/consistent-attribution.mjs',
    'tests/c9-transport/consistent-selectors.mjs']) {
    const steps = plan.filter(s => s.args.includes(file));
    assert.equal(steps.length, 1, file);
    assert(steps[0].args.includes('--test'));
    assert.throws(() => steps[0].proof(totals(0)));
  }
  const graphs = plan.filter(s => s.args.includes('tests/api/current-catalog.mjs'));
  assert(graphs.length >= 7);
  for (const step of graphs) assert(step.args.includes('tests/api/recovery-assets.mjs'),step.id);
});

// The two V1 positive controls must use a supported source and medium. Undo
// just the data substitution in memory to prove all prior test logic is intact.
test('original assertions, privacy conditions and diagnostic framing remain intact', () => {
  for (const [file, q, sha] of [
    ['tests/api/stage_a_preview.py', "'", 'gbth8qedX2a4Drsfyma14JE6WxssP6vNeFQhAix0Ry8='],
    ['tests/api/planner_parent.py', '"', 'EZaaos0vhOSQcxfbWlkdh1PTX2XDq3oZFcgmvs6mp9Q='],
  ]) {
    const pair = (src, med) => 'utm_source=' + q + src + q + ', utm_medium=' + q + med + q;
    const input = source(file);
    const before = input.replace(pair('Google','cpc'), pair('testsearch','testclick'));
    assert.notEqual(input, before);
    pin(before, sha);
  }
  pin(source('tests/api/v2-conversion.py'), 'NNGKJ03rbxiA7XBocP+4Smd/wBkarn9aZjR8XF3E6ZE=');
  pin(source('tests/security/verify-release-planner.py'), 'mxIo5m8n+UHirNbUb7VbF5FH6n8/E/a+ixSQ7ins5eM=');
  const v2 = plan.filter(s => s.id === 'current-browser');
  assert.equal(v2.length, 1);
  assert.deepEqual(v2[0].args, ['-B','tests/security/verify-release-paid.py','tests/api/v2-conversion.py']);
});

test('both compiled variants must exercise the conflicting marketing inputs in both engines', () => {
  for (const variant of ['legacy-consent','current']) {
    const steps = plan.filter(s => s.variant === variant && s.args.includes('tests/api/campaign-contract.py'));
    assert.equal(steps.length, 1);
    const [step] = steps;
    assert.equal(step.tool, 'python');
    assert.deepEqual(step.args, ['-B','tests/api/campaign-contract.py',variant]);
    assert.throws(() => step.proof(''));
    assert.throws(() => step.proof('PASS chromium 21/21\n'));
    assert.equal(step.proof('PASS chromium 21/21\nPASS webkit 21/21\n'), 42);
  }
});
