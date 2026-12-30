// Synthetic direct-handler harness. No provider, browser profile or disk database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as claim } from '../../functions/api/conversion-handoff.ts';
import { syntheticGrant } from '../wave4-server-fixtures.mjs';
import { legacyRow, rawAppend, gmailDraft } from '../fixtures/v2/receiver.mjs';

export const origin = 'https://happyfacesla.com';
export const current = 'application/json; hfla-capture=2';
export const previous = 'application/json';
export const ordinary = () => 'qrq_' + crypto.randomUUID();
export const endpoints = ['/api/lead', '/api/quote-request'];
export const message = 'Call before noon for face painting at the park.';
export const consent = syntheticGrant;
export const denied = Object.fromEntries(Object.keys(consent).map(k => [k, 'denied']));
export function visit(choice = consent) {
  const at = Date.now() - 500;
  const params = { gclid: 'TEST-Paid', utm_campaign: 'Winter', utm_source: 'google', utm_medium: 'cpc' };
  return { consent: choice, first: { at, params }, latest: { at, params } };
}
const ddl = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');

export function setup(t, path, version = 2) {
  const db = createDb();
  const side = createDb();
  t.after(() => { db.sql.close(); side.sql.close(); });
  for (const name of ['0001_d1_availability_source', '0008_quote_projection_key', '0009_web_conversion_handoffs',
    '0010_payment_receipts', '0011_intake_capacity_v2', '0012_intake_quote_options']) db.sql.exec(ddl(name));
  side.sql.exec(ddl('0006_outcome_measurement_sidecar'));
  const env = {
    HFLA_INTAKE_V2_ENABLED: String(version === 2), TURNSTILE_HOSTNAME: new URL(origin).hostname,
    TURNSTILE_SECRET_KEY: crypto.randomUUID(), AVAILABILITY_D1: db,
    OUTCOME_MEASUREMENT_D1: side, OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
    WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
    PHASE2A_DISPATCH_ENABLED: 'true', QUOTE_REQUEST_MAKE_WEBHOOK_URL: 'https://receiver.invalid',
  };
  const logs = [], owners = [], deliveries = [], unexpected = [];
  const challenges = new Set();
  for (const level of ['warn', 'info', 'error']) t.mock.method(console, level, (...args) => logs.push(args));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify' &&
        init.body.get('secret') === env.TURNSTILE_SECRET_KEY && challenges.delete(init.body.get('response'))) {
      return Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME, action: 'intake_v2' });
    }
    if (url === 'https://receiver.invalid/' && init.method === 'POST') {
      const owner = JSON.parse(init.body);
      owners.push(owner);
      deliveries.push({ sheet: rawAppend(legacyRow(owner), owner), draft: gmailDraft(owner, 'fallback') });
      return new Response(null, { status: 202 });
    }
    unexpected.push(true);
    throw Error('Outbound request blocked');
  });
  t.after(() => assert.equal(unexpected.length + challenges.size, 0));
  const guided = path === '/api/quote-request';
  const source_page = guided ? '/plan-my-party/' : '/contact/';
  const identity = { email: 'fixture@example.test', phone: '3105550124', source_page };
  const body = version === 2 ? {
    ...identity, intakeVersion: '2', inquiryType: 'quote', firstName: 'Synthetic', lastName: 'Fixture',
    preferredContactMethod: 'text', consent: true, specialRequests: message, honeypot: '',
    gallerySlugs: ['festival-stars'], eventType: 'birthday-party', eventDate: '2099-03-16',
    services: ['face-painting', 'face-gems'], startTime: '12:00', endTime: '13:30', timeUnsure: false,
    locationMode: 'zip_only', city: 'WestLAPark', zip: '90001', venueName: 'Community Hall',
    countMode: 'exact', children: 19, allServices: 'yes', staffingModel: 'multi_skill',
    ...(guided ? { quotePolicy: 'capacity-v2.1', coverageChoices: ['recommended', 'limited'] }
      : { coverageChoice: 'recommended' }),
  } : guided ? { ...identity, firstName: 'Synthetic', lastName: 'Fixture', eventCity: 'WestLAPark',
    consentAcknowledgement: true, specialRequests: message }
    : { ...identity, first_name: 'Synthetic', last_name: 'Fixture', event_city: 'WestLAPark',
      consent_to_contact: true, message };
  async function post(route, data, { type = current, protectedMode = true, headers = {}, pages, native } = {}) {
    const form = new URLSearchParams();
    if (native) for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) for (const item of [value].flat()) form.append(key, String(item));
    }
    const request = new Request(origin + route, { method: 'POST', body: native ? form : JSON.stringify(data),
      headers: { origin, 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': crypto.randomUUID(),
        'content-type': native ? 'application/x-www-form-urlencoded' : type, ...headers } });
    const handler = route === '/api/conversion-handoff' ? claim : guided ? quote : lead;
    const waits = [];
    const waitUntil = promise => waits.push(promise);
    const response = pages ? await pages.fetch(request, Object.freeze(env), { waitUntil })
      : await handler({ request, env: protectedMode ? { ...env, HFLA_CAPTURE_CUTOVER: '2' } : env, waitUntil });
    await Promise.all(waits);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (native) {
      assert.match(response.headers.get('content-type'), /^text\/html/);
      return { status: response.status, html: await response.text() };
    }
    return { status: response.status, ...await response.json() };
  }
  const send = (key, changes, options) => {
    const data = { ...body, quoteRequestIdempotencyKey: key, ...changes };
    if (version === 2) {
      data['cf-turnstile-response'] = crypto.randomUUID();
      challenges.add(data['cf-turnstile-response']);
    }
    return post(path, data, options);
  };
  const redeem = (receipt, options) => post('/api/conversion-handoff',
    { lead_id: receipt.lead_id, conversion_permit: receipt.conversion_permit }, options);
  const rows = (name, connection = db) => connection.sql.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all();
  const state = () => ({
    receipts: rows('website_intake'), quotes: rows('quote_requests'), capacity: rows('website_intake_capacity'),
    effects: rows('website_intake_effects'), permits: rows('web_conversion_handoffs_v1'),
    capture: rows('lead_attribution_v1', side), inserts: rows('lead_attribution_insert_audit_v1', side),
    payments: rows('stripe_payment_ledger_v1'), writebacks: rows('stripe_writeback_outbox_v1'),
  });
  function verified(count = 1, coverage = guided ? 'recommended, limited' : 'recommended') {
    const records = state();
    assert.equal(records.receipts.length, count);
    assert.equal(records.quotes.length, guided ? count : 0);
    assert.equal(records.capacity.length, version === 2 ? count : 0);
    assert.equal(records.effects.length, 3 * count);
    assert.equal(records.payments.length + records.writebacks.length, 0);
    assert.equal(owners.length, count);
    assert.equal(deliveries.length, count);
    assert.equal(db.sql.prepare('PRAGMA foreign_key_check').all().length, 0);
    for (let i = 0; i < count; i++) {
      const saved = JSON.parse(records.receipts[i].canonical_payload_json);
      const owner = owners[i];
      assert.equal(owner.website_lead_id, saved.leadId);
      assert.equal(deliveries[i].sheet.values[0][1], saved.leadId);
      assert.equal(deliveries[i].draft.replyTo, identity.email);
      assert.equal(saved.sourcePage, source_page);
      assert.equal(saved.consentAcknowledgement, true);
      assert.equal(saved.email, identity.email);
      assert.equal(saved.phone, identity.phone);
      assert.equal(owner.email, identity.email);
      assert.equal(owner.phone, identity.phone);
      assert.equal(owner.event_city, body.city ?? body.eventCity ?? body.event_city);
      if (guided) assert.equal(records.quotes[i].canonical_payload_json, records.receipts[i].canonical_payload_json);
      if (version === 2) {
        assert.deepEqual(saved.intakeV2.event.services, body.services);
        assert.deepEqual(saved.intakeV2.gallerySlugs, body.gallerySlugs);
        assert.equal(owner.preferred_contact_method, 'text');
        assert.equal(owner.coverage_choice, coverage);
        assert.equal(owner.requested_end_time, body.endTime);
        assert.equal(owner.participating_children, body.children);
      }
    }
    return records;
  }
  return { send, redeem, state, verified, db, owners, deliveries, logs };
}
