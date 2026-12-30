import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

// Inventory measured individually on the reviewed, unmodified qualification source.
const suite = [
  ['tests/api/receipt-intake-regression.mjs', 6, '2FtdC/bhpio6Lso12CaAnRF9SmjrG+0OVqCju/ev0y4='],
  ['tests/api/receipt-conflicts.mjs', 60, 'gPwvbZsU87H5gWOLKXrsA0WF3+FjJ7D5nhJAVnJ81pk='],
  ['tests/api/receipt-compound-echo.mjs', 20, 'PHvp/Tro+a89uhJy5jePrJiO8F75u2ToyF1f+gaVPyg='],
  ['tests/api/receipt-final-admission.mjs', 74, '3HPcM8iYBnyY1VtPJT/H75uYLRjh0falrlABfiVrl6Y='],
  ['tests/api/structured-attribution.mjs', 39, 'AYyTW5ifFQyJsjW8pjJiObyIY4iPpMPstRsWs6qgROw='],
  ['tests/api/browser-ambiguity.mjs', 30, 'OMJZ7nXXyyXso+RQeSG7Ut45PB0zfVX/32VNeZWlmG4='],
  ['tests/api/preview-click-alias.mjs', 16, 'r+fJVebyMOaDJYiaO6DCN85n+eNmIy8RLdcn9Oj8n88='],
  ['tests/api/preview-binding-regression.mjs', 4, 'b99BJSKxvmaRABA1OaVWGR2dJ8cLjG/O6m/kWEvgYUo='],
  ['tests/api/selector-roles.mjs', 49, 'yNQxmWoEP57XAH8gPHwmriiyWrP5qmncwXeGbYTE4gE='],
  ['tests/api/address-echo.mjs', 44, 'GPdjUiyTzps6xVXizICNCPS15KqWfBs213L3lwPCISU='],
  ['tests/api/stored-address.mjs', 47, 'slaydNXBSxDP8jJVhtIPCQ44LKyLKcAqndeA2ivYmrQ='],
  ['tests/c9-transport/consent-period.mjs', 11, 'GPAhJSkKWsCMpbYyp/MWW82Jz7p5ZDDdxspbjszGbac='],
  ['tests/c9-transport/consent-restoration.mjs', 5, '5S2LbLNuhZi23O5YoGeIBcCRPNq1bJMwWdFkrnXGF/w='],
  ['tests/c9-transport/consent-duplicates.mjs', 12, 'jNTu0AdTeZ9EKmXQXs7MWzO/yGxqfKfocewn7HA3B2I='],
  ['tests/api/history-privacy.mjs', 31, 'XT2krfADc26MaW6ebUvtv3+KGc2Twck2AwdRyKjqBp4='],
];
const recovery = [
  ['tests/api/intake-recovery.py', 'vRWWfkSyBMzTLxfX2de5P/zzVNwDU2mtsIVpSjor4gY='],
  ['tests/api/recovery-handler.mjs', 'FUzz0KfJUGfyMy7ohtmCnpOI9PfxSC9f7MkeqljaC54='],
  ['tests/api/recovery-webkit.py', '4KNPOf2lLt2I4cphgJzFWQhNPST+nXTbAbZ6eAV0CHI='],
];
const plan = releasePlan();
const step = name => plan.find(row => row.id === name);
const tap = count => ['# tests ' + count, '# pass ' + count, '# fail 0', '# skipped 0',
  '# cancelled 0', '# todo 0'].join('\n');

test('each handler and recovery test matches the reviewed bytes', () => {
  for (const [file, hash] of [...suite.map(([path, , digest]) => [path, digest]), ...recovery]) {
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('base64'), hash, file);
  }
});

test('the grouped run proves the exact handler inventory and rejects partial or extra runs', () => {
  const grouped = step('integrated-handlers');
  assert.deepEqual(grouped.args.filter(arg => arg.endsWith('.mjs')), suite.map(([path]) => path));
  for (const count of [0, 1, 15, 447, 449]) assert.throws(() => grouped.proof(tap(count)));
  assert.equal(grouped.proof(tap(448)), 448);
});

test('each suite is individually enforced even if a different suite could mask a missing case', () => {
  for (const [file, count] of suite) {
    const alone = plan.filter(s => s.args.includes(file) && s.id !== 'integrated-handlers');
    assert.equal(alone.length, 1, file);
    const [run] = alone;
    assert.deepEqual(run.args, ['--experimental-strip-types', '--test', '--test-reporter=tap', file]);
    assert.equal(run.tool, 'node');
    assert.equal(run.proof(tap(count)), count);
    assert.throws(() => run.proof(tap(count - 1)));
    assert.throws(() => run.proof(tap(count + 1)));
    assert.throws(() => run.proof(tap(count).replace('# skipped 0', '# skipped 1')));
  }
});

for (const id of ['recovery', 'recovery-webkit']) test(id + ' proves every named case exactly once', () => {
  const { proof, args, tool } = step(id);
  assert.equal(tool, 'python');
  assert.deepEqual(args, id === 'recovery' ? ['-B', 'tests/api/intake-recovery.py']
    : process.platform === 'win32' ? ['-B', 'tests/api/recovery-webkit.py']
      : ['-B', 'tests/api/intake-recovery.py', '--engine', 'webkit']);
  assert.equal(typeof proof, 'function');
  const lines = ['retry', 'reload', 'tabs', 'race', 'different', 'legacy', 'expired',
    'blocked-session', 'no-storage', 'stale-choice'].map(name => 'PASS 0 ' + name);
  const valid = lines.join('\n');
  for (const bad of ['', lines.slice(1).join('\n'), valid + '\n' + lines[0],
    valid.replace('PASS 0 retry', 'PASS 1 retry'), valid.replace('reload', 'tabs'),
    valid + '\nFAIL 0 retry', valid + '\nPASS 0 unknown', valid.replace('tabs', 'tabs-old')]) {
    assert.throws(() => proof(bad));
  }
  assert.equal(proof(valid), 10);
  assert.equal(proof('WebKit guard\r\n' + lines.join('\r\n') + '\r\n'), 10);
});

test('the release inventory is a mandatory independent check', () => {
  const run = plan.find(s => s.args.includes('tests/security/release-inventory.mjs'));
  assert(run);
  assert.equal(run.proof(tap(6)), 6);
  for (const n of [1, 5, 7]) assert.throws(() => run.proof(tap(n)));
});
