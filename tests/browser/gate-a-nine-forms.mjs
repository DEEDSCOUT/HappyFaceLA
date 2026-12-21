// The browser test pipes synthetic requests to the real Pages handlers. No
// listener, Wrangler profile, remote binding, dispatch or persistent database.
import { turnstileFixture } from '../api/turnstile-fixture.mjs';
const verification = turnstileFixture('forms.invalid');
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequestPost as eligibility } from '../../functions/api/booking-eligibility.ts';
import { onRequest as checkout, onRequestPost } from '../../functions/api/create-checkout-session.ts';

assert.equal(process.permission?.has('net'), false, 'Run with Node network permission denied');
let outbound = 0;
globalThis.fetch = verification.provider(async () => { outbound++; throw new Error('Unexpected network call'); });
const origin = 'https://forms.invalid';

if (process.argv.includes('--checkout')) {
  const env = new Proxy({}, { get: () => assert.fail('Checkout read configuration') });
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const request = new Request(origin + '/api/create-checkout-session', {
      method, body: method === 'POST' ? 'synthetic' : undefined,
    });
    const response = await checkout({ request, env });
    assert.equal(request.bodyUsed, false);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert(!response.headers.has('location'));
    const result = await response.json();
    assert(result.ok === false && result.code === 'checkout_unavailable');
  }
  assert.equal(onRequestPost, checkout);
  console.log('PASS Checkout 503 on seven methods, no request body or configuration access');
} else {
  const { source, path, headers, body } = JSON.parse(readFileSync(0, 'utf8'));
  const handler = new Map([
    ['/api/lead', lead], ['/api/quote-request', quote], ['/api/booking-eligibility', eligibility],
  ]).get(path);
  assert(handler);
  const db = createDb();
  try {
    if (handler === eligibility) {
      db.sql.exec(readFileSync('migrations/d1/0001_d1_availability_source.sql', 'utf8'));
    }
    const request = new Request(origin + path, { method: 'POST', headers, body });
    const response = await handler({ request, env: { ...verification.bindings, AVAILABILITY_D1: db } });
    assert.equal(response.status, headers['content-type'].startsWith('application/x-www-form-urlencoded') ? 403 : 200);
    assert(!response.headers.has('location'));
    const markup = headers['content-type'].startsWith('application/x-www-form-urlencoded');
    const contentType = response.headers.get('content-type');
    const text = await response.text();
    if (handler !== eligibility) {
      const rows = db.sql.prepare(
        'SELECT route, source_page, dispatch_state, key_kind, website_lead_id FROM website_intake'
      ).all();
      assert.equal(rows.length, markup ? 0 : 1);
      if (!markup) {
        assert(rows[0].route === path && rows[0].source_page === source);
        assert(rows[0].dispatch_state === 'disabled');
        assert.equal(rows[0].key_kind, 'client');
      }
      if (markup) {
        assert(contentType.startsWith('text/html') && text.includes('Verification required'));
        assert.equal(response.headers.get('cache-control'), 'no-store');
      } else {
        const result = JSON.parse(text);
        assert(result.persisted && result.received && result.ok && !result.duplicate);
        assert(result.leadId === rows[0].website_lead_id);
      }
    }
    // Only the inert receipt or synthetic eligibility response goes back to Playwright.
    process.stdout.write(JSON.stringify({ contentType, text, status: response.status }));
  } finally {
    db.sql.close();
  }
}
assert.equal(outbound, 0);
