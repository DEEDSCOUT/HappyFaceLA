// Real Pages handlers. All data is synthetic, SQLite is in-memory, dispatch
// stays off, and the verification mock rejects any other network traffic.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as quick } from '../../functions/api/lead.ts';
import { onRequest as guided } from '../../functions/api/quote-request.ts';
import { makeCandidate } from '../../src/lib/quote-request/intake-effects.ts';
import { syntheticGrant as consent } from '../wave4-server-fixtures.mjs';

const origin = 'https://happyfacesla.com';
const opaque = 'RgpZfmxPjcsNtsDdyFjcbLkaXbwdXzzSkfuGiv';
const known = id => ({ utm_source: { fbclid: id } });
const mixed = value => ({ 'utm_medium[msclkid]': value });
const deep = child => Array.from({ length: 35 }).reduce(nested => ({ next: [nested] }), child);
const at = Date.now() - 500;
const params = { gclid: 'TEST-Paid', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Winter' };
const grant = { consent, first: { at, params }, latest: { at, params } };
const note = value => 'Please call before noon. ' + value;
const ddl = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');

for (const [route, handler, source_page] of [
  ['/api/lead', quick, '/contact/'], ['/api/quote-request', guided, '/plan-my-party/'],
]) {
  async function receive(t, fields, mutate = json => json) {
    const db = createDb();
    const side = createDb();
    t.after(() => { db.sql.close(); side.sql.close(); });
    for (const name of ['0008_quote_projection_key', '0009_web_conversion_handoffs', '0010_payment_receipts',
      '0011_intake_capacity_v2', '0012_intake_quote_options']) db.sql.exec(ddl(name));
    side.sql.exec(ddl('0006_outcome_measurement_sidecar'));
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
    const body = { source_page, intakeVersion: '2', inquiryType: 'quote',
      ...(handler === guided ? { quotePolicy: 'capacity-v2.1' } : {}),
      firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test', phone: '3105550124',
      preferredContactMethod: 'text', consent: true, honeypot: '', quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(),
      eventType: 'birthday-party', eventDate: '2099-03-16', services: ['face-painting'],
      startTime: '12:00', endTime: '13:30', timeUnsure: false, locationMode: 'zip_only', city: 'Fixture',
      zip: '90001', countMode: 'exact', children: 19, allServices: 'yes', staffingModel: 'multi_skill',
      coverageChoice: 'recommended', wave4: grant, ...fields };
    const send = async () => {
      const request = new Request(origin + route, { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID() },
        body: mutate(JSON.stringify({ ...body, 'cf-turnstile-response': crypto.randomUUID() })) });
      const response = await handler({ request, env });
      assert.equal(response.status, 200);
      const receipt = await response.json();
      assert.ok(receipt.persisted && !receipt.conversion_eligible && !receipt.conversion_permit);
      return receipt;
    };
    const receipt = await send();
    const retry = await send();
    assert.ok(!receipt.duplicate && retry.duplicate && receipt.lead_id === retry.lead_id);
    assert.equal(verify.mock.callCount(), 2);
    const rows = (table, conn = db) => conn.sql.prepare('SELECT * FROM ' + table).all();
    const saved = rows('website_intake');
    assert.equal(saved.length, 1);
    assert.equal(rows('website_intake_effects').length, 3);
    assert.equal(rows('web_conversion_handoffs_v1').length, 0);
    const quote = JSON.parse(saved[0].canonical_payload_json);
    const owner = makeCandidate(quote);
    assert.equal(quote.sourcePage, source_page);
    assert.equal(owner.email, body.email);
    assert.equal(owner.phone, body.phone);
    assert.equal(owner.preferred_contact_method, body.preferredContactMethod);
    assert.equal(quote.consentAcknowledgement, true);
    assert.equal(quote.eventType, body.eventType);
    assert.deepEqual(quote.services, body.services);
    assert.equal(quote.notes, owner.notes);
    return { quote, owner, receipt, retry, logs, saved, capacity: rows('website_intake_capacity'),
      projections: rows('quote_requests'), capture: rows('lead_attribution_v1', side),
      audit: rows('lead_attribution_insert_audit_v1', side) };
  }

  for (const [name, marker, extra, mutate] of [
    ['nested alphabetic', opaque, known(opaque)],
    ['different alphabetic spelling', 'lbrqmjajhcfdnpqsnbhxwyzk', known('lbrqmjajhcfdnpqsnbhxwyzk')],
    ['deep split field', opaque, deep({ fb: { cl: { id: opaque } } })],
    ['encoded key and value', opaque, { utm_medium: { '%2566bclid': '%2552' + opaque.slice(1) } }],
    ['field limit', opaque, { payload: known(opaque), noise: Array(540).fill(0) }],
    ['overwritten click', opaque, {}, json => json.replace('"extra":', '"extra":' + JSON.stringify(known(opaque)) + ',"extra":')],
    ['established opaque control', 'A7bJrH5zKbVxy', known('A7bJrH5zKbVxy')],
    ['corroborated mixed field', opaque, { ...mixed(opaque), ...known(opaque) }],
  ]) {
    test(route + ' removes explicit identifier copies regardless of capitalization, ' + name, async t => {
      const result = await receive(t, { extra, specialRequests: note(marker), venueName: marker,
        gallerySlugs: ['garden-party', marker.toLowerCase()] }, mutate);
      assert.equal(result.quote.notes, note('[redacted]'));
      assert.equal(result.quote.venueOrAddress, '[redacted]');
      assert.deepEqual(result.quote.intakeV2.gallerySlugs, ['garden-party']);
      assert.ok(!JSON.stringify(result).toLowerCase().includes(marker.toLowerCase()));
    });
  }

  for (const label of ['WestLAPark', 'WestLAConventionCenter', 'SantaMonica', 'WestLA-Carnival',
    'BayNYCArtCenter', 'NorthCountySTEMFair', 'EastOCArts2027']) {
    test(route + ' preserves a place or event under an ambiguous channel selector, ' + label, async t => {
      const { quote, owner } = await receive(t, { extra: mixed(label), specialRequests: note(label),
        venueName: label, city: label, selectedPackage: label, gallerySlugs: [label.toLowerCase()] });
      assert.equal(quote.sourceConfidence, 'manual_review');
      assert.equal(owner.notes, note(label));
      assert.equal(owner.event_city, label);
      assert.equal(quote.venueOrAddress, label);
      assert.equal(quote.selectedPackage, label);
      assert.deepEqual(quote.intakeV2.gallerySlugs, [label.toLowerCase()]);
    });
  }

  test(route + ' retains independently validated service and event choices and contact destinations', async t => {
    const message = 'For a birthday-party please include face-painting.';
    const result = await receive(t, { extra: [known('face-painting'), known('birthday-party'),
      known('3105550124'), known('fixture@example.test')], specialRequests: message, selectedPackage: 'face-painting' });
    assert.equal(result.quote.sourceConfidence, 'manual_review');
    assert.equal(result.quote.notes, message);
    assert.equal(result.quote.selectedPackage, 'face-painting');
  });

  for (const key of ['gclid%20', 'gclid%2509', 'msclkid+', 'gclid%5B%5D', 'utm_medium[msclkid]%20']) {
    test(route + ' redacts pasted identifier after encoded padding, ' + key, async t => {
      const link = id => 'https://example.test/?' + key + '=' + id + '&other=5&city=WestLAPark';
      const result = await receive(t, { wave4: null, specialRequests: note(link('A7bJrH5zKbVxy')) });
      assert.equal(result.quote.notes, note(link('[redacted]')));
      assert.ok(!JSON.stringify(result).includes('A7bJrH5zKbVxy'));
    });
  }

  test(route + ' preserves unrelated pasted parameters and whitespace', async t => {
    const message = note('https://example.test/?%2067clid=WestLAPark&hair_braid%20=natural');
    const result = await receive(t, { wave4: null, specialRequests: message });
    assert.equal(result.quote.notes, message);
  });
}
