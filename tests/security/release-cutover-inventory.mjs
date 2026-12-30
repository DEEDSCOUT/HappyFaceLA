import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

// Each digest predates the implementation. The two-host package also has
// independent physical inventory tests after both exact builds exist.
const reviewed = {
  'tests/api/cutover-fixture.mjs': 'IvRJlTjE5kW9fdKp41w7ykL4r9fK0ljfbmrAqrOR2KA=',
  'tests/api/cutover-keyless-reader.mjs': 'C1H//uCvViS7p+hQhph7O+lnXg5W69k3KuvQb6acduU=',
  'tests/api/cutover-old-writer.mjs': 'u1nItRFWQnpbqBJEbPtEUv0FhewVY3DaeYa+K3WwkbQ=',
  'tests/api/cutover-receiver.mjs': 'J9Qwa7ZkBg6N3w/B5an6IR+tZwboLoEfhNFR9zY07nQ=',
  'tests/api/protected-asset-pins.mjs': 'F7KJm31O+HiPKkhjYKspatoEnKhuEuOqM5GIfiCaRL8=',
  'tests/api/protected-assets.mjs': 'B4mVV1ZV6JX8+2a5Pi2/tdg0/77C92jra84Qi1G5msc=',
  'tests/api/protected-capture.mjs': 'C6qSvR1e9uqXOXu4Dc8j7RgwkG50XJpXv5ILxl4CNQU=',
  'tests/api/protected-fixture.mjs': 'x4z3U/zfPZXuDBSAzbLGO7dsOIbUomEXOPKtTwlhfuM=',
  'tests/api/protected-keys.mjs': 'wooK1CFz4ojRFjngmkaM9tw+F2M1ajdrmXC761w2ODQ=',
  'tests/api/protected-pages.mjs': 'vWSEhWg5e6chMR9GtJlj2Jsi7stvV1CMV56kIyREGcw=',
  'tests/api/submit-guard.py': 'LhqQl1vBnczFJdVdTGIgxc3aqlbU31ceQeVJ+wTOH/Y=',
  'tests/c9-transport/period-cutover.mjs': 'mZTYIVoBIrlHeutyOxdO5HJ/tubDl5+wt6EDc2/7TrE=',
  'tests/security/release-inventory.mjs': 'aHXkKM+i66zWNsosfNfYhOKkSINMjDgHYhPutte553M=',
};
const plan = releasePlan();
const totals = n => ['# tests ' + n, '# pass ' + n, '# fail 0',
  '# skipped 0', '# cancelled 0', '# todo 0'].join('\n');

test('all locked tests, fixtures and adverse controls match their original reviewed content', () => {
  for (const [path, expected] of Object.entries(reviewed)) {
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('base64'), expected, path);
  }
});

for (const [file, n] of [
  ['tests/c9-transport/period-cutover.mjs', 24],
  ['tests/api/protected-capture.mjs', 81],
  ['tests/api/protected-keys.mjs', 58],
  ['tests/api/protected-pages.mjs', 19],
  ['tests/api/cutover-receiver.mjs', 22],
  ['tests/api/cutover-activation.mjs', 16],
  ['tests/security/release-cutover-inventory.mjs', 10],
]) test('qualification requires all cases in ' + file, () => {
  const entries = plan.filter(s => s.args.includes(file));
  assert.equal(entries.length, 1);
  const [run] = entries;
  assert.equal(run.tool, 'node');
  assert.deepEqual(run.args, ['--experimental-strip-types', '--test', '--test-reporter=tap', file]);
  assert.equal(run.proof(totals(n)), n);
  for (const wrong of [0, n - 1, n + 1]) assert.throws(() => run.proof(totals(wrong)));
  for (const kind of ['todo', 'skipped', 'cancelled', 'fail']) {
    assert.throws(() => run.proof(totals(n).replace(kind + ' 0', kind + ' 1')));
  }
});

for (const engine of ['chromium', 'webkit']) test('all editing states in ' + engine, () => {
  const file = 'tests/api/submit-guard.py';
  const runs = plan.filter(s => s.args.includes(file) && s.args.at(-1) === engine && s.variant === 'current');
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.equal(run.tool, 'python');
  assert.deepEqual(run.args, ['-B', '-I', file, '--engine', engine]);
  const lines = ['guided', 'quick', 'contact'].flatMap(form =>
    ['success', 'interrupted', 'before-send', 'late-change', 'header', 'secondary']
      .map(caseName => ['PASS', engine, form, caseName].join(' ')));
  const text = [...lines, '18 cases, 0 failed'].join('\n');
  assert.equal(run.proof(text), 18);
  assert.equal(run.proof(text.replaceAll('\n', '\r\n')), 18);
  for (const wrong of ['18 cases, 0 failed', text.replace(lines[0], lines[1]), text + '\n' + lines[2],
    text.replace('18 cases', '17 cases'), text.replace('0 failed', '1 failed'),
    text.replace(engine, 'other'), text.replace('PASS', 'FAIL')]) assert.throws(() => run.proof(wrong));
});
