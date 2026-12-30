// Exercise the actual Pages routes, SQLite projections and private sidecar.
// Only synthetic values enter this in-memory fixture. Fail on any outbound call.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as quick } from '../../functions/api/lead.ts';
import { onRequest as guided } from '../../functions/api/quote-request.ts';
import { syntheticGrant as consent } from '../wave4-server-fixtures.mjs';
import { makeCandidate } from '../../src/lib/quote-request/intake-effects.ts';
import { evaluateOfflineConversionOutboxEvents } from '../../src/lib/quote-request/offline-conversion-outbox.ts';

const origin = 'https://happyfacesla.com';
const routes = [['/api/lead', quick, '/contact/'], ['/api/quote-request', guided, '/plan-my-party/']];
const click = { gclid: 'TEST-Current', gbraid: 'TEST-Companion', gad_campaignid: '42' };
const tags = { utm_source: 'google', utm_medium: 'cpc', utm_source_platform: 'Google Ads',
  utm_campaign: 'Spring_reddit', utm_id: 'Summer' };
const notes = 'Please quote $420 for face painting and hair braids. Call before noon.';
const rand = () => crypto.randomUUID();
function body(source_page, params = { ...click, ...tags }) {
  const at = Date.now() - 500;
  const touch = () => ({ at, params: { ...params } });
  return {
    source_page, intakeVersion: '2', inquiryType: 'quote',
    ...(source_page === '/plan-my-party/' ? { quotePolicy: 'capacity-v2.1' } : {}),
    firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test', phone: '',
    preferredContactMethod: 'email', consent: true, specialRequests: notes, honeypot: '',
    quoteRequestIdempotencyKey: 'qrq_' + rand(), eventType: 'birthday-party', eventDate: '2099-03-16',
    services: ['face-painting'], startTime: '12:00', endTime: '13:30', timeUnsure: false,
    locationMode: 'zip_only', city: 'Fixture', zip: '90001', countMode: 'exact', children: 19,
    allServices: 'yes', staffingModel: 'multi_skill', coverageChoice: 'recommended',
    wave4: { consent, first: touch(), latest: touch() },
  };
}

function fixture(t, route, handler) {
  const db = createDb();
  const side = createDb();
  t.after(() => { db.sql.close(); side.sql.close(); });
  const ddl = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');
  for (const name of ['0008_quote_projection_key', '0009_web_conversion_handoffs', '0010_payment_receipts',
    '0011_intake_capacity_v2', '0012_intake_quote_options']) db.sql.exec(ddl(name));
  side.sql.exec(ddl('0006_outcome_measurement_sidecar'));
  const env = {
    HFLA_INTAKE_V2_ENABLED: 'true', TURNSTILE_HOSTNAME: new URL(origin).hostname, TURNSTILE_SECRET_KEY: rand(),
    AVAILABILITY_D1: db, OUTCOME_MEASUREMENT_D1: side, OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
    WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
    PHASE2A_DISPATCH_ENABLED: 'false',
  };
  const logs = [];
  t.mock.method(console, 'info', (...args) => logs.push(args));
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(init.body.get('secret'), env.TURNSTILE_SECRET_KEY);
    return Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME, action: 'intake_v2' });
  });
  return async (data, { mutate = text => text, replayData = data, changed = false, headers = {} } = {}) => {
    const send = async (payload, expectedStatus = 200) => {
      const request = new Request(origin + route, {
        method: 'POST', body: mutate(JSON.stringify({ ...payload, 'cf-turnstile-response': rand() })),
        headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
          'cf-connecting-ip': rand(), ...headers },
      });
      const response = await handler({ request, env });
      assert.equal(response.status, expectedStatus);
      return response.json();
    };
    const receipt = await send(data);
    assert.ok(receipt.persisted && !receipt.duplicate);
    const row = () => db.sql.prepare('SELECT * FROM website_intake').all();
    const before = row();
    const replay = await send(replayData, changed ? 409 : 200);
    assert.ok(!replay.conversion_eligible && !replay.conversion_permit);
    if (changed) assert.equal(replay.persisted, false);
    else {
      assert.ok(replay.duplicate);
      assert.equal(replay.lead_id, receipt.lead_id);
    }
    assert.deepEqual(row(), before);
    assert.equal(mock.mock.callCount(), 2);
    const all = (sql, table) => sql.prepare('SELECT * FROM ' + table).all();
    const tables = ['website_intake', 'website_intake_capacity', 'website_intake_effects',
      'website_intake_evidence', 'quote_requests', 'web_conversion_handoffs_v1'];
    const records = Object.fromEntries(tables.map(table => [table, all(db.sql, table)]));
    assert.equal(records.website_intake.length, 1);
    assert.equal(records.website_intake_capacity.length, 1);
    assert.equal(records.website_intake_effects.length, 3);
    assert.equal(records.quote_requests.length, handler === guided ? 1 : 0);
    const quote = JSON.parse(before[0].canonical_payload_json);
    assert.equal(quote.sourcePage, data.source_page);
    assert.equal(quote.consentAcknowledgement, true);
    assert.equal(quote.email, data.email);
    const handoff = makeCandidate(quote);
    const capture = all(side.sql, 'lead_attribution_v1');
    const audit = all(side.sql, 'lead_attribution_insert_audit_v1');
    return { quote, handoff, records, receipt, replay, capture, audit, logs };
  };
}

const alpha = 'AbCdEfGhIjKl';
const other = 'TEST-Other';
const nested = id => ({ utm_source: { fbclid: id } });
const compound = id => ({ 'utm_source[fbclid]': id });
const large = () => Array(520).fill('ignored');
const refusal = Object.fromEntries(Object.keys(consent).map(key => [key, 'denied']));
const conflictCases = [
  ['flattened', { utmSourceFbclid: other }, other],
  ['flattened capitals', { utmSourceFBCLID: other }, other],
  ['encoded selector', { 'utm%2553ourceFbclid': other }, other],
  ['alphabetic', nested(alpha), alpha],
  ['mixed selector', compound(alpha), alpha],
  ['encoded value', compound('%2541bCdEfGhIjKl'), alpha],
  ['absent', nested(other), other],
  ['missing wave', nested(alpha), alpha],
  ['duplicate', nested(other), other],
  ['denial', nested(alpha), alpha],
  ['GPC', nested(alpha), alpha],
  ['oversize', { ...nested(other), noise: large() }, other],
  ['oversize reversed', { noise: large(), ...nested(alpha) }, alpha],
];

function withheld(result) {
  const { quote, receipt, records } = result;
  assert.equal(receipt.conversion_eligible, false);
  assert.equal(receipt.conversion_permit, undefined);
  assert.equal(records.web_conversion_handoffs_v1.length, 0);
  const stages = evaluateOfflineConversionOutboxEvents(quote, {
    qualifiedStatus: 'qualified', quoteSentStatus: 'sent', bookedStatus: 'booked', bookedRevenueCents: 45000,
  });
  assert.ok(stages.every(stage => !stage.eligible));
  assert.equal(quote.gclid, null);
}

for (const [route, handler, source] of routes) {
  for (const [name, extra, label] of conflictCases) {
    test(route + ' removes known copies and withholds ambiguous attribution, ' + name, async t => {
      const data = { ...body(source, { gclid: click.gclid, ...tags, utm_campaign: 'Summer_' + label }),
        extra, landing_page: '/' + label + '/', specialRequests: 'Please quote ' + label + ' on Sunday.' };
      const options = {};
      if (name === 'absent') data.wave4 = null;
      if (name === 'missing wave') delete data.wave4;
      if (name === 'duplicate') options.mutate = json => json.replace('"gclid":', '"gclid":"TEST-Prior","gclid":');
      if (name === 'denial') data.wave4.consent = refusal;
      if (name === 'GPC') options.headers = { 'sec-gpc': '1' };
      const result = await fixture(t, route, handler)(data, options);
      withheld(result);
      if (['denial', 'GPC', 'absent', 'missing wave', 'duplicate'].includes(name)) {
        assert.equal(result.capture.length, 0);
      } else {
        assert.equal(result.capture.length, 1);
        assert.deepEqual(result.quote.wave4.consent, consent);
      }
      for (const [surface, value] of Object.entries(result)) {
        assert.equal(JSON.stringify(value).toLowerCase().includes(label.toLowerCase()), false, surface);
      }
      assert.match(result.quote.notes, /^Please quote .* on Sunday\.$/);
      assert.equal(result.handoff.notes, result.quote.notes);
    });
  }

  for (const [label, actual] of [['Birthday-Party', 'birthday-party'], ['Los-Angeles', 'Los-Angeles'],
    ['birthday2026', 'birthday2026'], ['reddit', 'reddit']]) {
    test(route + ' preserves legitimate text under a mixed selector, ' + label, async t => {
      const city = label === 'Los-Angeles' ? label : 'Fixture';
      const gallerySlugs = [actual.toLowerCase(), 'festival-stars'];
      const message = 'Please quote ' + actual + ' on Sunday. $420.';
      const data = { ...body(source, { gclid: click.gclid, ...tags, utm_campaign: 'Summer_' + actual }),
        extra: compound(label), landing_page: '/' + actual + '/', specialRequests: message, city,
        gallerySlugs, selectedPackage: actual, venueName: 'Park ' + actual };
      const result = await fixture(t, route, handler)(data);
      withheld(result);
      assert.equal(result.quote.notes, message);
      assert.equal(result.handoff.notes, message);
      assert.equal(result.quote.eventCity, city);
      assert.equal(result.quote.intakeV2.event.city, city);
      assert.equal(result.quote.selectedPackage, actual);
      assert.equal(result.quote.venueOrAddress, data.venueName);
      assert.deepEqual(result.quote.intakeV2.gallerySlugs, gallerySlugs);
      assert.equal(result.quote.landingPage, data.landing_page);
      assert.equal(result.quote.utmCampaign, data.wave4.latest.params.utm_campaign);
      assert.equal(result.capture[0].utm_campaign, result.quote.utmCampaign);
    });
  }

  for (const key of ['first_campaign', 'first_source_page', 'first_lead_source', 'submit_campaign',
    'submit_source_page', 'submit_lead_source', 'utm_campaign', 'extra']) {
    for (const mode of ['add', 'remove']) {
      test(route + ' preserves receipt identity when optional attribution changes, ' + key + ' ' + mode, async t => {
        const data = body(source);
        if (key !== 'extra') data[key] = key.endsWith('page') ? '/' + other + '/' : 'prefix_' + other;
        const changed = structuredClone(data);
        if (key === 'extra') changed.extra = nested(other);
        else changed.wave4.latest.params.foo = nested(other);
        const [before, after] = mode === 'add' ? [data, changed] : [changed, data];
        const result = await fixture(t, route, handler)(before, { replayData: after });
        assert.equal(result.capture.length, 1);
        assert.equal(result.audit.length, 1);
        if (mode === 'add') {
          assert.ok(result.receipt.conversion_permit);
          assert.equal(result.quote.gclid, click.gclid);
          assert.equal(result.records.web_conversion_handoffs_v1.length, 1);
        } else {
          withheld(result);
        }
      });
    }
  }

  for (const [key, value] of [['specialRequests', 'Completely different message'], ['children', 27],
    ['city', 'Other City'], ['gallerySlugs', ['festival-stars']]]) {
    test(route + ' rejects same-key customer changes to ' + key, async t => {
      const data = body(source);
      const result = await fixture(t, route, handler)(data, { replayData: { ...data, [key]: value }, changed: true });
      assert.equal(result.quote.notes, notes);
      assert.equal(result.records.web_conversion_handoffs_v1.length, 1);
    });
  }
}
