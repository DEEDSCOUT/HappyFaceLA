// Synthetic Pages requests. The only outbound service is a local fetch mock.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as claim } from '../../functions/api/conversion-handoff.ts';
import { reconcileEffect } from '../../src/lib/quote-request/intake.ts';
import { evaluateOfflineConversionOutboxEvent } from '../../src/lib/quote-request/offline-conversion-outbox.ts';
import { TOUCH_TTL_MS } from '../../src/lib/outcome-measurement/submission-attribution.ts';
import { syntheticGrant } from '../wave4-server-fixtures.mjs';

const origin = 'https://happyfacesla.com';
const file = name => readFileSync(new URL('../../migrations/d1/' + name, import.meta.url), 'utf8');
const run = async (handler, env, payload, extra = {}) => {
  const path = handler === quote ? '/api/quote-request' : handler === lead ? '/api/lead' : '/api/conversion-handoff';
  const request = new Request(origin + path, {
    method: 'POST', body: JSON.stringify(payload),
    headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID(), ...extra },
  });
  const res = await handler({ request, env });
  return { status: res.status, ...await res.json() };
};
const touch = (params, age = 1000) => ({ at: Date.now() - age, params });
const input = (consent = syntheticGrant) => ({
  quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(),
  source_page: '/contact/?campaign=PRIVATE', email: 'fixture@example.test',
  consent_to_contact: true, consentAcknowledgement: true,
  gclid: 'TEST-FORGED', first_gclid: 'TEST-FORGED', submit_wbraid: 'TEST-FORGED',
  utm_source: 'TEST-FORGED', referrer: 'https://example.test/FORGED', campaign: 'TEST-FORGED',
  fbclid: 'TEST-FORGED', lead_source: 'TEST-FORGED', msclkid: 'TEST-FORGED',
  wave4: { consent, first: touch({ gclid: 'TEST-FIRST' }, 3000),
    latest: touch({ wbraid: 'TEST-LATEST', gad_campaignid: 'GAD-CODE', utm_campaign: 'Winter Party', unknown: 'TEST-FORGED' }) },
});

function fixture(t) {
  const core = createDb();
  core.sql.exec(file('0008_quote_projection_key.sql'));
  core.sql.exec(file('0009_web_conversion_handoffs.sql'));
  const capture = createDb();
  capture.sql.exec(file('0006_outcome_measurement_sidecar.sql'));
  t.after(() => { core.sql.close(); capture.sql.close(); });
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    sends.push(JSON.parse(options.body));
    return Response.json({ ok: true, notification_ack: true, sheet_ack: true, crm_ack: true });
  });
  const env = {
    QUOTE_REQUESTS_D1: core, OUTCOME_MEASUREMENT_D1: capture, OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
    WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', PHASE2A_DISPATCH_ENABLED: 'true',
    QUOTE_REQUEST_MAKE_WEBHOOK_URL: 'https://fixture.invalid/isolated',
  };
  const canonical = id => JSON.parse(core.sql.prepare(
    'SELECT canonical_payload_json FROM website_intake WHERE website_lead_id=?').get(id).canonical_payload_json);
  const row = id => capture.sql.prepare('SELECT * FROM lead_attribution_v1 WHERE source_lead_id=?').get(id);
  return { core, env, sends, canonical, row };
}

for (const [name, handler] of [['lead', lead], ['quote', quote]]) {
  test(name + ' Sec-GPC blocks conflicting attribution before persistence without dropping intake',async t=>{
    const {env,sends,canonical,row}=fixture(t);
    const res=await run(handler,env,input(),{'sec-gpc':'1'});
    assert.equal(res.status,200);
    assert(res.persisted && !res.conversion_eligible && !res.conversion_permit);
    assert.equal(row(res.lead_id),undefined);
    assert.equal(sends.length,1);
    assert.doesNotMatch(JSON.stringify([canonical(res.lead_id),sends]),/FORGED|LATEST|FIRST|GAD-CODE|Winter Party/);
  });

  test(name + ' separates all consent combinations and never falls back to raw marketing', async t => {
    const { env, sends, canonical, row } = fixture(t);
    for (let mask = 0; mask < 16; mask++) {
      const grants = Object.fromEntries(Object.keys(syntheticGrant).map((key, i) =>
        [key, mask & (1 << i) ? 'granted' : 'denied']));
      const ads = (mask & 3) === 3;
      const analytics = !!(mask & 4);
      const res = await run(handler, env, input(grants));
      assert.equal(res.status, 200);
      assert.equal(res.conversion_eligible, ads && analytics);
      assert.equal(!!res.conversion_permit, ads && analytics);
      assert.equal(res.delivery_verified, false);
      const saved = canonical(res.lead_id);
      assert.equal(saved.gclid, null);
      assert.equal(saved.firstGclid, ads ? 'TEST-FIRST' : null);
      assert.equal(saved.wbraid, ads ? 'TEST-LATEST' : null);
      assert.equal(saved.wave4.latest?.params.gad_campaignid, ads ? 'GAD-CODE' : undefined);
      assert.equal(saved.utmCampaign, analytics ? 'Winter Party' : null);
      const captured = row(res.lead_id);
      assert.equal(!!captured, ads || analytics);
      if (captured) {
        assert.equal(captured.wbraid, saved.wbraid);
        assert.equal(captured.gclid, null);
        assert.equal(captured.utm_campaign, saved.utmCampaign);
      }
      const outbound = sends.at(-1);
      assert.equal(outbound.website_lead_id, res.lead_id);
      assert.equal(outbound.leadId, res.leadId);
      assert.doesNotMatch(JSON.stringify([saved, outbound, res, captured]), /FORGED|PRIVATE/);
      assert.doesNotMatch(JSON.stringify([outbound, res]), /LATEST|FIRST|GAD-CODE|wave4/);
    }
    assert.equal(sends.length, 16);
  });

  test(name + ' missing consent cannot be upgraded on retry or create another send', async t => {
    const { env, sends, canonical, row } = fixture(t);
    const payload = input();
    const res = await run(handler, env, { ...payload, wave4: undefined });
    assert.equal(res.conversion_eligible, false);
    assert.equal(row(res.lead_id), undefined);
    const replay = await run(handler, env, payload);
    assert.equal(replay.lead_id, res.lead_id);
    assert(replay.duplicate && !replay.conversion_permit && !replay.conversion_eligible);
    assert.equal(row(res.lead_id), undefined);
    assert.doesNotMatch(JSON.stringify([canonical(res.lead_id), sends]), /FORGED|LATEST|FIRST|Winter Party/);
    assert.equal(sends.length, 1);
  });

  test(name + ' verified delivery effects stay separate from the one-time conversion permit', async t => {
    const { core, env, sends } = fixture(t);
    const payload = input();
    const replies = await Promise.all([run(handler, env, payload), run(handler, env, payload)]);
    const first = replies.find(r => !r.duplicate);
    assert(first.conversion_permit && first.website_lead_id === first.lead_id);
    assert.equal(replies.filter(r => !!r.conversion_permit).length, 1);
    const proof = { lead_id: first.lead_id, conversion_permit: first.conversion_permit };
    assert.equal((await run(claim, env, { ...proof, duplicate: true })).status, 400);
    assert.equal((await run(claim, env, proof)).accepted, true);
    assert.equal((await run(claim, env, proof)).accepted, false);
    for (const [i, effect] of ['owner', 'sheet', 'crm'].entries()) {
      const websiteLeadId = first.lead_id;
      assert.equal(await reconcileEffect(core, { websiteLeadId, effect, expectedVersion: 0, outcome: 'confirmed',
        evidence: { websiteLeadId, kind: i ? effect : 'gmail', observed: 'present',
          reference: crypto.randomUUID(), observedAt: new Date().toISOString() } }), true);
      const replay = await run(handler, env, payload);
      assert(replay.duplicate && !replay.conversion_permit && !replay.conversion_eligible);
      assert.deepEqual([replay.notification_ack, replay.sheet_ack, replay.crm_ack], [true, i >= 1, i === 2]);
      assert.equal(replay.delivery_verified, i === 2);
    }
    assert.equal(sends.length, 1);
  });
}

test('only a current, consented, unambiguous latest click can enter the offline outbox', async t => {
  const { env, canonical } = fixture(t);
  const saved = canonical((await run(quote, env, input())).lead_id);
  const eligible = lead => evaluateOfflineConversionOutboxEvent(lead, 'qualified_lead', { qualifiedStatus: 'qualified' }).eligible;
  assert.equal(eligible(saved), true);
  for (const wave4 of [
    undefined, { ...saved.wave4, consent: {} },
    { ...saved.wave4, latest: { ...saved.wave4.latest, at: Date.parse(saved.createdAt) - TOUCH_TTL_MS } },
    { ...saved.wave4, latest: { ...saved.wave4.latest, at: Date.parse(saved.createdAt) + 60000 } },
    { ...saved.wave4, latest: touch({ gclid: 'TEST-UNEXPECTED', wbraid: 'TEST-LATEST' }) },
    { ...saved.wave4, latest: touch({ wbraid: 'TEST-CHANGED' }) },
  ]) assert.equal(eligible({ ...saved, wave4 }), false);
});
