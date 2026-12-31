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
import { filterSubmissionMarketing } from '../../src/lib/outcome-measurement/marketing-fields.ts';

const origin = 'https://happyfacesla.com';
const routes = [['/api/lead', quick, '/contact/'], ['/api/quote-request', guided, '/plan-my-party/']];
const click = { gclid: 'TEST-Current', gbraid: 'TEST-Companion', gad_campaignid: '42' };
const tags = { utm_source: 'google', utm_medium: 'cpc', utm_source_platform: 'Google Ads',
  utm_campaign: 'Spring_reddit', utm_id: 'Summer' };
const paths = { landing_page: '/TEST-Other/', first_landing_page: '/TEST-Current/',
  submit_landing_page: '/prefix-test-companion/', first_source_path: '/test-other/',
  submit_source_path: '/TEST-Current/', source_path: '/TEST-Other/' };
const notes = 'Please quote $420 for face painting and hair braids. Call before noon.';
const marker = /TEST-(?:Other|Current|Companion|Prior)/i;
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
  return async (data, mutate = text => text, headers = {}) => {
    const send = async () => {
      const request = new Request(origin + route, {
        method: 'POST', body: mutate(JSON.stringify({ ...data, 'cf-turnstile-response': rand() })),
        headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
          'cf-connecting-ip': rand(), ...headers },
      });
      const response = await handler({ request, env });
      assert.equal(response.status, 200);
      return response.json();
    };
    const receipt = await send();
    assert.ok(receipt.persisted && !receipt.duplicate);
    const row = () => db.sql.prepare('SELECT * FROM website_intake').all();
    const before = row();
    const replay = await send();
    assert.equal(replay.lead_id, receipt.lead_id);
    assert.ok(replay.duplicate && !replay.conversion_eligible && !replay.conversion_permit);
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

function suppressed(result) {
  const { quote, receipt, records } = result;
  assert.equal(receipt.conversion_eligible, false);
  assert.equal(receipt.conversion_permit, undefined);
  assert.equal(records.web_conversion_handoffs_v1.length, 0);
  const decisions = evaluateOfflineConversionOutboxEvents(quote, {
    qualifiedStatus: 'qualified', quoteSentStatus: 'sent', bookedStatus: 'booked', bookedRevenueCents: 45000,
  });
  assert.ok(decisions.every(decision => !decision.eligible));
  for (const value of Object.values(result)) assert.equal(marker.test(JSON.stringify(value)), false);
}

const other = 'TEST-Other';
const aliases = [
  ['direct', { fbclid: other }],
  ['nested', { utm_source: { fbclid: other } }],
  ['sibling', { utm_source: 'reddit', fbclid: other }],
  ['array', { utm_medium: [{ fbclid: [other] }] }],
  ['encoded', { utm_source: { '%2566b%2563lid': '%2554EST-Other' } }],
  ['split', { utm_source: [{ fb: { cl: { id: other } } }] }],
  ['indexed', { utm_source: { 'filters[0].gclid': other } }],
  ['platform', { utm: { source: [{ platform: { 'w.braid': other } }] } }],
  ['normalized', { utm_source: { 'ＦＢＣＬＩＤ': 'ＴＥＳＴ-Ｏｔｈｅｒ' } }],
  ['generic', { utm_source: { vendor_click_id: other } }],
  ['invalid name', { 'bad%ZZ': other }],
  ['deep', Array.from({ length: 32 }).reduce(child => ({ nested: child }), other)],
];
for (const [route, handler, source] of routes) {
  for (const [name, extra] of aliases) {
    test(route + ' removes conflicting copies across all projections and retries, ' + name, async t => {
      const data = { ...body(source), ...paths, extra };
      data.wave4.latest.params.utm_id = 'prefix_TEST-Other';
      data.wave4.first.params.utm_term = 'prefix_TEST-Companion';
      const result = await fixture(t, route, handler)(data);
      assert.equal(result.quote.notes, notes);
      assert.equal(result.quote.utmCampaign, tags.utm_campaign);
      assert.deepEqual(result.quote.wave4.consent, consent);
      assert.equal(result.capture.length, 1);
      assert.equal(result.capture[0].utm_campaign, tags.utm_campaign);
      suppressed(result);
    });
  }
  for (const [name, override] of [
    ['conflicting paid IDs', { wbraid: other }],
    ['same ID twice', { gbraid: click.gclid }],
    ['other source', { utm_source: 'bing' }],
    ['other platform', { utm_source_platform: 'reddit' }],
    ['unpaid source', { utm_medium: 'organic' }],
    ['shopping marker', { srsltid: other }],
    ['array of IDs', { gclid: [click.gclid, other] }],
    ['malformed companion', { gbraid: 'TEST-Other invalid' }],
  ]) {
    test(route + ' rejects ' + name + ' without creating a permit or deleting the lead', async t => {
      const result = await fixture(t, route, handler)(body(source, { ...click, ...tags, ...override }));
      assert.equal(result.quote.utmCampaign, tags.utm_campaign);
      assert.deepEqual(result.quote.wave4.consent, consent);
      suppressed(result);
    });
  }
  test(route + ' conflicting IDs at the same time cannot become independent visits', async t => {
    const data = body(source);
    data.wave4.first.params.gclid = 'TEST-Prior';
    suppressed(await fixture(t, route, handler)(data));
  });
  test(route + ' duplicate JSON and escaped keys preserve the quote and remove measurement', async t => {
    const result = await fixture(t, route, handler)(body(source),
      json => json.replace('"gclid":', '"g\\u0063lid":"TEST-Other","gclid":'));
    assert.equal(result.quote.notes, notes);
    suppressed(result);
  });
  test(route + ' oversized optional fields suppress both touches', async t => {
    const data = { ...body(source), ...paths, extra: Array(520).fill('ignored') };
    const result = await fixture(t, route, handler)(data);
    assert.deepEqual(result.quote.wave4, { consent, first: null, latest: null });
    suppressed(result);
  });
  test(route + ' does not copy a known identifier into free text or gallery selections', async t => {
    const data = { ...body(source), extra: { utm_source: { fbclid: other } }, gallerySlugs: ['festival', 'test-other'],
      specialRequests: notes + ' Link ?fbclid=TEST-Other', selectedPackage: 'Party_TEST-Other',
      venueName: 'Park TEST-Other' };
    const result = await fixture(t, route, handler)(data);
    assert.ok(result.quote.notes.startsWith(notes));
    assert.equal(result.quote.venueOrAddress.startsWith('Park'), true);
    assert.deepEqual(result.quote.intakeV2.gallerySlugs, ['festival']);
    suppressed(result);
  });
  test(route + ' preserves clean private pair and ordinary user input without echoes in notifications', async t => {
    const data = { ...body(source), extra: { 'filters.hair_braid': 'yes', euclid: 'yes' }, landing_page: '/test-companion/' };
    data.wave4.latest.params.utm_term = 'prefix_TEST-Current';
    const result = await fixture(t, route, handler)(data);
    assert.equal(result.quote.gclid, click.gclid);
    assert.equal(result.quote.gbraid, click.gbraid);
    assert.equal(result.quote.landingPage, null);
    assert.equal(result.quote.utmTerm, null);
    assert.equal(result.quote.utmCampaign, tags.utm_campaign);
    assert.equal(result.quote.notes, notes);
    assert.ok(result.receipt.conversion_permit);
    assert.equal(result.records.web_conversion_handoffs_v1.length, 1);
    assert.equal(marker.test(JSON.stringify(result.handoff)), false);
  });
  test(route + ' only admits identifiers from their own visit', async t => {
    const data = body(source, { gbraid: click.gbraid, ...tags });
    data.wave4.first = { at: data.wave4.latest.at - 1000, params: { gclid: 'TEST-Prior' } };
    const { quote, receipt } = await fixture(t, route, handler)(data);
    assert.equal(quote.gclid, null);
    assert.equal(quote.gbraid, click.gbraid);
    assert.equal(quote.firstGclid, 'TEST-Prior');
    assert.ok(receipt.conversion_permit);
  });
  test(route + ' consented organic inquiry is still eligible without a click', async t => {
    const data = body(source, { utm_source: 'google', utm_medium: 'organic', utm_campaign: 'Summer' });
    const { quote, receipt } = await fixture(t, route, handler)(data);
    assert.ok(receipt.conversion_permit);
    assert.equal(quote.utmMedium, 'organic');
  });
  test(route + ' GPC overrides a supplied grant', async t => {
    const result = await fixture(t, route, handler)(body(source), undefined, { 'sec-gpc': '1' });
    assert.equal(result.capture.length, 0);
    suppressed(result);
  });
}

for (const position of ['first', 'latest']) {
  test(position + ' composite source label is distinct from nested click data', () => {
    const data = body('/contact/');
    data.wave4[position].params['utm_source[fbclid]'] = 'reddit';
    const { fields } = filterSubmissionMarketing(data);
    for (const snapshot of [fields.wave4.first, fields.wave4.latest]) {
      assert.equal(snapshot.params.utm_campaign, tags.utm_campaign);
      assert.ok(!snapshot.params.gclid && !snapshot.params.gbraid && !snapshot.params.utm_source);
    }
  });
  test(position + ' scrubs every optional path and campaign fallback before mapping', () => {
    for (const [, extra] of aliases) {
      const data = { ...body('/contact/'), ...paths, utm_campaign: 'prefix_%2554EST-Other',
        first_utm_term: 'TEST-Companion', submit_utm_id: 'TEST-Current' };
      data.wave4[position].params.extra = extra;
      data.wave4[position].params.utm_id = 'TEST-Other';
      const { fields } = filterSubmissionMarketing(data);
      for (const key of [...Object.keys(paths), 'utm_campaign', 'first_utm_term', 'submit_utm_id']) {
        assert.equal(fields[key], undefined, key);
      }
      assert.equal(marker.test(JSON.stringify(fields.wave4)), false);
      assert.deepEqual(fields.wave4.consent, consent);
    }
  });
}
