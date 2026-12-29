// All traffic is intercepted in-process. SQLite is exclusively in memory.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as confirm } from '../../functions/api/intake/confirm-effect.ts';
import { receiveConversion } from '../../src/lib/outcome-measurement/conversion-handoff.ts';
import { CAPACITY_COLUMNS } from '../../src/lib/quote-request/notification-v2.ts';
import { deriveTravel } from '../../src/lib/quote-request/canonical-lead.ts';
import { makeCandidate } from '../../src/lib/quote-request/intake-effects.ts';
import { HIRE, LEAD_PAGES } from '../../src/lib/forms/payload.ts';
import { gmailDraft, legacyColumns, legacyRow, positions, rawAppend } from '../fixtures/v2/receiver.mjs';

const migration = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');
const capacityV20 = migration('0011_intake_capacity_v2');
const quoteUpgrade = migration('0012_intake_quote_options');
const upgrade = capacityV20 + '\n' + quoteUpgrade;
const hostname = 'happyfacesla.com';
const origin = 'https://' + hostname;
const random = () => crypto.randomUUID();
const email = ['synthetic', 'example.invalid'].join('@');
const channels = [[lead, '/contact/'], [quote, '/plan-my-party/'], [quote, HIRE]];
const base = source_page => ({
  intakeVersion: '2', inquiryType: 'quote', source_page,
  ...(source_page==='/plan-my-party/' ? {quotePolicy:'capacity-v2.1'} : {}),
  firstName: 'Synthetic', lastName: 'Fixture', email, phone: '', preferredContactMethod: 'email',
  consent: true, specialRequests: 'Synthetic notes', honeypot: '', 'cf-turnstile-response': random(),
  quoteRequestIdempotencyKey: 'qrq_' + random(), gallerySlugs: ['festival-stars'],
  eventType: 'birthday-party', eventDate: '2099-03-16', services: ['face-painting', 'face-gems'],
  startTime: '12:00', endTime: '13:30', timeUnsure: false, locationMode: 'zip_only', city: 'Fixture',
  street: 'Stale value', state: 'Stale state', zip: '90001', venueName: '',
  countMode: 'exact', children: 19, allServices: 'yes', staffingModel: 'multi_skill',
  coverageChoice: 'recommended',
});
const granted = { consent: { analytics_storage: 'granted', ad_storage: 'granted', ad_user_data: 'granted' } };
const summaryRows = html => [...html.matchAll(/<th scope="row">([^<]+)<\/th><td>([^<]+)<\/td>/g)]
  .map(([, label, value]) => [label, value]);

function setup(t, { legacy = false, upgraded = true } = {}) {
  const db = createDb();
  const { sql } = db;
  t.after(() => sql.close());
  if (legacy) {
    const ddl = sql.prepare("SELECT sql FROM sqlite_schema WHERE name='quote_requests'").get().sql;
    sql.exec('DROP TABLE quote_requests');
    sql.exec(ddl.replace('idempotency_key TEXT NOT NULL UNIQUE', "$& CHECK (idempotency_key GLOB 'qrq_*')"));
  }
  for (const name of ['0008_quote_projection_key', '0009_web_conversion_handoffs', '0010_payment_receipts']) {
    sql.exec(migration(name));
  }
  if (upgraded) sql.exec(upgrade);
  const env = {
    HFLA_INTAKE_V2_ENABLED: 'true', TURNSTILE_SECRET_KEY: random(), TURNSTILE_HOSTNAME: hostname,
    AVAILABILITY_D1: db, PHASE2A_DISPATCH_ENABLED: 'true', QUOTE_REQUEST_MAKE_WEBHOOK_URL: 'https://receiver.invalid',
    WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
  };
  const deliveries = [];
  const verified = new Set();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      const token = options.body.get('response');
      const success = !verified.has(token) && options.body.get('secret') === env.TURNSTILE_SECRET_KEY;
      verified.add(token);
      return Response.json({ success, hostname, action: 'intake_v2' });
    }
    assert.ok(url === new URL(env.QUOTE_REQUEST_MAKE_WEBHOOK_URL).href);
    const candidate = JSON.parse(options.body);
    const projected = candidate.inquiry_type === 'quote'
      ? sql.prepare('SELECT 1 FROM website_intake_capacity WHERE website_lead_id=?').get(candidate.website_lead_id)
      : null;
    deliveries.push({ candidate, projected: Boolean(projected) });
    return new Response(null, { status: 202 });
  });
  async function post(handler, body, headers = {}) {
    const path = handler === lead ? '/api/lead' : '/api/quote-request';
    const native = body instanceof URLSearchParams;
    const request = new Request(origin + path, { method: 'POST',
      headers: { origin, 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': random(),
        'content-type': native ? 'application/x-www-form-urlencoded' : 'application/json', ...headers },
      body: native ? body : JSON.stringify(body),
    });
    const result = await handler({ request, env });
    return { status: result.status, headers: result.headers,
      ...(native ? { html: await result.text() } : await result.json()) };
  }
  const count = table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  const capacity = id => sql.prepare('SELECT * FROM website_intake_capacity WHERE website_lead_id=?').get(id);
  const saved = id => JSON.parse(sql.prepare(
    'SELECT canonical_payload_json FROM website_intake WHERE website_lead_id=?').get(id).canonical_payload_json);
  return { sql, env, deliveries, verified, post, count, capacity, saved };
}

function nativeFields(fields) {
  const data = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const v of Array.isArray(value) ? value : [value]) data.append(key, v);
  }
  return data;
}

// The legacy native quote form is Hire. The planner submits its quote as JSON.
for (const [handler, source, native] of [
  [lead, '/contact/', false], [lead, '/contact/', true],
  [quote, '/plan-my-party/', false], [quote, HIRE, true],
]) {
  test(source + (native ? ' native' : ' JSON') + ' open tabs fail safely on activation and rollback', async t => {
    const { env, post, verified, deliveries, count } = setup(t);
    const common = { source_page: source, email, phone: '2025550100' };
    const legacy = handler === lead
      ? { ...common, first_name: 'Synthetic', last_name: 'Fixture', event_date: '2099-03-16',
          event_city: 'Fixture', event_start_time: '12:00', event_type: 'birthday-party',
          estimated_guest_count: 19, consent_to_contact: true }
      : native
        ? { ...common, name: 'Synthetic Fixture', eventDate: '2099-03-16', eventCity: 'Fixture',
            estimatedKids: 19, consentAcknowledgement: true }
        : { ...common, firstName: 'Synthetic', consentAcknowledgement: true };
    const current = base(source);
    if (native) {
      delete current.quoteRequestIdempotencyKey;
      delete current.coverageChoice;
    } else {
      legacy.quoteRequestIdempotencyKey = 'qrq_' + random();
      legacy.wave4 = current.wave4 = granted;
    }
    const submit = body => post(handler, native ? nativeFields(body) : body);
    for (const [enabled, stale] of [['true', legacy], ['false', current]]) {
      env.HFLA_INTAKE_V2_ENABLED = enabled;
      const result = await submit(stale);
      assert.equal(result.status, 400);
      assert.match(result.headers.get('cache-control'), /no-store/);
      assert.equal(result.headers.has('location'), false);
      if (native) {
        assert.match(result.headers.get('content-type'), /text\/html/);
        assert.match(result.html, /This form has changed/);
        const links = [...result.html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)];
        assert.ok(links.length > 0);
        for (const [, href] of links) {
          const target = new URL(href, origin);
          assert.equal(target.origin, origin);
          assert.ok(LEAD_PAGES.has(target.pathname) || target.pathname === HIRE);
          assert.equal(target.search, '');
        }
        assert.doesNotMatch(result.html, /<script\b|<form\b|http-equiv=["']?refresh/i);
      } else {
        assert.equal(result.headers.get('x-hfla-form-state'), 'version-changed');
        assert.equal(result.error, 'form_version_changed');
        for (const flag of ['ok', 'received', 'persisted', 'conversion_eligible', 'ownerNotificationQueued',
          'ownerNotificationSent', 'sheetWritten', 'crmPosted']) assert.equal(result[flag], false, flag);
        for (const key of ['leadId', 'lead_id', 'website_lead_id', 'conversion_permit']) {
          assert.equal(Object.hasOwn(result, key), false, key);
        }
      }
      for (const secret of [email, common.phone, current['cf-turnstile-response']]) {
        assert.ok(!JSON.stringify(result).includes(secret));
      }
    }
    for (const marker of ['cf-turnstile-response', 'countMode', 'locationMode', 'coverageChoice', 'coverageChoices']) {
      assert.equal((await submit({ ...legacy, [marker]: 'unexpected' })).status, 400);
    }
    env.HFLA_INTAKE_V2_ENABLED = 'invalid';
    assert.equal((await submit(legacy)).status, 503);
    env.HFLA_INTAKE_V2_ENABLED = 'true';
    const missingToken = { ...current };
    delete missingToken['cf-turnstile-response'];
    assert.equal((await submit(missingToken)).status, 403);
    assert.equal(verified.size, 0);
    assert.equal(deliveries.length, 0);
    for (const table of ['website_intake', 'website_intake_effects', 'website_intake_evidence',
      'quote_requests', 'website_intake_capacity', 'web_conversion_handoffs_v1']) assert.equal(count(table), 0, table);

    // Prove both fixtures are valid against their own version and stale requests consumed no token.
    assert.equal((await submit(current)).status, 200);
    assert.equal(verified.size, 1);
    assert.equal((await submit(current)).status, 403);
    env.HFLA_INTAKE_V2_ENABLED = 'false';
    assert.equal((await submit(legacy)).status, 200);
    assert.equal(count('website_intake'), 2);
    assert.equal(count('website_intake_capacity'), 1);
    assert.equal(deliveries.length, 2);
  });
}

for (const legacy of [false, true]) {
  test((legacy ? 'legacy qrq_' : 'fresh') + ' upgrade adds just a table and trigger and leaves existing rows untouched', async t => {
    const { sql, env, post, count, deliveries, verified } = setup(t, { legacy, upgraded: false });
    delete env.HFLA_INTAKE_V2_ENABLED;
    const old = { source_page: '/plan-my-party/', firstName: 'Fixture', email, consentAcknowledgement: true,
      quoteRequestIdempotencyKey: 'qrq_' + random() };
    const before = await post(quote, old);
    assert.ok(before.persisted);
    assert.equal(verified.size, 0);
    assert.equal('intake_version' in deliveries[0].candidate, false);
    assert.equal('owner_summary_html' in deliveries[0].candidate, false);
    assert.equal((await post(quote, base('/plan-my-party/'))).status, 400);
    const schema = () => sql.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    const previous = schema();
    const rows = () => sql.prepare('SELECT * FROM website_intake').all();
    const prior = rows();
    sql.exec(upgrade);
    assert.deepEqual(schema().filter(row => !['website_intake_capacity','website_intake_project_capacity'].includes(row.name)), previous);
    assert.equal(schema().length, previous.length + 2);
    assert.equal(count('website_intake_capacity'), 0);
    assert.ok((await post(quote, old)).duplicate);
    assert.deepEqual(rows(), prior);
    env.HFLA_INTAKE_V2_ENABLED = 'true';
    const incoming = base('/plan-my-party/');
    const result = await post(quote, incoming);
    assert.ok(result.persisted);
    const keys = sql.prepare('SELECT q.idempotency_key AS projected, i.idempotency_key AS shared FROM quote_requests q ' +
      'JOIN website_intake i ON q.lead_id=i.website_lead_id WHERE q.lead_id=?').get(result.lead_id);
    assert.equal(keys.projected, 'qrq_' + keys.shared);
    assert.equal(count('website_intake_capacity'), 1);
    assert.ok(deliveries[1].projected);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });
}

test('missing migration and failed projection both prevent receipt, effects and transport', async t => {
  const { post, deliveries, sql, count } = setup(t, { upgraded: false });
  const body = base('/plan-my-party/');
  assert.equal((await post(quote, body)).status, 503);
  sql.exec(upgrade);
  sql.exec("CREATE TRIGGER fail_projection BEFORE INSERT ON website_intake_capacity BEGIN SELECT RAISE(ABORT,'synthetic'); END");
  assert.equal((await post(quote, { ...body, 'cf-turnstile-response': random() })).status, 503);
  for (const table of ['website_intake', 'website_intake_effects', 'quote_requests', 'website_intake_capacity']) {
    assert.equal(count(table), 0);
  }
  assert.equal(deliveries.length, 0);
});

for (const [handler, source] of channels) {
  test(source + ' recomputes server values and preserves one dispatch and one sidecar on retries', async t => {
    const { post, deliveries, count, capacity, saved } = setup(t, { legacy: true });
    const body = { ...base(source), bookingMinutes: 1, requiredArtistCount: 99, selectedCapacity: 99,
      systemEstimatedTotalCents: 1, quoteClassification: 'instant', policyVersion: 'untrusted', travelMiles: 2 };
    const responses = await Promise.all([body, { ...body, 'cf-turnstile-response': random() }].map(b => post(handler, b)));
    const first = responses.find(r => r.duplicate === false);
    assert.ok(first?.persisted && responses.some(r => r.duplicate === true && r.lead_id === first.lead_id));
    const row = capacity(first.lead_id);
    assert.deepEqual([row.policy_version, row.selected_artists, row.selected_capacity, row.minutes_per_child,
      row.children_per_artist, row.booking_minutes], ['capacity-v2.1', 2, 36, 5, 18, 90]);
    assert.equal(count('website_intake_effects'), 3);
    assert.equal(count('website_intake_capacity'), 1);
    assert.equal(count('quote_requests'), handler === quote ? 1 : 0);
    const leadRecord = saved(first.lead_id);
    assert.equal(leadRecord.intakeV2.event.street, '');
    assert.equal(leadRecord.intakeV2.event.state, '');
    assert.equal(leadRecord.systemEstimatedTotalCents, null);
    assert.equal(leadRecord.quoteClassification, 'custom-quote-required');
    assert.equal(deliveries[0].candidate.required_artist_count, 2);
    assert.ok(deliveries[0].projected && !first.delivery_verified);
    assert.equal((await post(handler, body)).status, 403);
    assert.equal((await post(handler, { ...body, children: 21, 'cf-turnstile-response': random() })).status, 409);
    assert.equal(deliveries.length, 1);
    assert.ok(!JSON.stringify([deliveries, saved(first.lead_id), first]).includes(body['cf-turnstile-response']));
  });

  test(source + ' distinguishes large, uncertain and unsupported events without inventing staffing', async t => {
    const { post, capacity, saved, deliveries } = setup(t, { legacy: true });
    for (const [changes, reason] of [
      [{ children: 257 }, 'large_event'],
      [{ countMode: 'unsure', children: null }, 'unknown_count'],
      [{ timeUnsure: true, startTime: '', endTime: '' }, 'time_unsure'],
      [{ services: ['henna', 'face-painting', 'glitter-tattoos', 'balloon-twisting'] }, 'too_many_services'],
      [{ services: ['henna', 'balloon-twisting'], allServices: 'unsure' }, 'mixed_services'],
    ]) {
      const body = { ...base(source), ...changes, coverageChoice: 'manual' };
      const receipt = await post(handler, body);
      assert.ok(receipt.persisted);
      const row = capacity(receipt.lead_id);
      assert.equal(row.participating_children, body.children);
      assert.equal(row.review_reason, reason);
      assert.equal(row.selected_artists, null);
      assert.equal(row.selected_capacity, null);
      assert.equal(saved(receipt.lead_id).intakeV2.event.children, body.children);
      const { candidate } = deliveries.at(-1);
      assert.equal(candidate.participating_children, body.children);
      assert.equal(candidate.capacity_review_reason, reason);
      assert.equal(candidate.required_artist_count, null);
      assert.equal(candidate.requested_minutes, body.timeUnsure ? null : 90);
    }
  });

  test(source + ' blocks downgrades, malformed inputs, missing challenge and origin mismatches', async t => {
    const { post, deliveries, count, env } = setup(t);
    for (const changes of [
      { intakeVersion: undefined }, { intakeVersion: 2 }, { inquiryType: undefined }, { firstName: ' ' },
      { lastName: '' }, { consent: 'true' }, { consent: false, consentAcknowledgement: true },
      { email: 'invalid' }, { email: email + '\r\nBcc: synthetic' }, { preferredContactMethod: 'text', phone: '' },
      { zip: '9988' }, { zip: '90210-1234' }, { city: '' }, { locationMode: 'full_address', street: '' },
      { locationMode: 'full_address', state: '' }, { children: 1.5 }, { eventDate: '2099-02-30' },
      { eventDate: '2001-01-01' },
      { endTime: '11:59' }, { services: ['invalid'] }, { coverageChoice: 'manual' }, { coverageChoice: undefined },
      { coverageChoice: 'limited', children: 10 }, { sourcePage: '/other/' }, { gallerySlugs: ['<script>'] },
    ]) assert.equal((await post(handler, { ...base(source), ...changes })).status, 400);
    assert.equal((await post(handler, { ...base(source), 'cf-turnstile-response': undefined })).status, 403);
    assert.equal((await post(handler, base(source), { origin: 'null' })).status, 403);
    assert.equal((await post(handler, base(source), { 'sec-fetch-site': 'cross-site' })).status, 403);
    delete env.TURNSTILE_SECRET_KEY;
    assert.equal((await post(handler, base(source))).status, 503);
    assert.equal(count('website_intake'), 0);
    assert.equal(deliveries.length, 0);
  });
}

test('all form sources require V2 and only Contact accepts a general question', async t => {
  const { post, deliveries, count, saved } = setup(t);
  for (const source of LEAD_PAGES) {
    const request = base(source);
    assert.equal((await post(lead, { ...request, intakeVersion: undefined, inquiryType: undefined })).status, 400);
    assert.equal((await post(lead, request)).status, 200);
    if (source !== '/contact/') {
      assert.equal((await post(lead, { ...base(source), inquiryType: 'general' })).status, 400);
    }
  }
  for (const path of [HIRE, '/plan-my-party/', '/contact/']) {
    assert.equal((await post(quote, { ...base(path), inquiryType: 'general' })).status, 400);
  }
  const general = { ...base('/contact/'), inquiryType: 'general', wave4: granted, specialRequests: 'A question?' };
  assert.equal((await post(lead, { ...general, specialRequests: '' })).status, 400);
  const response = await post(lead, general);
  const retry = await post(lead, { ...general, 'cf-turnstile-response': random() });
  assert.ok(response.persisted && retry.duplicate);
  assert.ok(!response.conversion_eligible && !retry.conversion_eligible && !response.conversion_permit);
  assert.equal(count('web_conversion_handoffs_v1'), 0);
  assert.equal(count('web_conversion_eligible_receipts_v1'), 0);
  assert.equal(count('website_intake_capacity'), LEAD_PAGES.size);
  assert.equal(saved(response.lead_id).intakeV2.event, undefined);
  assert.equal(saved(response.lead_id).wave4, undefined);
  const { candidate } = deliveries.at(-1);
  assert.equal(candidate.inquiry_type, 'general');
  assert.ok(candidate.owner_summary_html.includes('General question'));
  assert.ok(!candidate.owner_summary_html.includes('Street'));
  assert.equal(candidate.quote_classification, null);
  assert.equal(candidate.participating_children, null);
  assert.equal(candidate.event_zip, null);
  assert.equal(candidate.selected_capacity, null);
  assert.equal(candidate.manual_review_required, false);
  const row = rawAppend(legacyRow(candidate), candidate).values[0];
  assert.deepEqual(row.slice(42), ['2', 'general', ...Array(22).fill('')]);
  const { html } = gmailDraft(candidate, 'fallback');
  assert.ok(html.startsWith('<h2>General question</h2>') && html.includes('A question?'));
  assert.deepEqual(summaryRows(html).map(([label]) => label),
    ['Question', 'Reference', 'Source', 'Name', 'Email', 'Contact preference']);
  assert.equal(candidate.travel_note, null);
  assert.throws(() => rawAppend(row.slice(0, 42), { ...candidate, participating_children: 20 }));
});

test('receiver keeps V1 positional mappings, blank AQ–BN and an escaped fallback before and after upgrade', async t => {
  const { post, env, deliveries, sql } = setup(t, { upgraded: false });
  delete env.HFLA_INTAKE_V2_ENABLED;
  const notes = '<b>Fixture</b> & "quoted"';
  for (const [handler, fields] of [
    [quote, { source_page: '/plan-my-party/', firstName: 'Fixture', specialRequests: notes,
      services: ['face-painting', 'face-gems'], consentAcknowledgement: true }],
    [lead, { source_page: '/contact/', first_name: 'Fixture', message: notes, consent_to_contact: true }],
  ]) {
    if (handler === lead) sql.exec(upgrade);
    const input = { ...fields, email, quoteRequestIdempotencyKey: 'qrq_' + random() };
    const receipt = await post(handler, input);
    assert.ok(receipt.persisted && (await post(handler, input)).duplicate);
    const { candidate } = deliveries.at(-1);
    assert.equal(Object.hasOwn(candidate, 'intake_version'), false);
    assert.equal(Object.hasOwn(candidate, 'owner_summary_html'), false);
    const prior = legacyRow(candidate);
    assert.equal(legacyColumns.length, 42);
    assert.equal(legacyColumns[1], 'lead_id');
    assert.equal(legacyColumns[41], 'event_venue_or_address');
    assert.equal(prior[1], receipt.lead_id);
    assert.equal(prior[1], candidate.website_lead_id);
    assert.equal(prior[12], candidate.services_requested.join(', '));
    assert.equal(prior[14], candidate.notes);
    assert.ok(prior[14].includes(notes));
    assert.equal(prior[24], prior[14]);
    assert.equal(prior[36], candidate.manual_review_reasons.join(', '));
    assert.ok(prior[37].startsWith('Lead ' + receipt.lead_id + ' | '));
    assert.deepEqual(rawAppend(prior, candidate), {
      valueInputOption: 'RAW', values: [[...prior, ...Array(24).fill('')]],
    });
    const { html, replyTo } = gmailDraft(candidate, 'fallback');
    assert.equal(replyTo, email);
    assert.ok(html.startsWith('<h2>Website inquiry</h2>') && html.includes(receipt.lead_id));
    assert.ok(html.includes('&lt;b&gt;Fixture&lt;/b&gt; &amp; &quot;quoted&quot;') && !html.includes('<b>'));
    assert.ok(!html.includes('Recommended staffing'));
    for (const changes of [{ intake_version: '3' }, { inquiry_type: 'quote' }, { owner_summary_html: '<b>unsafe</b>' }]) {
      assert.throws(() => rawAppend(prior, { ...candidate, ...changes }));
      assert.throws(() => gmailDraft({ ...candidate, ...changes }, 'fallback'));
    }
  }
  assert.equal(deliveries.length, 2);
});

test('escaped owner summary and complete RAW AQ–BN extension preserve the original 42 columns and leading zero', async t => {
  const { post, saved, capacity, deliveries } = setup(t);
  const body = { ...base('/contact/'), locationMode: 'full_address', street: 'One & Two', state: 'CA',
    zip: '01234', venueName: '=1+1', selectedPackage: 'Family & friends', countMode: 'approximate',
    specialRequests: '<b> & "quoted" \'notes\'</b>', gallerySlugs: undefined,
    lookbook_inspirations: [{ public_look_slug: 'festival-stars', private_note: 'never forward' }],
    wave4: { ...granted, latest: { at: Date.now(), params: { gclid: 'id_should_stay_private' } } },
  };
  const result = await post(lead, body);
  const { candidate } = deliveries[0];
  const prior = legacyRow(candidate);
  assert.equal(prior[1], result.lead_id);
  const append = rawAppend(prior, candidate);
  assert.deepEqual(CAPACITY_COLUMNS, Object.values(positions));
  assert.equal(new Set(CAPACITY_COLUMNS).size, 24);
  assert.equal(append.valueInputOption, 'RAW');
  assert.equal(append.values[0].length, 66);
  assert.deepEqual(append.values[0].slice(0, 42), prior);
  assert.deepEqual(append.values[0].slice(42), [
    '2', 'quote', 'full_address', 'One & Two', 'CA', '01234', '=1+1', '13:30', false,
    'approximate', 19, 'yes', 'multi_skill', 'capacity-v2.1', 90, 90, 5, 18, 'recommended', 36,
    true, '', 2, '13:30',
  ]);
  assert.equal(candidate.exact_child_count, 'Not provided');
  assert.equal(candidate.child_count_confidence, 'estimated_bucket');
  assert.equal(candidate.selected_package, body.selectedPackage);
  assert.deepEqual(candidate.gallery_slugs, ['festival-stars']);
  const draft = gmailDraft(candidate, 'fallback');
  assert.equal(draft.replyTo, email);
  assert.equal(draft.html, candidate.owner_summary_html);
  const rows = summaryRows(draft.html);
  assert.deepEqual(rows.slice(0, 7), [
    ['Customer request', 'birthday party · 2099-03-16'],
    ['Requested window', '12:00 to 13:30 PT (90 min)'],
    ['Participating children', 'About 19'],
    ['Services', 'face painting, face gems'],
    ['Package interest', 'Family &amp; friends'],
    ['Gallery choices', 'festival-stars'],
    ['Event location', '=1+1, One &amp; Two, Fixture, CA, 01234'],
  ]);
  assert.deepEqual(rows.slice(8, 15), [
    ['Option to quote', 'Serve everyone · 2 artists × 90 min · ends 13:30 PT · capacity 36'],
    ['Unselected alternative', 'Limited coverage · 1 artist × 90 min · ends 13:30 PT · capacity 18'],
    ['Unselected alternative', 'Flexible end · 1 artist × 120 min · ends 14:00 PT · capacity 24'],
    ['Travel fee', 'ZIP 01234 alone is enough to calculate any travel fee.'],
    ['Regional review', 'Check the service area and availability.'],
    ['Planner assumptions', 'Estimates only. Confirm staffing and availability.'],
    ['Estimated pace', '5 min per child'],
  ]);
  assert.equal(gmailDraft({ ...candidate, email: email + '\r\nBcc: invalid' }, 'fallback').replyTo, 'fallback');
  assert.ok(draft.html.includes('One &amp; Two') && draft.html.includes('&lt;b&gt; &amp; &quot;quoted&quot; &#39;notes&#39;&lt;/b&gt;'));
  assert.ok(!draft.html.includes('<b>') && !draft.html.includes('$'));
  assert.ok(!JSON.stringify(candidate).includes('id_should_stay_private'));
  assert.ok(!JSON.stringify([candidate, saved(result.lead_id)]).includes('never forward'));
  const minimal = JSON.stringify(capacity(result.lead_id));
  for (const value of [body.street, body.venueName, body.zip, body.email, body.specialRequests]) {
    assert.ok(!minimal.includes(value));
  }
  assert.throws(() => rawAppend(prior.slice(1), candidate));
  assert.throws(() => rawAppend(prior, { ...candidate, website_lead_id: random() }));
});

test('travel needs only a five-digit ZIP, with no inferred price, distance or territory change', () => {
  for (const zip of ['90001', '01234']) {
    const alone = deriveTravel(null, false, false, zip);
    assert.deepEqual(alone, {
      source: 'event_zip', note: 'ZIP ' + zip + ' alone is enough to calculate any travel fee.',
      feeCents: null, zone: 'unknown',
    });
    assert.deepEqual(deriveTravel(null, false, true, zip), alone);
    assert.deepEqual(deriveTravel(null, true, true, zip), alone);
    for (const miles of [0, 20, 21, 40, 41, 60, 61]) {
      const withZip = deriveTravel(miles, false, false, zip);
      const legacy = deriveTravel(miles, true, true);
      assert.deepEqual([withZip.feeCents, withZip.zone], [legacy.feeCents, legacy.zone]);
    }
  }
  for (const zip of [null, undefined, '00000', '1234', '123456', '1234a', 90001]) {
    const travel = deriveTravel(null, false, false, zip);
    assert.equal(travel.source, 'not_enough_data');
    assert.doesNotMatch(travel.note, /address|street|city/i);
  }
});

test('travel instructions agree across saved quotes, owner summaries and RAW columns, including older V2 receipts', async t => {
  const { post, deliveries, saved } = setup(t);
  for (const [zip, state, review] of [['90001', '', false], ['90001', 'CA', false],
    ['90001', 'NV', true], ['01234', '', true]]) {
    const body = { ...base('/plan-my-party/'), zip,
      ...(state ? { locationMode: 'full_address', street: '1 Example', state } : {}) };
    const result = await post(quote, body);
    assert.ok(result.persisted);
    const receipt = saved(result.lead_id);
    const { candidate } = deliveries.at(-1);
    const row = rawAppend(legacyRow(candidate), candidate).values[0];
    const note = 'ZIP ' + zip + ' alone is enough to calculate any travel fee.';
    assert.deepEqual([receipt.travelSource, receipt.travelNote], ['event_zip', note]);
    assert.deepEqual([row[30], row[32], row[47], row[62]], ['event_zip', note, zip, review]);
    assert.equal(candidate.travel_review, review);
    assert.equal(candidate.manual_review_reasons.includes('travel_review'), review);
    assert.equal(candidate.travel_fee_estimate_cents, null);
    assert.equal(candidate.travel_miles, null);
    const { html } = gmailDraft(candidate, 'fallback');
    assert.ok(html.includes(note));
    assert.equal(html.includes('Regional review'), review);
    assert.equal(html.includes('1 Example'), Boolean(state));
    assert.doesNotMatch(html, /Stale value|Stale state|address needed/i);
    const old = { ...receipt, travelSource: 'city_estimate', travelNote: 'Obsolete instructions' };
    const repaired = makeCandidate(old);
    assert.equal(repaired.travel_note, note);
    assert.equal(gmailDraft(repaired, 'fallback').html, html);
    assert.equal(old.travelNote, 'Obsolete instructions');
  }
});

test('manual review and unknown counts never invent staffing, end times or participant totals', async t => {
  const { post, deliveries } = setup(t);
  for (const [patch, reason] of [
    [{ countMode: 'unsure', children: 99 }, 'Confirm the number of participating children.'],
    [{ timeUnsure: true, startTime: '', endTime: '' }, 'Confirm the service times.'],
    [{ services: ['not-sure'] }, 'Confirm the requested services.'],
    [{ services: ['face-painting', 'balloon-twisting'], allServices: 'no' }, 'Confirm which activities each child will try.'],
  ]) {
    const result = await post(lead, { ...base('/contact/'), ...patch, coverageChoice: 'manual' });
    assert.ok(result.persisted);
    const { candidate } = deliveries.at(-1);
    const { html } = gmailDraft(candidate, 'fallback');
    const rows = Object.fromEntries(summaryRows(html));
    assert.equal(rows['Manual review'], reason);
    assert.equal(rows['Option to quote'], 'Custom staffing review');
    assert.equal(rows['Participating children'], patch.countMode ? 'Unknown' : '19');
    if (patch.timeUnsure) assert.equal(rows['Requested window'], 'Timing to be confirmed');
    assert.doesNotMatch(html, /99 children|Selected minutes|Selected artists|Unselected alternative|Estimated pace|capacity |null/);
    assert.equal(candidate.required_artist_count, null);
    assert.equal(candidate.selected_capacity, null);
    assert.equal(candidate.selected_end_time, null);
  }
});

test('legacy and native uncertain times stay tentative without inventing missing times or duration', async t => {
  const { post, deliveries } = setup(t);
  for (const native of [false, true]) {
    for (const [startTime, endTime] of [['12:00', '13:30'], ['12:00', ''], ['', '13:30'], ['', '']]) {
      const body = { ...base(native ? '/contact/' : '/plan-my-party/'), timeUnsure: true, startTime, endTime };
      delete body.quotePolicy;
      if (native) {
        delete body.coverageChoice;
        delete body.quoteRequestIdempotencyKey;
      } else body.coverageChoice = 'manual';
      const result = native ? await post(lead, nativeFields(body)) : await post(quote, body);
      assert.equal(result.status, 200);
      const { candidate } = deliveries.at(-1);
      const { html } = gmailDraft(candidate, 'fallback');
      const rows = summaryRows(html);
      assert.deepEqual(rows[1], ['Requested window', 'Timing to be confirmed']);
      assert.deepEqual(rows.filter(([label]) => label.startsWith('Tentative')), [
        ...(startTime ? [['Tentative start', '12:00 PT']] : []),
        ...(endTime ? [['Tentative end', '13:30 PT']] : []),
      ]);
      assert.deepEqual(html.match(/\d\d:\d\d/g) ?? [], [startTime, endTime].filter(Boolean));
      assert.doesNotMatch(html, /\d+ min|Selected minutes|Selected end|Booking minutes/);
      for (const key of ['requested_minutes', 'booking_minutes', 'selected_duration_minutes', 'selected_end_time']) {
        assert.equal(candidate[key], null);
      }
    }
  }
  assert.equal(deliveries.length, 8);
  assert.ok((await post(quote, base('/plan-my-party/'))).persisted);
  const { html } = gmailDraft(deliveries.at(-1).candidate, 'fallback');
  assert.doesNotMatch(html, /Tentative|Timing to be confirmed/);
  assert.deepEqual(summaryRows(html)[1], ['Requested window', '12:00 to 13:30 PT (90 min)']);
});

test('planner assumptions are distinct from requests, including minimum bookings and stations', async t => {
  const { post, deliveries } = setup(t);
  const services = ['face-painting', 'balloon-twisting'];
  for (const [handler, page, staffingModel, model, pace] of [
    [quote, '/plan-my-party/', 'multi_skill', 'Same artist for all services', '7 min per child'],
    [lead, '/contact/', 'dedicated_stations', 'Separate stations', '5 min per child per station'],
  ]) {
    const result = await post(handler, { ...base(page), services, staffingModel, endTime: '12:45', children: 4 });
    assert.ok(result.persisted);
    const { html } = gmailDraft(deliveries.at(-1).candidate, 'fallback');
    const rows = Object.fromEntries(summaryRows(html));
    assert.ok(html.indexOf('Planner assumptions') > html.indexOf('Option to quote'));
    assert.ok(html.indexOf('Service mix') > html.indexOf('Planner assumptions'));
    assert.equal(rows['Service mix'], 'All services per child');
    assert.equal(rows['Staffing model'], model);
    assert.equal(rows['Estimated pace'], pace);
    assert.equal(rows['Requested window'], '12:00 to 12:45 PT (45 min)');
    assert.match(rows['Option to quote'], /45 min · ends 12:45 PT · capacity \d+ · book 60 min per artist/);
    if (handler === quote) assert.doesNotMatch(html, /Unselected alternative|Flexible end/);
  }
});

test('receiver rejects ambiguous versions, malformed rows, invalid summaries and unsafe Reply-To values', async t => {
  const { post, deliveries } = setup(t);
  assert.ok((await post(quote, base('/plan-my-party/'))).persisted);
  const { candidate } = deliveries[0];
  const prior = legacyRow(candidate);
  for (const key of Object.values(positions)) {
    const partial = { ...candidate };
    delete partial[key];
    assert.throws(() => rawAppend(prior, partial));
    assert.throws(() => gmailDraft(partial, 'fallback'));
  }
  for (const changes of [{ intake_version: '3' }, { intake_version: 2 }, { intake_version: null },
    { lead_id: 'other' }, { website_lead_id: null }, { event_zip: 12345 }, { event_zip: '1234' },
    { time_unsure: 'false' }, { selected_capacity: {} }, { recommended_artists: NaN }, { inquiry_type: 'unknown' }]) {
    assert.throws(() => rawAppend(prior, { ...candidate, ...changes }));
    assert.throws(() => gmailDraft({ ...candidate, ...changes }, 'fallback'));
  }
  const sparse = prior.slice();
  delete sparse[3];
  for (const row of [null, sparse, [...prior, ''], [{}, ...prior.slice(1)]]) assert.throws(() => rawAppend(row, candidate));
  for (const owner_summary_html of [null, '', '<b>unsafe</b>',
    candidate.owner_summary_html.replace('<td>', '<td><img src=x>')]) {
    assert.throws(() => gmailDraft({ ...candidate, owner_summary_html }, 'fallback'));
  }
  assert.throws(() => gmailDraft(candidate, 'invalid\r\nheader'));
  for (const invalid of [null, '', 'invalid', email + '\n', email + '\r\nBcc: unsafe', "apostrophe'" + email]) {
    assert.equal(gmailDraft({ ...candidate, email: invalid }, 'fallback').replyTo, 'fallback');
  }
  const tagged = 'fixture%+~' + email;
  assert.equal(gmailDraft({ ...candidate, email: tagged }, 'fallback').replyTo, tagged);
});

test('recommended, limited and flexible preserve the requested window separately from chosen service and booking minutes', async t => {
  const { post, deliveries, capacity } = setup(t);
  for (const [coverageChoice, artists, served, bookingMinutes, end] of [
    ['recommended', 2, 36, 90, '13:30'], ['limited', 1, 18, 90, '13:30'], ['flexible', 1, 24, 120, '14:00'],
  ]) {
    const result = await post(quote, { ...base('/plan-my-party/'), coverageChoice });
    const row = capacity(result.lead_id);
    const { candidate } = deliveries.at(-1);
    assert.deepEqual([row.selected_artists, row.selected_capacity, row.booking_minutes, row.selected_end_time],
      [artists, served, bookingMinutes, end]);
    assert.deepEqual([candidate.required_artist_count, candidate.selected_capacity, candidate.booking_minutes,
      candidate.selected_end_time], [artists, served, bookingMinutes, end]);
    assert.equal(row.requested_end_time, '13:30');
    assert.equal(row.requested_minutes, 90);
    assert.equal(candidate.preferred_start_time, '12:00');
    assert.equal(candidate.requested_end_time, '13:30');
  }
});

test('native form uses the same checks, no invented coverage choice, no leaked field or receipt in HTML', async t => {
  const { post, deliveries, count, capacity } = setup(t);
  const raw = { ...base('/contact/') };
  delete raw.coverageChoice;
  delete raw.quoteRequestIdempotencyKey;
  const data = nativeFields(raw);
  data.delete('cf-turnstile-response');
  assert.equal((await post(lead, data)).status, 403);
  data.append('cf-turnstile-response', random());
  data.append('zip', raw.zip);
  assert.equal((await post(lead, data)).status, 400);
  data.set('zip', raw.zip);
  const result = await post(lead, data);
  assert.equal(result.status, 200);
  const { candidate } = deliveries[0];
  const row = capacity(candidate.website_lead_id);
  assert.ok(!result.html.includes(raw.email) && !result.html.includes(candidate.website_lead_id));
  assert.equal(row.coverage_choice, null);
  assert.equal(row.selected_artists, null);
  assert.equal(row.review_reason, 'coverage_not_selected');
  assert.equal(candidate.coverage_choice, null);
  const html = gmailDraft(candidate, 'fallback').html;
  assert.match(html, /No option selected. Confirm coverage/);
  assert.doesNotMatch(html, /Option to quote|Selected option/);
  data.set('cf-turnstile-response', random());
  assert.equal((await post(lead, data)).status, 200);
  assert.equal(count('website_intake'), 1);
  assert.equal(deliveries.length, 1);
});

test('consent permits exactly one successful claim for the stored V2 quote', async t => {
  const { post, env, count } = setup(t);
  const body = { ...base('/plan-my-party/'), wave4: granted };
  const response = await post(quote, body);
  assert.ok(response.conversion_eligible && response.conversion_permit);
  const replay = await post(quote, { ...body, 'cf-turnstile-response': random() });
  assert.ok(replay.duplicate && !replay.conversion_permit);
  const claim = async () => (await receiveConversion(new Request(origin + '/api/conversion-handoff', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ lead_id: response.lead_id, conversion_permit: response.conversion_permit }),
  }), env)).json();
  assert.equal((await claim()).accepted, true);
  assert.equal((await claim()).accepted, false);
  const declined = await post(quote, base('/plan-my-party/'));
  assert.ok(declined.persisted && !declined.conversion_eligible && !declined.conversion_permit);
  assert.equal(count('web_conversion_handoffs_v1'), 1);
});

test('callback evidence remains independent of transport acceptance and replays do not duplicate effects', async t => {
  const { env, post, sql, deliveries, count } = setup(t);
  Object.assign(env, {
    PHASE2A_DISPATCH_ENABLED: 'native', MAKE_WEBHOOK_API_KEY: random(), MAKE_CALLBACK_API_KEY: random(),
    MAKE_CALLBACK_PROOF_KEY: random(),
    QUOTE_REQUEST_MAKE_WEBHOOK_URL: new URL('/' + random(), 'https://' + ['hook', 'us1', 'make', 'com'].join('.')).href,
  });
  const request = base('/plan-my-party/');
  const result = await post(quote, request);
  assert.ok(result.persisted && !result.delivery_verified && !result.notification_ack && !result.sheet_ack);
  const { candidate } = deliveries[0];
  const callback = body => confirm({ env, request: new Request(origin + '/api/intake/confirm-effect', {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-HFLA-Callback-Key': env.MAKE_CALLBACK_API_KEY },
    body: JSON.stringify(body),
  }) });
  const evidence = () => (random() + random()).replaceAll('-', '');
  for (const [provider, effect, proof] of [
    ['sheets', 'sheetWritten', candidate.sheet_callback_proof],
    ['gmail', 'ownerNotificationSent', candidate.owner_callback_proof],
  ]) {
    const body = { website_lead_id: result.lead_id, provider, effect, proof, evidence_sha256: evidence() };
    assert.equal((await callback(body)).status, 204);
    assert.equal((await callback(body)).status, 204);
    assert.equal((await callback({ ...body, evidence_sha256: evidence() })).status, 409);
  }
  const replay = await post(quote, { ...request, 'cf-turnstile-response': random() });
  assert.ok(replay.duplicate && replay.notification_ack && replay.sheet_ack && !replay.delivery_verified);
  assert.equal(count('website_intake_evidence'), 2);
  assert.deepEqual(Object.values(sql.prepare('SELECT owner_notification_sent, sheet_written FROM quote_requests').get()), [1, 1]);
  assert.equal(deliveries.length, 1);
});

// The two clients use the same endpoints. Test legacy input with no policy stamp
// and current stamped input on both sides of the temporary recovery release.
for (const [flow, handler] of [['guided',quote],['single page',lead]]) {
  test(flow+' keeps the actual legacy extension and never adds one to a current request',async t=>{
    const {post,capacity,deliveries,count}=setup(t);
    for(const endTime of ['12:30','13:00']) {
      const legacy={...base('/plan-my-party/'),children:8,endTime,coverageChoice:'flexible'};
      delete legacy.quotePolicy;
      const result=await post(handler,legacy);
      assert.ok(result.persisted && !result.duplicate);
      const row=capacity(result.lead_id);
      assert.equal(row.policy_version,'capacity-v2.0');
      assert.equal(row.booking_minutes,90);
      assert.equal(row.selected_minutes,90);
      assert.equal(row.selected_end_time,'13:30');
      const legacySummary = Object.fromEntries(summaryRows(gmailDraft(deliveries.at(-1).candidate, 'fallback').html));
      assert.match(legacySummary['Option to quote'], /Flexible end · 1 artist × 90 min · ends 13:30 PT · capacity 18/);
      assert.ok(legacySummary['Requested window'].includes('12:00 to ' + endTime));
      const dup=await post(handler,{...legacy,'cf-turnstile-response':random()});
      assert.ok(dup.duplicate && dup.lead_id===result.lead_id);
      const fresh={...base('/plan-my-party/'),children:endTime==='12:30'?4:8,endTime};
      const sent=await post(handler,fresh);
      assert.ok(sent.persisted);
      const saved=capacity(sent.lead_id);
      assert.equal(saved.policy_version,'capacity-v2.1');
      assert.equal(saved.booking_minutes,60);
      assert.equal(saved.selected_end_time,endTime);
      assert.equal((await post(handler,{...fresh,quoteRequestIdempotencyKey:'qrq_'+random(),coverageChoice:'flexible'})).status,400);
    }
    assert.equal(count('website_intake'),4);
    assert.equal(deliveries.length,4);
  });
  test(flow+' rejects unknown policies, legacy multi selections, invalid slots and forged extensions',async t=>{
    const {post,verified,count,deliveries}=setup(t);
    const b={...base('/plan-my-party/'),endTime:'13:00',children:8};
    const old={...b};delete old.quotePolicy;
    const mixed={...old,children:30,coverageChoices:['recommended','limited']};delete mixed.coverageChoice;
    for(const input of [{...b,quotePolicy:'capacity-v2.0'},{...b,quotePolicy:null},{...b,quotePolicy:'future'},
        mixed,{...old,startTime:'12:15'},{...old,endTime:'13:15'},{...old,coverageChoice:'limited'},
        {...old,coverageChoice:'flexible',startTime:'22:30',endTime:'23:30'}]){
      assert.equal((await post(handler,input)).status,400);
    }
    assert.equal(count('website_intake'),0);
    assert.equal(verified.size,0);
    assert.equal(deliveries.length,0);
  });
}
test('the quote upgrade preserves all existing capacity fields and receipt identity and accepts legacy and future records', async t => {
  const {sql, post, count, deliveries} = setup(t, {upgraded:false});
  sql.exec(capacityV20);
  // Old schema fails closed on a new one hour request, with no downstream effects.
  const body = {...base('/plan-my-party/'), endTime:'13:00'};
  assert.equal((await post(quote, body)).status, 503);
  assert.equal(count('website_intake'), 0);
  assert.equal(deliveries.length, 0);
  // Keep a real intake parent and a representative historical projection.
  const stored = await post(lead, {...base('/contact/'), inquiryType:'general', specialRequests:'Example question'});
  assert.ok(stored.persisted);
  const insert = sql.prepare("INSERT INTO website_intake_capacity VALUES (?, 'capacity-v2.0','zip_only',0,0,'12:00','13:00','exact',10,'yes','multi_skill',60,90,5,12,1,'recommended',1,60,12,'13:00',NULL,'[]')");
  insert.run(stored.lead_id);
  const prior = sql.prepare('SELECT rowid, * FROM website_intake_capacity').all();
  const receipts = sql.prepare('SELECT * FROM website_intake').all();
  sql.exec('BEGIN;\n' + quoteUpgrade + '\nCOMMIT;');
  assert.deepEqual(sql.prepare('SELECT * FROM website_intake').all(), receipts);
  assert.deepEqual(sql.prepare('SELECT rowid, * FROM website_intake_capacity').all().map(r=>({...r})),
    prior.map(r => ({ ...r,coverage_choices_json:null })));
  assert.throws(()=>sql.exec('UPDATE website_intake_capacity SET booking_minutes=60'), /CHECK constraint/);
  const upgraded = await post(quote,{...body,'cf-turnstile-response': random()});
  assert.ok(upgraded.persisted);
  assert.equal(count('website_intake_capacity'), 2);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.throws(()=>sql.exec('BEGIN;\n'+quoteUpgrade+'\nCOMMIT;'), /CHECK constraint/);
  sql.exec('ROLLBACK');
  assert.equal(count('website_intake_capacity'), 2);
});

test('new capacity migration stops on an unknown dependency before removing any object', async t => {
  const {sql} = setup(t,{upgraded:false});
  sql.exec(capacityV20);
  sql.exec('CREATE INDEX independent_lookup ON website_intake_capacity(requested_minutes)');
  const schema = () => sql.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
  const before = schema();
  assert.throws(()=>sql.exec('BEGIN;\n'+quoteUpgrade+'\nCOMMIT;'),/CHECK constraint/);
  sql.exec('ROLLBACK');
  assert.deepEqual(schema(),before);
  sql.exec('DROP INDEX independent_lookup');
  sql.exec('CREATE TABLE dependent_quote (id TEXT REFERENCES "website_intake_capacity"(website_lead_id))');
  const withDependent = schema();
  assert.throws(()=>sql.exec('BEGIN;\n'+quoteUpgrade+'\nCOMMIT;'),/CHECK constraint/);
  sql.exec('ROLLBACK');
  assert.deepEqual(schema(),withDependent);
});

for (const handler of [quote,lead]) {
  const channel = handler===quote?'guided':'single page';
  test(channel+' accepts each nonempty quote subset and dispatches one faithful receipt on retry', async t => {
    const {post,deliveries,count,capacity,saved,sql} = setup(t);
    const names=['recommended','limited','flexible'];
    for(let mask=1;mask<8;mask++){
      const wanted=names.filter((_,n)=>mask&(1<<n));
      const body={...base('/plan-my-party/'), children:30, startTime:'08:15', endTime:'09:15',
        specialRequests:'Keep_this-note intact', bookingMinutes:990, selectedCapacity:999 };
      const multi=wanted.length>1;
      if(multi){delete body.coverageChoice;body.coverageChoices=[...wanted].reverse();}
      else body.coverageChoice=wanted[0];
      const results=await Promise.all([body,{...body,'cf-turnstile-response':random()}].map(b=>post(handler,b)));
      const first=results.find(r=>r.persisted && r.duplicate===false);
      assert.ok(first && results.some(r=>r.duplicate && r.lead_id===first.lead_id));
      const c=capacity(first.lead_id), receipt=saved(first.lead_id);
      const {candidate,projected}=deliveries.at(-1);
      assert.equal(count('website_intake'),mask);
      assert.equal(count('website_intake_capacity'),mask);
      assert.equal(deliveries.length,mask);
      assert.equal(projected,true);
      assert.equal(c.requested_end_time,'09:15');
      assert.equal(c.requested_minutes,60);
      assert.equal(c.booking_minutes,mask===4?90:60);
      assert.equal(candidate.booking_minutes,c.booking_minutes);
      assert.equal(receipt.manualReviewReasons.includes('duration_below_minimum'),false);
      assert.equal(receipt.manualReviewReasons.includes('coverage_not_selected'),false);
      assert.equal(receipt.manualReviewReasons.includes('quote_alternatives'),multi);
      assert.equal(candidate.notes.includes('Keep_this-note intact'),true);
      assert.equal(candidate.coverage_choice,wanted.join(', '));
      const row=rawAppend(legacyRow(candidate),candidate).values[0];
      assert.equal(row.length,66);
      assert.equal(row[60],wanted.join(', '));
      const draft = gmailDraft(candidate, 'fallback');
      assert.equal(draft.replyTo, email);
      const rows = summaryRows(draft.html);
      const options = {
        recommended: 'Serve everyone · 3 artists × 60 min · ends 09:15 PT · capacity 36',
        limited: 'Limited coverage · 1 artist × 60 min · ends 09:15 PT · capacity 12',
        flexible: 'Flexible end · 2 artists × 90 min · ends 09:45 PT · capacity 36',
      };
      assert.deepEqual(rows[1], ['Requested window', '08:15 to 09:15 PT (60 min)']);
      const requested = rows.filter(([label]) => /^Selected option|^Option to quote/.test(label));
      assert.deepEqual(requested, wanted.map((id, n) => [
        multi ? 'Selected option ' + (n + 1) : 'Option to quote', options[id],
      ]));
      assert.deepEqual(rows.filter(([label]) => label === 'Unselected alternative'),
        names.filter(id => !wanted.includes(id)).map(id => ['Unselected alternative', options[id]]));
      assert.equal(draft.html.includes('Quote each option separately'), multi);
      assert.doesNotMatch(draft.html, /Selected artists|Selected minutes|Selected end|Booking minutes|Recommended artists/);
      if(multi){
        assert.deepEqual(receipt.intakeV2.coverageChoices,wanted);
        assert.deepEqual(JSON.parse(c.coverage_choices_json),wanted);
        assert.equal(c.review_reason,'quote_alternatives');
        assert.equal(receipt.intakeV2.coverageChoice,null);
        assert.equal(receipt.requiredArtistCount,null);
        assert.equal(receipt.serviceWindowMinutes,60);
        for(const key of ['coverage_choice','selected_artists','selected_minutes','selected_capacity','selected_end_time'])assert.equal(c[key],null);
        for (const key of ['required_artist_count','selected_capacity','selected_end_time']) assert.equal(candidate[key],null);
      } else {
        assert.equal(receipt.intakeV2.coverageChoice,wanted[0]);
        assert.equal(c.coverage_choices_json,null);
        assert.equal(c.selected_artists,({recommended:3,limited:1,flexible:2})[wanted[0]]);
        assert.equal(c.selected_end_time,mask===4?'09:45':'09:15');
      }
    }
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
  });

  test(channel+' rejects forged, missing, stale, duplicate, invalid and hidden coverage before dispatch', async t => {
    const {post,count,deliveries,verified}=setup(t);
    const body={...base('/plan-my-party/'),children:30,endTime:'13:00'};
    delete body.coverageChoice;
    for(const patch of [
      {},{coverageChoices:null},{coverageChoices:'recommended'},{coverageChoices:[]},
      {coverageChoices:['recommended']},{coverageChoices:['recommended','limited'],coverageChoice:'recommended'},
      {coverageChoices:['recommended','recommended']},{coverageChoices:['limited','manual']},
      {coverageChoices:['recommended',{}]},{coverageChoices:['flexible','other']},
      {coverageChoices:['recommended','limited'], children:8},
      {coverageChoices:['recommended','flexible'],children:3,endTime:'12:45'},
      {coverageChoice:'flexible', children:3, endTime:'12:45'},
      {coverageChoices:['limited','flexible'],timeUnsure:true},
      {coverageChoices:['limited','flexible'],source_page:handler===quote?HIRE:'/contact/'},
    ]){
      assert.equal((await post(handler,{...body,...patch})).status,400);
    }
    assert.equal(verified.size,0);
    assert.equal(count('website_intake'),0);
    assert.equal(count('website_intake_capacity'),0);
    assert.equal(deliveries.length,0);
  });
}
