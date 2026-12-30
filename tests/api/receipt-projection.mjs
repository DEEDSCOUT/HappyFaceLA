// Synthetic Pages requests, intercepted verification, and in-memory SQLite only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as guided } from '../../functions/api/quote-request.ts';
import { syntheticGrant as consent } from '../wave4-server-fixtures.mjs';
import { makeCandidate } from '../../src/lib/quote-request/intake-effects.ts';

const origin = 'https://happyfacesla.com';
const marker = 'Jk3LX8qA77';
const slug = 'garden-party';
const selectors = value => ({ utm_source: { fbclid: value } });
const wrapped = child => Array.from({ length: 42 }).reduce(value => ({ next: [value] }), child);
function inquiry(source_page) {
  const at = Date.now() - 500;
  const params = { gclid: 'TEST-Paid', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Winter' };
  return {
    intakeVersion: '2', inquiryType: 'quote', source_page,
    ...(source_page === '/plan-my-party/' ? { quotePolicy: 'capacity-v2.1' } : {}),
    firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test', phone: '',
    preferredContactMethod: 'email', consent: true, honeypot: '', specialRequests: 'Call before 3 pm.',
    quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(), gallerySlugs: [slug],
    eventType: 'birthday-party', eventDate: '2099-03-16', services: ['face-painting'],
    startTime: '12:00', endTime: '13:30', timeUnsure: false, locationMode: 'zip_only', city: 'Fixture',
    zip: '90001', countMode: 'exact', children: 19, allServices: 'yes', staffingModel: 'multi_skill',
    coverageChoice: 'recommended', wave4: { consent, first: { at, params }, latest: { at, params } },
  };
}

function setup(t, route, handler) {
  const db = createDb();
  const side = createDb();
  t.after(() => { db.sql.close(); side.sql.close(); });
  const migration = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');
  for (const name of ['0008_quote_projection_key', '0009_web_conversion_handoffs', '0010_payment_receipts',
    '0011_intake_capacity_v2', '0012_intake_quote_options']) db.sql.exec(migration(name));
  side.sql.exec(migration('0006_outcome_measurement_sidecar'));
  const env = {
    HFLA_INTAKE_V2_ENABLED: 'true', TURNSTILE_HOSTNAME: new URL(origin).hostname, TURNSTILE_SECRET_KEY: crypto.randomUUID(),
    AVAILABILITY_D1: db, OUTCOME_MEASUREMENT_D1: side, OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
    WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
    PHASE2A_DISPATCH_ENABLED: 'false',
  };
  const logs = [];
  for (const level of ['warn', 'info', 'error']) t.mock.method(console, level, (...args) => logs.push(args));
  const verify = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(init.body.get('secret'), env.TURNSTILE_SECRET_KEY);
    return Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME, action: 'intake_v2' });
  });
  const rows = (table, database = db) => database.sql.prepare('SELECT * FROM ' + table).all();
  return async (input, { replay = input, changed = false, mutate = json => json } = {}) => {
    const send = async (data, status) => {
      const request = new Request(origin + route, { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID() },
        body: mutate(JSON.stringify({ ...data, 'cf-turnstile-response': crypto.randomUUID() })) });
      const response = await handler({ request, env });
      assert.equal(response.status, status);
      return response.json();
    };
    const receipt = await send(input, 200);
    assert.ok(receipt.persisted && !receipt.duplicate);
    const saved = rows('website_intake');
    const retry = await send(replay, changed ? 409 : 200);
    assert.equal(retry.persisted, !changed);
    assert.ok(!retry.conversion_eligible && !retry.conversion_permit);
    if (!changed) assert.ok(retry.duplicate && retry.lead_id === receipt.lead_id);
    assert.equal(verify.mock.callCount(), 2);
    assert.equal(saved.length, 1);
    assert.deepEqual(rows('website_intake'), saved);
    assert.equal(rows('website_intake_effects').length, 3);
    const quote = JSON.parse(saved[0].canonical_payload_json);
    return { receipt, retry, quote, handoff: makeCandidate(quote), logs,
      projection: rows('quote_requests'), capacity: rows('website_intake_capacity'),
      capture: rows('lead_attribution_v1', side), audit: rows('lead_attribution_insert_audit_v1', side),
      permits: rows('web_conversion_handoffs_v1') };
  };
}

function withheld(result) {
  assert.equal(result.receipt.conversion_eligible, false);
  assert.equal(result.receipt.conversion_permit, undefined);
  assert.equal(result.permits.length, 0);
  assert.equal(result.quote.gclid, null);
  assert.equal(result.quote.firstGclid, null);
  assert.equal(result.quote.submitGclid, null);
}

for (const [route, handler, source] of [['/api/lead', lead, '/contact/'], ['/api/quote-request', guided, '/plan-my-party/']]) {
  for (const key of ['gallerySlugs', 'lookbook_inspirations']) {
    test(route + ' compares only the selected public slugs across representations of ' + key, async t => {
      const clean = inquiry(source);
      const enriched = { ...clean, gallerySlugs: undefined,
        [key]: [{ public_look_slug: slug, nested: selectors(marker) }, slug] };
      const result = await setup(t, route, handler)(enriched, { replay: clean });
      withheld(result);
      assert.deepEqual(result.quote.intakeV2.gallerySlugs, [slug]);
      assert.deepEqual(result.quote.lookbookInspirations, [{ public_look_slug: slug }]);
    });

    test(route + ' rejects a changed selection under ' + key + ' even when the stored slug was redacted', async t => {
      const data = { ...inquiry(source), gallerySlugs: undefined, extra: selectors(marker),
        [key]: [{ public_look_slug: marker.toLowerCase() }] };
      const result = await setup(t, route, handler)(data, { replay: { ...data, [key]: [] }, changed: true });
      withheld(result);
      assert.deepEqual(result.quote.intakeV2.gallerySlugs, []);
    });
  }

  test(route + ' ignores nested attribution under a shadowed alias while retaining the chosen slug', async t => {
    const data = inquiry(source);
    const replay = { ...data, lookbook_inspirations: [{ public_look_slug: 'other', extra: selectors(marker) }] };
    const result = await setup(t, route, handler)(data, { replay });
    assert.ok(result.receipt.conversion_permit);
    assert.equal(result.capture.length, 1);
    assert.deepEqual(result.quote.intakeV2.gallerySlugs, [slug]);
  });

  for (const [name, extra, mutate] of [
    ['deep split selector', wrapped({ fb: [{ cl: { id: marker } }] })],
    ['click as ancestor', { fbclid: wrapped(marker) }],
    ['overlong encoded selector', { ['context.'.repeat(52) + '%2566bclid']: marker }],
    ['selector before a long suffix', { ['fbclid.' + 'details.'.repeat(40) + 'value']: marker }],
    ['invalid ancestor', { 'bad%ZZ': selectors(marker) }],
    ['exhausted field budget', { click: wrapped(selectors(marker)), padding: Array(560).fill('ignored') }],
    ['duplicate envelope', {}, json => json.replace('"wave4":', '"wave4":' + JSON.stringify(wrapped(selectors(marker))) + ',"wave4":')],
  ]) {
    test(route + ' quarantines attribution and removes only known copies, ' + name, async t => {
      const data = { ...inquiry(source), extra, specialRequests: 'Quote $460 for ' + marker + ' on Saturday.',
        venueName: 'Hall ' + marker, selectedPackage: 'Garden ' + marker, gallerySlugs: [slug, marker.toLowerCase()] };
      const result = await setup(t, route, handler)(data, { mutate });
      withheld(result);
      assert.equal(result.quote.notes, 'Quote $460 for [redacted] on Saturday.');
      assert.equal(result.handoff.notes, result.quote.notes);
      assert.equal(result.quote.venueOrAddress, 'Hall [redacted]');
      assert.equal(result.quote.selectedPackage, 'Garden [redacted]');
      assert.deepEqual(result.quote.intakeV2.gallerySlugs, [slug]);
      assert.ok(!JSON.stringify(result).toLowerCase().includes(marker.toLowerCase()));
    });
  }

  for (const label of ['SantaMonica', 'SUMMER-PICNIC', 'OC-Carnival', 'Spring-Festival-2027']) {
    test(route + ' keeps ordinary customer text despite a mixed selector, ' + label, async t => {
      const data = { ...inquiry(source), extra: { 'utm_medium[msclkid]': label },
        specialRequests: 'Meet at ' + label + ' on Saturday.', city: label, venueName: label,
        gallerySlugs: [label.toLowerCase()], selectedPackage: label };
      const result = await setup(t, route, handler)(data);
      withheld(result);
      assert.equal(result.quote.notes, data.specialRequests);
      assert.equal(result.handoff.notes, data.specialRequests);
      assert.equal(result.handoff.event_city, label);
      assert.equal(result.quote.selectedPackage, label);
      assert.equal(result.quote.venueOrAddress, label);
      assert.deepEqual(result.quote.intakeV2.gallerySlugs, data.gallerySlugs);
    });
  }

  test(route + ' does not use unclassified nested values as a customer-text removal list', async t => {
    const data = { ...inquiry(source), extra: wrapped({ ticket: marker }), specialRequests: 'Entry code ' + marker };
    const result = await setup(t, route, handler)(data);
    withheld(result);
    assert.equal(result.quote.notes, data.specialRequests);
    assert.equal(result.handoff.notes, data.specialRequests);
  });

  test(route + ' retains the browser veto without admitting private click fields or losing safe labels', async t => {
    const data = inquiry(source);
    data.wave4.attributionConflict = true;
    const result = await setup(t, route, handler)(data);
    withheld(result);
    assert.equal(result.quote.utmCampaign, 'Winter');
    assert.equal(result.quote.utmSource, 'google');
    assert.equal(result.quote.utmMedium, 'cpc');
    assert.equal(result.quote.sourceConfidence, 'manual_review');
    assert.equal(result.handoff.source_confidence, 'manual_review');
    assert.equal(result.quote.attributionConflict, undefined);
    assert.equal(result.quote.wave4.attributionConflict, undefined);
    assert.equal(result.capture.length, 1);
  });

  test(route + ' a false browser veto cannot restore conflicting server evidence', async t => {
    const data = { ...inquiry(source), extra: selectors(marker) };
    data.wave4.attributionConflict = false;
    withheld(await setup(t, route, handler)(data));
  });
}
