import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardIntake } from '../../src/lib/forms/intake-maintenance.ts';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';

const publicHosts = ['happyfacesla.com', 'www.happyfacesla.com'];
const direct = ['happyfacesla.pages.dev', 'hash.happyfacesla.pages.dev',
  'branch.happyfacesla.pages.dev', 'happyfacesla.com.invalid'];
const contexts = (host, path, mode, method = 'POST') => ({
  request: new Request('https://' + host + path + '?fixture=1', {
    method, headers: { 'X-Forwarded-Host': 'happyfacesla.com', 'X-Original-URL': '/' },
    body: method === 'POST' ? 'synthetic' : undefined,
  }),
  env: new Proxy({}, { get(_, key) {
    assert.equal(key, 'HFLA_INTAKE_MAINTENANCE');
    return mode;
  } }),
  waitUntil() { assert.fail('unexpected background task'); },
});

for (const [route, handler] of [['/api/lead', lead], ['/api/quote-request', quote]]) {
  test(route + ' stops before reading the body, dispatch or persistence', async () => {
    for (const host of [...publicHosts, ...direct]) {
      const modes = ['1', 'unexpected', '', null];
      if (direct.includes(host)) modes.push('pages-only');
      for (const mode of modes) {
        for (const path of [route, route + '/', route.toUpperCase(), route.toUpperCase() + '/']) {
          const ctx = contexts(host, path, mode);
          const r = await handler(ctx);
          assert.equal(r.status, 503);
          assert.equal(r.headers.get('cache-control'), 'no-store');
          assert.equal(r.headers.has('location'), false);
          assert.equal((await r.json()).ok, false);
          assert.equal(ctx.request.bodyUsed, false);
        }
      }
    }
  });
}

test('transparent rollback, public pages-only pass-through and method isolation', async () => {
  for (const host of [...publicHosts, ...direct]) {
    const cases = [['POST', undefined], ['POST', '0']];
    if (publicHosts.includes(host)) cases.push(['POST', 'pages-only']);
    for (const method of ['GET','HEAD','PATCH','DELETE','OPTIONS','PUT']) {
      for (const mode of ['1','pages-only','unexpected']) cases.push([method, mode]);
    }
    for (const [method, mode] of cases) {
      const ctx = contexts(host, '/api/lead', mode, method);
      const original = new Response('unchanged');
      let n = 0;
      const guarded = guardIntake(async c => {
        assert.equal(c, ctx);
        n++;
        return original;
      });
      assert.equal(await guarded(ctx), original);
      assert.equal(n, 1);
    }
  }
});
