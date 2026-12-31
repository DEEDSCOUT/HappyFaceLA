import assert from 'node:assert/strict';
import test from 'node:test';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

// The recovery suite mutates copies of real artifacts. Verify both child
// inventories separately. A surplus on one side cannot hide a missing test.
const builds = ['v1', 'v2', 'keyed', 'legacy-consent', 'previous', 'current', 'preview', 'review', 'pages'];
const marker = '\n# HFLA recovery fixtures\n';
const tap = count => ['TAP version 13', '# tests ' + count, '# pass ' + count, '# fail 0',
  '# cancelled 0', '# skipped 0', '# todo 0'].join('\n');

test('every build runs both the actual catalog and the immutable fixture tests', () => {
  const steps = releasePlan().filter(s => s.id.endsWith('-catalog'));
  assert.deepEqual(steps.map(s => s.variant), builds);
  for (const { variant, tool, args } of steps) {
    assert.equal(tool, 'node', variant);
    assert.deepEqual(args, ['scripts/check-recovery-package.mjs', 'tests/api/current-catalog.mjs',
      'tests/security/verify-release-headers.mjs', 'tests/api/recovery-assets.mjs']);
  }
});

for (const variant of builds) test('both required outputs are complete in ' + variant, () => {
  const { proof } = releasePlan().find(s => s.id === variant + '-catalog');
  const count = variant === 'review' ? 5 : 4;
  const good = tap(count) + marker + tap(4);
  assert.equal(proof(good), count + 4);
  assert.equal(proof(good.replaceAll('\n', '\r\n')), count + 4);
  for (const invalid of [tap(count + 4), tap(count), marker + tap(4), good + marker + tap(4),
    tap(count - 1) + marker + tap(5), tap(count + 1) + marker + tap(3),
    good.replace('# fail 0', '# fail 1'), good + '\n# todo 0',
    good.replace('# skipped 0', '# skipped 1'), good.replace('# cancelled 0', '# cancelled 1'),
    good.replace(marker, '\n')]) assert.throws(() => proof(invalid));
});
