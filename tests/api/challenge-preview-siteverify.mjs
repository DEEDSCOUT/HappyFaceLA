import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { verifyV2Challenge } from '../../src/lib/forms/challenge-v2.ts';

const alias = 'event-platform-release-candi.happyfacesla.pages.dev';
const immutable = 'da7a1234.happyfacesla.pages.dev';
const preview = {
  CF_PAGES: '1', CF_PAGES_BRANCH: 'event-platform/release-candidate-1230',
  CF_PAGES_URL: 'https://' + immutable, TURNSTILE_HOSTNAME: alias,
  TURNSTILE_SECRET_KEY: '1x' + '0'.repeat(31) + 'AA',
};
const production = {
  CF_PAGES: '1', CF_PAGES_BRANCH: 'main', TURNSTILE_HOSTNAME: 'happyfacesla.com',
  TURNSTILE_SECRET_KEY: 'synthetic-real-format',
};
const token = { 'cf-turnstile-response': 'XXXX.DUMMY.TOKEN.XXXX' };
const dummy = { success: true, hostname: 'example.com', 'error-codes': [] };
const request = host => new Request('https://' + host + '/api/lead', { method: 'POST' });

function fixture(t) {
  let reply = dummy;
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  return {
    post,
    async verify(req, env, result = dummy, payload = token) {
      reply = result;
      const response = await verifyV2Challenge(req, env, payload);
      if (!response) return null;
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.json();
      assert.equal(body.received, false);
      assert.equal(body.persisted, false);
      assert.equal(body.conversion_eligible, false);
      return response.status;
    },
  };
}

for (const host of [alias, immutable]) {
  test('verified Preview accepts only the documented dummy response shape on ' + host, async t => {
    const { verify, post } = fixture(t);
    const req = request(host);
    assert.equal(await verify(req, preview, dummy, {}), 403);
    assert.equal(post.mock.callCount(), 0);
    assert.equal(await verify(req, preview), null);
    assert.equal(await verify(req, { ...preview, CF_PAGES_URL: preview.CF_PAGES_URL + '/' },
      { ...dummy, action: '' }), null);
    assert.equal(post.mock.callCount(), 2);
    for (const { arguments: [url, init] } of post.mock.calls) {
      assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
      assert.equal(init.body.get('response'), token['cf-turnstile-response']);
      assert.equal(init.redirect, 'manual');
    }
    for (const change of [
      { success: false }, { hostname: 'other.example.com' }, { hostname: host },
      { action: null }, { action: ' ' }, { action: 'intake_v2' }, { action: 'other' },
      { 'error-codes': ['invalid-input-response'] },
    ]) assert.equal(await verify(req, preview, { ...dummy, ...change }), 403);
    assert.equal(await verify(req, preview, { ...dummy, 'error-codes': ['internal-error'] }), 503);
  });
}

test('only the exact deployment URL or pinned alias can use the Preview binding', async t => {
  const { verify, post } = fixture(t);
  const req = request(immutable);
  for (const url of [
    undefined, 'http://' + immutable, 'https://abcd1234.happyfacesla.pages.dev',
    preview.CF_PAGES_URL + '/other', preview.CF_PAGES_URL + '?test', preview.CF_PAGES_URL + ':8443',
    'https://user@' + immutable, 'https://other.example.test',
  ]) assert.equal(await verify(req, { ...preview, CF_PAGES_URL: url }), 503);
  for (const host of ['happyfacesla.pages.dev', 'other.happyfacesla.pages.dev',
    'da7a1234.other.pages.dev', immutable + '.example.test', 'happyfacesla.com']) {
    assert.equal(await verify(request(host), { ...preview, CF_PAGES_URL: 'https://' + host }), 503);
  }
  for (const origin of ['http://' + alias, 'https://' + alias + ':8443', 'http://' + immutable,
    'https://' + immutable + ':8443', 'https://abcd1234.happyfacesla.pages.dev']) {
    const other = new Request(origin + '/api/quote-request', {
      method: 'POST', headers: { host: alias, 'x-forwarded-host': immutable },
    });
    assert.equal(await verify(other, preview), 503);
  }
  for (const overrides of [
    { CF_PAGES: undefined }, { CF_PAGES_BRANCH: 'main' }, { CF_PAGES_BRANCH: 'PRODUCTION' },
    { CF_PAGES_BRANCH: 'refs/heads/main' }, { CF_PAGES_BRANCH: '' },
    { TURNSTILE_HOSTNAME: 'happyfacesla.com' }, { TURNSTILE_SECRET_KEY: '2' + preview.TURNSTILE_SECRET_KEY.slice(1) },
  ]) assert.equal(await verify(req, { ...preview, ...overrides }), 503);
  assert.equal(post.mock.callCount(), 0);
  assert.equal(await verify(request(alias), { ...preview, CF_PAGES_URL: undefined }), null);
});

test('production always rejects dummy bindings and requires both exact hostname and action', async t => {
  const { verify, post } = fixture(t);
  const req = request(production.TURNSTILE_HOSTNAME);
  assert.equal(await verify(req, { ...production, TURNSTILE_SECRET_KEY: preview.TURNSTILE_SECRET_KEY }), 503);
  assert.equal(post.mock.callCount(), 0);
  const valid = { ...dummy, hostname: production.TURNSTILE_HOSTNAME, action: 'intake_v2' };
  for (const result of [dummy, { ...dummy, action: 'intake_v2' },
    { ...dummy, hostname: valid.hostname }, { ...valid, action: '' }]) {
    assert.equal(await verify(req, production, result), 403);
  }
  assert.equal(await verify(req, production, valid), null);
});

test('ordinary Preview credentials retain the original exact pin and action checks', async t => {
  const { verify, post } = fixture(t);
  const real = { ...preview, TURNSTILE_SECRET_KEY: production.TURNSTILE_SECRET_KEY };
  assert.equal(await verify(request(immutable), real), 403);
  assert.equal(post.mock.callCount(), 0);
  assert.equal(await verify(request(alias), real), 403);
  assert.equal(await verify(request(alias), real, { ...dummy, hostname: alias }), 403);
  assert.equal(await verify(request(alias), real, { ...dummy, hostname: alias, action: 'intake_v2' }), null);
});

for (const host of [alias, immutable]) {
  test('both intake handlers save a receipt with dispatch disabled on ' + host, async t => {
    const db = createDb();
    t.after(() => db.sql.close());
    for (const name of ['0008_quote_projection_key', '0011_intake_capacity_v2', '0012_intake_quote_options']) {
      db.sql.exec(readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8'));
    }
    const { post } = fixture(t);
    const env = {
      ...preview, HFLA_INTAKE_V2_ENABLED: 'true', QUOTE_REQUESTS_D1: db, PHASE2A_DISPATCH_ENABLED: 'false',
    };
    const origin = 'https://' + host;
    for (const [path, handler] of [['/api/lead', lead], ['/api/quote-request', quote]]) {
      const fields = {
        ...token, intakeVersion: '2', inquiryType: 'quote',
        ...(handler === lead ? { source_page: '/contact/', coverageChoice: 'recommended' } : {
          source_page: '/plan-my-party/', quotePolicy: 'capacity-v2.1', coverageChoices: ['recommended', 'limited'],
        }),
        firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test', preferredContactMethod: 'email',
        consent: true, specialRequests: 'Local test', honeypot: '', gallerySlugs: [],
        quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(), services: ['face-painting'],
        eventType: 'birthday-party', eventDate: '2099-03-16', startTime: '15:00', endTime: '16:30',
        timeUnsure: false, locationMode: 'zip_only', city: 'Test City', zip: '90001',
        countMode: 'exact', children: 19, allServices: 'yes', staffingModel: 'multi_skill',
      };
      const req = new Request(origin + path, {
        method: 'POST', body: JSON.stringify(fields),
        headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      });
      const res = await handler({ request: req, env });
      assert.equal(res.status, 200, path);
      assert.equal((await res.json()).persisted, true);
      const rows = db.sql.prepare('SELECT dispatch_state FROM website_intake WHERE route = ?').all(path);
      assert.deepEqual(rows.map(row => row.dispatch_state), ['disabled']);
    }
    assert.deepEqual(post.mock.calls.map(call => call.arguments[0]),
      Array(2).fill('https://challenges.cloudflare.com/turnstile/v0/siteverify'));
  });
}
