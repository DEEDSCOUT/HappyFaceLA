import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const frozen = [
  ['tests/api/cutover-atomic.mjs', 'NO08M39Dfs2AkKVRkVMkcHwi3xD0EHDizfMOMr2J5J8='],
  ['tests/api/cutover-rehearsal.mjs', '5VmJsDj42AwlMOz8Kt3SMPPwl9R4ONZCQ1thtIQ9FPg='],
  ['tests/api/limited-json.mjs', 'won+Hwj82w2QxrqI3RXpcyBsnJfv4SF/RWrup8dBJp4='],
  ['tests/api/review-cache-identity.mjs', 'ON0fs86GT+reYbJM93sXFJi/JvBIHw8CFFbuYg+ayCM='],
  ['tests/api/testimonial-validation.mjs', 'MN9R35QPsJaMACGjBvkTYSKf3Rk9XCwedizA2Bo7B6A='],
  ['tests/security/builder-manual-review.py', 'QlGieixa/B+c2qKKbz3SPrxor/iI+UlYmPycODk7pek='],
  ['tests/security/builder-proposal-only.py', 'WQpaZz2ccZpy40GZ2/Jl5dytS8CNae8bsWe9ePbTsqg='],
  ['tests/security/release-packaged-catalog.mjs', 'FYhdvXKzQGt0XXAssYr0z6tUdi+Pc7heJusGxbOpMQs='],
  ['tests/security/release-cutover-inventory.mjs', 'nYu3N4+BVsZMUrcy4vFJSZhewQ9YRoGa/1jN9eaaiUg='],
  ['tests/recovery/protected-pages.test.mjs', 'Hv1mLVLDNF7vUx05WNIw9xX1LX93B805s9RmF6TlqhU='],
  ['tests/recovery/guarded-pages.test.mjs', '5r57QSKgmtXinYWmoRdCkf+WWxc5VKY/q6HXBTkU4Dg='],
  ['tests/recovery/guarded-assets.sha256', 'hYDgMU6YtosLFd7YpV0pkJfdMuL4Qg5DWnTbe5PrTfU='],
];

test('the reviewed test sources and independent packaging controls are unchanged', () => {
  for (const [file, digest] of frozen) {
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('base64'), digest, file);
  }
});

const plan = releasePlan();
function required(file, tool) {
  const matched = plan.filter(step => step.args.includes(file));
  assert.equal(matched.length, 1);
  assert.equal(matched[0].tool, tool);
  return matched[0];
}

for (const [file, count] of [
  ['tests/api/cutover-atomic.mjs', 6],
  ['tests/api/limited-json.mjs', 27],
  ['tests/api/review-cache-identity.mjs', 4],
  ['tests/api/testimonial-validation.mjs', 52],
  ['tests/security/release-review-inventory.mjs', 8],
]) test('every reviewed Node case is required in ' + file, () => {
  const { args, proof } = required(file, 'node');
  assert.deepEqual(args, ['--experimental-strip-types', '--test', '--test-reporter=tap', file]);
  const tap = n => ['# tests ' + n, '# pass ' + n, '# fail 0', '# cancelled 0',
    '# skipped 0', '# todo 0'].join('\n');
  assert.equal(proof(tap(count)), count);
  for (const bad of [0, count - 1, count + 1]) assert.throws(() => proof(tap(bad)));
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) {
    assert.throws(() => proof(tap(count).replace(key + ' 0', key + ' 1')));
  }
});

for (const [file, count, label] of [
  ['tests/security/builder-proposal-only.py', 10, 'builder proposal tests'],
  ['tests/security/builder-manual-review.py', 3, 'builder manual review tests'],
]) test('each builder suite produces a single complete result in ' + file, () => {
  const { args, proof } = required(file, 'python');
  assert.deepEqual(args, ['-B', file]);
  const marker = 'PASS ' + count + ' ' + label;
  assert.equal(proof(marker + '\r\n'), count);
  for (const bad of ['', marker + '\n' + marker, marker.replace(String(count), '0'),
    'FAIL\n' + marker, marker.replace('PASS', 'FAIL')]) assert.throws(() => proof(bad));
});
