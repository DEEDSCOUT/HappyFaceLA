// Exercise old open tabs on either Pages route with all external calls disabled.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as quick } from '../../functions/api/lead.ts';
import { onRequest as guided } from '../../functions/api/quote-request.ts';
import { makeCandidate } from '../../src/lib/quote-request/intake-effects.ts';
import { evaluateOfflineConversionOutboxEvents } from '../../src/lib/quote-request/offline-conversion-outbox.ts';
import { syntheticGrant as consent } from '../wave4-server-fixtures.mjs';

const origin = 'https://happyfacesla.com';
const text = 'Please call before noon for the garden party.';
const tags = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Winter' };
const migration = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');
async function submit(t, handler, wave4) {
  const db = createDb();
  const side = createDb();
  t.after(() => { db.sql.close(); side.sql.close(); });
  db.sql.exec(migration('0008_quote_projection_key') + '\n' + migration('0009_web_conversion_handoffs'));
  side.sql.exec(migration('0006_outcome_measurement_sidecar'));
  const env = {
    QUOTE_REQUESTS_D1: db, OUTCOME_MEASUREMENT_D1: side, OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
    WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', PHASE2A_DISPATCH_ENABLED: 'false',
  };
  const logs = [];
  for (const level of ['info', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(args));
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('No external call allowed'));
  const quote = handler === guided;
  const payload = { quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(), email: 'fixture@example.test',
    ...(quote ? { sourcePage: '/plan-my-party/', firstName: 'Synthetic', consentAcknowledgement: true, specialRequests: text }
      : { source_page: '/contact/', first_name: 'Synthetic', consent_to_contact: true, message: text }) };
  const send = async wave4 => {
    const request = new Request(origin + (quote ? '/api/quote-request' : '/api/lead'), { method: 'POST',
      body: JSON.stringify({ ...payload, wave4 }), headers: { origin, 'content-type': 'application/json',
        'cf-connecting-ip': crypto.randomUUID() } });
    const response = await handler({ request, env });
    assert.equal(response.status, 200);
    return response.json();
  };
  const receipt = await send(wave4);
  const retry = await send({ ...wave4, attributionConflict: false });
  assert.ok(receipt.persisted && !receipt.duplicate && retry.duplicate);
  assert.equal(retry.lead_id, receipt.lead_id);
  assert.ok(!retry.conversion_eligible && !retry.conversion_permit);
  assert.equal(network.mock.callCount(), 0);
  const rows = (table, conn = db) => conn.sql.prepare('SELECT * FROM ' + table).all();
  assert.equal(rows('website_intake').length, 1);
  assert.equal(rows('website_intake_effects').length, 3);
  assert.equal(rows('quote_requests').length, Number(quote));
  const saved = JSON.parse(rows('website_intake')[0].canonical_payload_json);
  assert.equal(saved.email, payload.email);
  assert.ok(saved.notes.endsWith(text));
  assert.equal(saved.consentAcknowledgement, true);
  assert.deepEqual(saved.wave4.consent, consent);
  return { receipt, retry, saved, candidate: makeCandidate(saved), capture: rows('lead_attribution_v1', side),
    projection: rows('quote_requests'), permits: rows('web_conversion_handoffs_v1'), logs };
}

for (const [name, handler] of [['lead', quick], ['quote-request', guided]]) {
  for (const kind of ['labels only', 'private values and cross-touch echoes', 'inverted visits']) {
    test('V1 ' + name + ' honors a browser veto, ' + kind, async t => {
      const at = Date.now() - 1000;
      const first = { at: at - 10, params: { ...tags } };
      const latest = { at, params: { ...tags } };
      if (kind === 'private values and cross-touch echoes') {
        first.params.gclid = 'TEST-Prior';
        latest.params.gbraid = 'TEST-Current';
        first.params.utm_term = 'prefix_TEST-Current';
        latest.params.utm_id = 'prefix_TEST-Prior';
        latest.params.gad_campaignid = 'TEST-Ads';
      } else if (kind === 'inverted visits') first.at = at + 10;
      const result = await submit(t, handler, { consent, first, latest, attributionConflict: true });
      assert.equal(result.receipt.conversion_eligible, false);
      assert.equal(result.receipt.conversion_permit, undefined);
      assert.equal(result.permits.length, 0);
      assert.equal(result.saved.sourceConfidence, 'manual_review');
      assert.equal(result.candidate.source_confidence, 'manual_review');
      assert.doesNotMatch(JSON.stringify(result), /attributionConflict|TEST-(Prior|Current|Ads)/i);
      if (kind !== 'inverted visits') {
        assert.deepEqual(result.saved.wave4, { consent, first: { at: first.at, params: tags }, latest: { at, params: tags } });
        assert.equal(result.capture.length, 1);
        assert.equal(result.capture[0].utm_campaign, 'Winter');
      } else assert.deepEqual(result.saved.wave4, { consent, first: null, latest: null });
      const stages = evaluateOfflineConversionOutboxEvents(result.saved, {
        qualifiedStatus: 'qualified', quoteSentStatus: 'sent', bookedStatus: 'booked', bookedRevenueCents: 46000,
      });
      assert.ok(stages.every(stage => !stage.eligible));
    });
  }
  for (const flag of [undefined, false, 1, 'true']) {
    test('V1 ' + name + ' preserves eligible visits without a boolean veto, ' + JSON.stringify(flag), async t => {
      const latest = { at: Date.now() - 1000, params: { ...tags, gclid: 'TEST-Current' } };
      const result = await submit(t, handler, { consent, latest, attributionConflict: flag });
      assert.ok(result.receipt.conversion_eligible && result.receipt.conversion_permit);
      assert.equal(result.permits.length, 1);
      assert.equal(result.saved.sourceConfidence, 'gclid');
      assert.deepEqual(result.saved.wave4, { consent, first: null, latest });
    });
  }
}
