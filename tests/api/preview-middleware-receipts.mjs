// Offline Pages chain. Each first inquiry gets its own in-memory D1 fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { onRequestPost } from '../../functions/api/_middleware.ts';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { createDb } from '../../scripts/phase2a-db.mjs';

const immutable = 'da7a1234.happyfacesla.pages.dev';
const alias = 'event-platform-release-candi.happyfacesla.pages.dev';
const token = 'XXXX.DUMMY.TOKEN.XXXX';
const routes = [
  ['/api/lead', lead, { source_page: '/contact/', coverageChoice: 'recommended' }],
  ['/api/quote-request', quote, {
    source_page: '/plan-my-party/', quotePolicy: 'capacity-v2.1', coverageChoices: ['recommended', 'limited'],
  }],
];

function setup(t, audit) {
  const db = createDb(); // Includes 0007.
  t.after(() => db.sql.close());
  for (const name of ['0001_d1_availability_source', '0008_quote_projection_key',
    '0011_intake_capacity_v2', '0012_intake_quote_options']) {
    db.sql.exec(readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8'));
  }
  // Vary just this table while keeping all other availability objects intact.
  if (!audit) db.sql.exec('DROP TABLE slot_audit_log');
  const env = Object.freeze({
    CF_PAGES: '1', CF_PAGES_BRANCH: 'event-platform/release-candidate-1230',
    CF_PAGES_URL: 'https://' + immutable, TURNSTILE_HOSTNAME: alias,
    TURNSTILE_SECRET_KEY: '1x' + '0'.repeat(31) + 'AA',
    HFLA_INTAKE_V2_ENABLED: 'true', PHASE2A_DISPATCH_ENABLED: 'false', QUOTE_REQUESTS_D1: db,
    AVAILABILITY_D1: { prepare() { throw Error('Unexpected availability database access'); } },
  });
  const post = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify' || init.method !== 'POST' ||
        init.body.get('response') !== token || init.body.get('secret') !== env.TURNSTILE_SECRET_KEY) {
      throw Error('Unexpected outbound request');
    }
    return Response.json({ success: true, hostname: 'example.com', 'error-codes': [] });
  });
  t.after(() => assert.equal(post.mock.callCount(), 1));
  return { env, sql: db.sql };
}

for (const host of [immutable, alias]) for (const [route, handler, options] of routes) {
  for (const audit of [false, true]) {
    test(`${host} ${route} middleware with${audit ? '' : 'out'} slot_audit_log → ${audit ? 200 : 503}`, async t => {
      const { env, sql } = setup(t, audit);
      const changes = sql.prepare('SELECT total_changes() AS n');
      const before = changes.get().n;
      const key = 'qrq_' + crypto.randomUUID();
      const origin = 'https://' + host;
      const request = new Request(origin + route, {
        method: 'POST',
        headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; hfla-capture=2' },
        body: JSON.stringify({
          ...options, intakeVersion: '2', inquiryType: 'quote', 'cf-turnstile-response': token,
          quoteRequestIdempotencyKey: key, firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test',
          preferredContactMethod: 'email', consent: true, specialRequests: 'Local test', honeypot: '', gallerySlugs: [],
          services: ['face-painting'], eventType: 'birthday-party', eventDate: '2099-03-16', startTime: '15:00',
          endTime: '16:30', timeUnsure: false, locationMode: 'zip_only', city: 'Test City', zip: '90001',
          countMode: 'exact', children: 19, allServices: 'yes', staffingModel: 'multi_skill',
        }),
      });
      const data = {}, pending = [];
      const response = await onRequestPost({ data, request, env, next: () =>
        handler({ data, request: request.clone(), env, waitUntil: task => pending.push(task) }) });
      await Promise.all(pending);
      assert.equal(data.hflaCaptureCutover, '2');
      assert.equal(response.status, audit ? 200 : 503);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const reply = await response.json();
      for (const flag of ['ok', 'received', 'persisted']) assert.equal(reply[flag], audit);
      for (const flag of ['conversion_eligible', 'ownerNotificationSent', 'sheetWritten', 'crmPosted']) {
        assert.equal(reply[flag], false);
      }
      const count = table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n;
      assert.equal(count('website_intake'), Number(audit));
      assert.equal(count('website_intake_capacity'), Number(audit));
      assert.equal(count('quote_requests'), Number(audit && handler === quote));
      assert.equal(count('website_intake_effects'), audit ? 3 : 0);
      assert.equal(count('website_intake_evidence'), 0);
      if (!audit) {
        assert.equal(changes.get().n, before);
        assert.equal(reply.error, 'We could not save your request. Please retry.');
        for (const field of ['lead_id', 'leadId', 'website_lead_id']) assert.ok(!Object.hasOwn(reply, field));
        return;
      }
      // Only rejected retries need audit rows. The first receipt still requires the table.
      assert.equal(count('slot_audit_log'), 0);
      assert.equal(reply.duplicate, false);
      const row = sql.prepare(`SELECT website_lead_id, route, source_page, idempotency_key, dispatch_state
        FROM website_intake JOIN website_intake_capacity USING (website_lead_id)`).get();
      for (const id of [reply.lead_id, reply.leadId, reply.website_lead_id]) assert.equal(id, row.website_lead_id);
      assert.equal(row.route, route);
      assert.equal(row.source_page, options.source_page);
      assert.equal(row.idempotency_key, 'request_' + createHash('sha256').update(key).digest('hex'));
      assert.equal(row.dispatch_state, 'disabled');
      if (handler === quote) assert.equal(sql.prepare('SELECT lead_id FROM quote_requests').get().lead_id, reply.lead_id);
      assert.equal(sql.prepare("SELECT count(*) AS n FROM website_intake_effects WHERE state='pending' AND attempt_count=0 AND website_lead_id=?")
        .get(row.website_lead_id).n, 3);
    });
  }
}
