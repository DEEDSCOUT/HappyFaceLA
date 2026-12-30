import assert from 'node:assert/strict';
import test from 'node:test';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const tap = (count, skipped = 0) => [
  'TAP version 13', '# tests ' + (count + skipped), '# pass ' + count,
  '# fail 0', '# cancelled 0', '# skipped ' + skipped, '# todo 0',
].join('\n');

function requireCount(id, size) {
  const chosen = releasePlan().filter(item => item.id === id);
  assert.equal(chosen.length, 1, id + ' must run once');
  const [step] = chosen;
  assert.equal(step.tool, 'node');
  assert.equal(step.proof(tap(size)), size);
  for (const partial of [tap(size - 1), tap(size + 1), tap(size, 1), tap(size) + '\n# pass ' + size]) {
    assert.throws(() => step.proof(partial));
  }
  return step;
}

test('the Pages build compatibility checks run independently before the bundle', () => {
  const step = requireCount('paired-build-compat', 4);
  assert.deepEqual(step.args, ['--experimental-strip-types', '--test', '--test-reporter=tap',
    'tests/security/paired-build-compat.mjs']);
  const order = releasePlan().map(item => item.id);
  assert(order.indexOf(step.id) < order.indexOf('v1'));
});

test('the active widget adapter must run all original checks on the two pinned builds', () => {
  const step = requireCount('widget', 20);
  assert.equal(step.variant, 'keyed');
  assert(step.needs.includes('v1'));
  assert.deepEqual(step.args, ['scripts/verify-release-widget.mjs']);
  assert(releasePlan().some(item => item.args.includes('tests/security/active-widget-fixture.mjs')));
});
