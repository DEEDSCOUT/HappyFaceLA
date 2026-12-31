import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const plan = releasePlan();
const tap = n => '# tests ' + n + '\n# pass ' + n + '\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';

test('late acknowledgement and recovery controls each have a unique release step', () => {
  assert.equal(new Set(plan.map(s => s.id)).size, plan.length);
  for (const [file, count, digest] of [
    ['tests/api/safe-retry-claim.mjs', 8, 'AoJFU9pZ8Zxr4UzE1Te76Jprw6HX39yx513DyOSUxkI='],
    ['tests/api/safe-retry-audit.mjs', 6, 'czdtVa2k4Zf+0n3s2L/KTYAEH2WAmvLcbU3DkgLtNsU='],
    ['tests/security/release-retry.mjs', 1, null],
  ]) {
    if (digest) assert.equal(createHash('sha256').update(readFileSync(file)).digest('base64'), digest);
    const steps = plan.filter(s => s.args.includes(file));
    assert.equal(steps.length, 1, file);
    const [step] = steps;
    assert.equal(step.tool, 'node');
    assert.deepEqual(step.args, ['--experimental-strip-types','--test','--test-reporter=tap',file]);
    assert.equal(step.proof(tap(count)), count);
    for (const n of [count - 1, count + 1]) assert.throws(() => step.proof(tap(n)));
    assert.throws(() => step.proof(tap(count).replace('todo 0','todo 1')));
  }
});
