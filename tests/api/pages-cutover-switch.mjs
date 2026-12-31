import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequestPost } from '../../functions/api/_middleware.ts';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as claim } from '../../functions/api/conversion-handoff.ts';
import { captureBindings, captureCompatible } from '../../src/lib/outcome-measurement/conversion-handoff.ts';
import { current, endpoints, ordinary, origin, previous, setup, visit } from './protected-fixture.mjs';

const routes = { '/api/lead': lead, '/api/quote-request': quote, '/api/conversion-handoff': claim };

for (const path of Object.keys(routes)) {
  test(path + ' uses only server env for expansion, activation and rollback', async () => {
    for (const value of [undefined, '', '2', undefined, '2', '']) {
      const env = Object.freeze(value === undefined ? {} : { HFLA_CAPTURE_CUTOVER: value });
      const spoof = value === '2' ? 'off' : '2';
      const request = new Request(origin + path + '?HFLA_CAPTURE_CUTOVER=' + spoof, {
        method: 'POST', headers: { 'x-hfla-capture': spoof, 'HFLA_CAPTURE_CUTOVER': spoof, 'content-type': previous },
        body: JSON.stringify({ HFLA_CAPTURE_CUTOVER: spoof, hflaCaptureCutover: spoof }),
      });
      const data = {};
      const result = await onRequestPost({ data, request, env, next: async () => {
        const effective = captureBindings({ data, request: request.clone(), env });
        assert.equal(effective.HFLA_CAPTURE_CUTOVER, value === '2' ? '2' : undefined);
        assert.equal(captureCompatible(request, effective), false);
        return new Response(null, { status: 204 });
      } });
      assert.equal(result.status, 204);
      assert.equal(env.HFLA_CAPTURE_CUTOVER, value);
    }
  });
}

test('missing Pages provenance fails closed even with the activation setting', () => {
  const request = new Request(origin + '/api/lead', { headers: { 'content-type': current } });
  for (const data of [{}, { hflaCaptureCutover: 'unknown' }]) {
    const bindings = captureBindings({ data, env: { HFLA_CAPTURE_CUTOVER: '2' } });
    assert.equal(captureCompatible(request, bindings), false);
  }
});

function deployment(value) {
  return { type: current, pages: { fetch(request, original, execution) {
    const env = Object.freeze({ ...original, ...(value === undefined ? {} : { HFLA_CAPTURE_CUTOVER: value }) });
    const data = {};
    return onRequestPost({ request, env, data, next: () => routes[new URL(request.url).pathname]({
      ...execution, data, env, request: request.clone(),
    }) });
  } } };
}

for (const path of endpoints) for (const [first, other] of [[undefined, '2'], ['2', undefined]]) {
  test(path + ' separates pending and consumed permits across ' + (first ? 'rollback' : 'activation'), async t => {
    const f = setup(t, path);
    const receipt = await f.send(ordinary(), { wave4: visit() }, deployment(first));
    assert.ok(receipt.persisted && receipt.conversion_permit);
    const original = f.verified();
    assert.equal((await f.redeem(receipt, deployment(other))).accepted, false);
    assert.deepEqual(f.verified(), original);
    assert.equal((await f.redeem(receipt, deployment(first ?? ''))).accepted, true);
    const consumed = f.verified();
    for (const step of [other, first]) {
      assert.equal((await f.redeem(receipt, deployment(step))).accepted, false);
      assert.deepEqual(f.verified(), consumed);
    }
  });
}
