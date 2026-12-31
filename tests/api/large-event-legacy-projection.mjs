// Isolated SQLite, including the deployed legacy quote constraint omitted by 0007.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { onRequestPost } from '../../functions/api/_middleware.ts';
import { onRequest } from '../../functions/api/quote-request.ts';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { makeCandidate } from '../../src/lib/quote-request/intake-effects.ts';

function fixture(t) {
  const db = createDb();
  const { sql } = db;
  t.after(() => sql.close());
  const ddl = sql.prepare("SELECT sql FROM sqlite_schema WHERE name='quote_requests'").get().sql;
  const check = 'CHECK (kids_count_actual IS NULL OR (kids_count_actual >= 1 AND kids_count_actual <= 200))';
  const constrained = ddl.replace('kids_count_actual INTEGER,', 'kids_count_actual INTEGER ' + check + ',');
  assert.notEqual(constrained, ddl);
  sql.exec('DROP TABLE quote_requests');
  sql.exec(constrained);
  for (const migration of ['0001_d1_availability_source', '0008_quote_projection_key',
    '0011_intake_capacity_v2', '0012_intake_quote_options']) {
    sql.exec(readFileSync(new URL('../../migrations/d1/' + migration + '.sql', import.meta.url), 'utf8'));
  }
  return db;
}

for (const children of [19, 200, 201, 257]) {
  test('planner preserves ' + children + ' children under the legacy 200-child CHECK', async t => {
    const db = fixture(t);
    const env = Object.freeze({
      AVAILABILITY_D1: db, TURNSTILE_HOSTNAME: 'happyfacesla.com', TURNSTILE_SECRET_KEY: crypto.randomUUID(),
      HFLA_INTAKE_V2_ENABLED: 'true', PHASE2A_DISPATCH_ENABLED: 'false',
    });
    const origin = 'https://' + env.TURNSTILE_HOSTNAME;
    const verify = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
      assert.equal(options.body.get('secret'), env.TURNSTILE_SECRET_KEY);
      return Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME, action: 'intake_v2' });
    });
    const large = children > 200;
    const key = 'qrq_' + crypto.randomUUID();
    const submit = async () => {
      const request = new Request(origin + '/api/quote-request', {
        method: 'POST',
        headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; hfla-capture=2' },
        body: JSON.stringify({
          source_page: '/plan-my-party/', intakeVersion: '2', inquiryType: 'quote', quotePolicy: 'capacity-v2.1',
          'cf-turnstile-response': crypto.randomUUID(), quoteRequestIdempotencyKey: key,
          firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test', consent: true,
          preferredContactMethod: 'email', specialRequests: 'Local test', honeypot: '', gallerySlugs: [],
          services: ['face-painting'], eventType: 'birthday-party', eventDate: '2099-03-16',
          startTime: '15:00', endTime: '16:30', timeUnsure: false, locationMode: 'zip_only',
          city: 'Test City', zip: '90001', countMode: 'exact', children, allServices: 'yes',
          staffingModel: 'multi_skill', coverageChoice: large ? 'manual' : 'recommended',
        }),
      });
      const data = {}, pending = [];
      const response = await onRequestPost({ data, request, env, next: () =>
        onRequest({ data, request: request.clone(), env, waitUntil: task => pending.push(task) }) });
      await Promise.all(pending);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.persisted, true);
      return result;
    };
    const receipt = await submit();
    assert.equal(receipt.duplicate, false);
    const retry = await submit();
    assert.equal(retry.duplicate, true);
    assert.equal(retry.lead_id, receipt.lead_id);
    assert.equal(verify.mock.callCount(), 2);
    const rows = db.sql.prepare(`SELECT i.website_lead_id, i.canonical_payload_json, i.dispatch_state,
      c.participating_children, c.review_reason, c.selected_artists, q.kids_count_actual,
      q.canonical_payload_json AS quote_json FROM website_intake i
      JOIN website_intake_capacity c USING(website_lead_id)
      JOIN quote_requests q ON q.lead_id=i.website_lead_id`).all();
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.website_lead_id, receipt.lead_id);
    assert.equal(row.dispatch_state, 'disabled');
    assert.equal(row.participating_children, children);
    assert.equal(row.review_reason, large ? 'large_event' : null);
    assert.equal(row.kids_count_actual, large ? null : children);
    assert.equal(row.quote_json, row.canonical_payload_json);
    const saved = JSON.parse(row.canonical_payload_json);
    assert.equal(saved.intakeV2.event.children, children);
    assert.equal(saved.intakeV2.event.countMode, 'exact');
    assert.equal(saved.childCountConfidence, 'exact');
    assert.equal(saved.manualReviewReasons.includes('large_event'), large);
    const notification = makeCandidate(saved);
    assert.equal(notification.exact_child_count, children);
    assert.equal(notification.participating_children, children);
    if (large) {
      assert.equal(row.selected_artists, null);
      assert.equal(notification.capacity_review_reason, 'large_event');
    }
    assert.throws(() => db.sql.exec('UPDATE quote_requests SET kids_count_actual=201'), /CHECK constraint failed/);
  });
}
