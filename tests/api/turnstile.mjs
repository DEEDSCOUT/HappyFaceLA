import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as middleware } from '../../functions/api/_middleware.ts';
import { verifyIntake } from '../../src/lib/forms/siteverify.ts';
import { siteverify, turnstileFixture } from './turnstile-fixture.mjs';

const hostname = 'forms.invalid';
const origin = 'https://' + hostname;
const email = ['test', 'example.invalid'].join('@');
const verification = turnstileFixture(hostname);
for (const [handler, path, action, payload] of [
  [lead, '/api/lead', 'intake_lead', { first_name: 'Test', source_page: '/contact/', consent_to_contact: true }],
  [quote, '/api/quote-request', 'intake_quote', { firstName: 'Test', sourcePage: '/plan-my-party/', consentAcknowledgement: true }],
]) {
  const send = async (token, env) => {
    const request = new Request(origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID() },
      body: JSON.stringify({ ...payload, email, 'cf-turnstile-response': token,
        verified: true, skipTurnstile: true, quoteRequestIdempotencyKey: 'qrq_turnstile_fixture' }),
    });
    const response = await handler({ request, env });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, ...await response.json() };
  };

  test(path + ' fails closed before storage, transport or capture', async t => {
    const env = { ...verification.bindings,
      get AVAILABILITY_D1() { assert.fail('unexpected D1 lookup'); } };
    const transport = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
    const token = crypto.randomUUID();
    for (const invalid of [undefined, null, '', ' ', {}, [token], 'x'.repeat(2049)]) {
      assert.equal((await send(invalid, env)).status, 403);
    }
    for (const config of [{}, { TURNSTILE_HOSTNAME: hostname }, { TURNSTILE_SECRET_KEY: crypto.randomUUID() },
      { ...verification.bindings, TURNSTILE_SECRET_KEY: '1x' + '0'.repeat(31) + 'AA' }]) {
      assert.equal((await send(token, config)).status, 503);
    }
    assert.equal(transport.mock.callCount(), 0);
    const valid = { success: true, hostname, action };
    for (const [mock, status] of [
      [() => Response.json({ ...valid, success: 'true' }), 403],
      [() => Response.json({ ...valid, success: false, 'error-codes': ['timeout-or-duplicate'] }), 403],
      [() => Response.json({ ...valid, hostname: 'other.invalid' }), 403],
      [() => Response.json({ ...valid, action: 'different' }), 403],
      [() => Response.redirect('https://elsewhere.invalid'), 503],
      [() => Response.json(valid, { status: 500 }), 503],
      [() => new Response('unreadable'), 503],
      [() => { throw new Error('timeout'); }, 503],
    ]) {
      transport.mock.mockImplementation(mock);
      const reply = await send(token, env);
      assert.equal(reply.status, status);
      assert.equal(reply.code, 'verification_required');
      assert.equal(reply.persisted, false);
      assert(!JSON.stringify(reply).includes(token));
    }
    assert.equal(transport.mock.callCount(), 8);
  });

  test(path + ' verifies every attempt and keeps a stable receipt across fresh tokens', async t => {
    const db = createDb();
    t.after(() => db.sql.close());
    const env = { ...verification.bindings, AVAILABILITY_D1: db };
    const tokens = new Set();
    const transport = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, siteverify);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'manual');
      assert(options.signal);
      assert.deepEqual([...options.body.keys()], ['secret', 'response']);
      assert(options.body.get('secret') === env.TURNSTILE_SECRET_KEY);
      const token = options.body.get('response');
      const success = !tokens.has(token);
      tokens.add(token);
      return Response.json({ success, hostname, action });
    });
    const token = crypto.randomUUID();
    const first = await send(token, env);
    assert.equal(first.status, 200);
    assert.equal((await send(token, env)).status, 403);
    const retry = await send(crypto.randomUUID(), env);
    assert(retry.duplicate && retry.leadId === first.leadId);
    assert.equal(transport.mock.callCount(), 3);
    const rows = db.sql.prepare('SELECT * FROM website_intake').all();
    assert.equal(rows.length, 1);
    for (const hidden of [...tokens, env.TURNSTILE_SECRET_KEY]) {
      assert(!JSON.stringify([rows, first, retry]).includes(hidden));
    }
  });
}

test('dummy provider results require loopback, matching host and a dummy secret', async t => {
  const local = new URL('http://localhost/api/lead');
  const env = { TURNSTILE_SECRET_KEY: '1x' + '0'.repeat(31) + 'AA', TURNSTILE_HOSTNAME: local.hostname };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true, hostname: 'example.com' }));
  assert.equal(await verifyIntake(env, local, '/api/lead', 'token'), 200);
  assert.equal(await verifyIntake(env, new URL(origin), '/api/lead', 'token'), 403);
  assert.equal(await verifyIntake(verification.bindings, new URL(origin), '/api/lead', 'token'), 403);
});

test('generated API notices enforce private, inert responses', async () => {
  const response = await middleware({ next: async () => Response.json({}, { status: 403 }) });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('strict-transport-security'), 'max-age=300');
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
});
