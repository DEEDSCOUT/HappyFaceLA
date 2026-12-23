// One in-memory database per browser context, shared by the real Pages handlers.
// Only planner_parent.py uses the private, newline-delimited pipe.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequestPost as check } from '../../functions/api/booking-eligibility.ts';
import { onRequest as submit } from '../../functions/api/quote-request.ts';
import { onRequest as claim } from '../../functions/api/conversion-handoff.ts';
import { onRequest as checkout } from '../../functions/api/create-checkout-session.ts';
import { createAdminSlot } from '../../src/lib/booking/availability-store.ts';
import { validateAvailabilityLookupRequest } from '../../src/lib/booking/availability-validation.ts';

assert.equal(process.permission?.has('net'), false);
assert.ok(process.argv.includes('--pipe') && !process.stdout.isTTY);
let egress = 0;
globalThis.fetch = () => { egress++; throw new Error('Network disabled'); };

const origin = 'https://happyfacesla.com';
const db = createDb();
for (const name of ['0001_d1_availability_source', '0008_quote_projection_key', '0009_web_conversion_handoffs']) {
  db.sql.exec(readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8'));
}
const env = {
  AVAILABILITY_D1: db, WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
  WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true',
};
const handlers = new Map([
  ['/api/booking-eligibility', check], ['/api/quote-request', submit], ['/api/conversion-handoff', claim],
]);
assert.equal((await checkout()).status, 503);

async function blockTime(body) {
  const parsed = validateAvailabilityLookupRequest(body);
  assert.ok(parsed.ok);
  const { eventDate, startTime, endTime, services, serviceComboKey, travelZone } = parsed.value;
  const result = await createAdminSlot(db, {
    eventDate, startTime, endTime, serviceIds: services, serviceComboKey, travelZone,
    timezone: 'America/Los_Angeles', capacityUnitsTotal: 2, status: 'blocked',
  }, 'fixture');
  assert.ok(result.ok);
}

function auditReceipt(body, reply) {
  const receipts = db.sql.prepare(`SELECT source_page, route, dispatch_state, canonical_payload_json
    FROM website_intake`).all();
  const quotes = db.sql.prepare(`SELECT source_page, lead_id, gclid, utm_source, utm_medium, utm_campaign,
    service_window_minutes AS minutes, required_artist_count AS artists, duration_minutes AS duration,
    computed_end_time AS end, duration_source AS source, kids_count_actual AS children,
    manual_review_reasons_json AS reasons, quote_outcome AS classification FROM quote_requests`).all();
  assert.equal(receipts.length, 1);
  assert.equal(quotes.length, 1);
  const [receipt] = receipts, [row] = quotes;
  const saved = JSON.parse(receipt.canonical_payload_json);
  assert.equal(receipt.dispatch_state, 'disabled');
  assert.equal(receipt.route, '/api/quote-request');
  for (const path of [receipt.source_page, row.source_page, saved.sourcePage]) {
    assert.equal(path, '/plan-my-party/');
  }
  assert.equal(row.lead_id, reply.lead_id);
  assert.equal(saved.leadId, reply.lead_id);
  assert.equal(saved.systemEstimatedTotalCents, null);
  assert.equal(saved.systemRetainerCents, null);
  assert.equal(saved.startTime, body.eventTime);
  assert.equal(saved.requiredArtistCount, row.artists);
  assert.equal(saved.serviceWindowMinutes, row.minutes);
  assert.equal(saved.computedEndTime, row.end);
  assert.equal(saved.durationMinutes, row.duration);
  assert.equal(saved.durationSource, row.source);
  assert.equal(saved.childCountActual, row.children);
  assert.deepEqual(saved.manualReviewReasons, JSON.parse(row.reasons));
  assert.deepEqual(saved.wave4, body.wave4);
  const params = body.wave4.latest?.params;
  for (const path of [saved.landingPage, saved.firstLandingPage, saved.submitLandingPage]) {
    assert.equal(path, params ? body.landing_page : null);
  }
  for (const field of ['gclid', 'utm_source', 'utm_medium', 'utm_campaign']) {
    assert.equal(row[field], params?.[field] ?? null);
  }
  return {
    minutes: row.minutes, artists: row.artists, end: row.end, duration: row.duration,
    source: row.source, children: row.children, classification: row.classification,
    reasons: saved.manualReviewReasons, recommended: saved.recommendedDurationMinutes,
  };
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  for await (const line of input) {
    const { path, body, blocked, headers } = JSON.parse(line);
    const handler = handlers.get(path);
    assert.ok(handler);
    if (blocked) {
      assert.equal(handler, check);
      await blockTime(body);
    }
    if (handler !== check) assert.equal(headers.origin, origin);
    const request = new Request(origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const response = await handler({ request, env });
    assert.equal(response.status, 200);
    const reply = await response.json();
    assert.equal(reply.ok, true);
    const audit = handler === submit ? auditReceipt(body, reply) : undefined;
    if (handler === check && blocked) assert.equal(reply.availability.status, 'unavailable');
    if (handler === claim) {
      assert.equal(reply.accepted, true);
      assert.equal(db.sql.prepare(`SELECT count(*) AS n FROM web_conversion_handoffs_v1
        WHERE accepted_at IS NOT NULL AND permit_sha256 IS NULL`).get().n, 1);
    }
    assert.equal(db.sql.prepare('SELECT count(*) AS n FROM slot_holds').get().n, 0);
    assert.equal(egress, 0);
    process.stdout.write(JSON.stringify({ reply, audit }) + '\n');
  }
} finally {
  db.sql.close();
}
