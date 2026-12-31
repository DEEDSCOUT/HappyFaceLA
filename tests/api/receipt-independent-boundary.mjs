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
for (const [route,handler,source] of routes) {
  for (const key of ['lookbook_inspirations','gallerySlugs']) {
    for (const mode of ['add','remove']) {
      test(route + ' same gallery selection with nested attribution-only change ' + key + ' '+mode,async t=>{
        const data={...body(source),[key]:[{public_look_slug:'festival-stars'}]};
        const changed=structuredClone(data);
        changed[key][0].extra = nested(other);
        const [before,after]=mode==='add'?[data,changed]:[changed,data];
        const result=await fixture(t,route,handler)(before,{replayData:after});
        assert.deepEqual(result.quote.intakeV2.gallerySlugs,['festival-stars']);
      });
    }
  }
  for (const [testName,label,extra] of [
     ['normal control',other,nested(other)],
     ['deep',other,Array.from({length:32}).reduce(child=>({nested:child}),nested(other))],
     ['path over budget',other,{['nested.'.repeat(28)+'fbclid']:other}],
     ['ordinary mixed caps','LosAngeles',compound('LosAngeles')],
     ['ordinary uppercase','BIRTHDAY-PARTY',compound('BIRTHDAY-PARTY')],
     ['ordinary initials','LA-Festival',compound('LA-Festival')],
     ['ordinary reviewer control','Birthday-Party',compound('Birthday-Party')]
  ]) test(route+' '+testName,async t=>{
    const data={...body(source),extra,specialRequests:'Please quote $420 for '+label+' on Sunday.', city:label==='LosAngeles' ? label : 'Fixture', preferredContactMethod:'text',phone:'3105550124',email:'test-other@example.test'};
    const result=await fixture(t,route,handler)(data);
    const {quote,receipt,handoff}=result;
    assert.equal(quote.phone,data.phone);
    assert.equal(quote.email,data.email);
    assert.equal(quote.preferredContactMethod,data.preferredContactMethod);
    assert.equal(quote.notes,handoff.notes);
    assert.equal(receipt.conversion_eligible,false);
    console.log(route,testName,JSON.stringify({expectedKept:testName.startsWith('ordinary'),kept:quote.notes===data.specialRequests,cityKept:quote.eventCity===data.city,notes:quote.notes}));
  });
}

// Same disclosure and ordinary-language examples as the original 22 checks.
// Make the printed observations enforceable without touching the original cases.
for (const [route, handler, source] of routes) {
  const cases = [
    ['normal control',other,nested(other)],
    ['deep',other,Array.from({length:32}).reduce(child=>({nested:child}),nested(other))],
    ['path over budget',other,{['nested.'.repeat(28)+'fbclid']:other}],
    ['ordinary mixed caps','LosAngeles',compound('LosAngeles')],
    ['ordinary uppercase','BIRTHDAY-PARTY',compound('BIRTHDAY-PARTY')],
    ['ordinary initials','LA-Festival',compound('LA-Festival')],
    ['ordinary reviewer control','Birthday-Party',compound('Birthday-Party')]
  ];
  for (const [name,label,extra] of cases) {
    test(route+' explicit assertion '+name, async t => {
      const data = { ...body(source), extra,
        specialRequests:'Please quote $420 for '+label+' on Sunday.',
        city:label==='LosAngeles' ? label : 'Fixture',
        preferredContactMethod:'text',phone:'3105550124',email:'test-other@example.test' };
      const {quote,receipt,handoff,records,capture,audit,logs} = await fixture(t,route,handler)(data);
      assert.equal(receipt.conversion_eligible,false);
      assert.equal(receipt.conversion_permit,undefined);
      assert.equal(records.web_conversion_handoffs_v1.length,0);
      assert.equal(quote.phone,data.phone);
      assert.equal(quote.email,data.email);
      assert.equal(quote.preferredContactMethod,data.preferredContactMethod);
      assert.equal(handoff.phone,data.phone);
      assert.equal(handoff.email,data.email);
      assert.equal(handoff.preferred_contact_method,data.preferredContactMethod);
      if (name.startsWith('ordinary')) {
        assert.deepEqual(
          [quote.notes,handoff.notes,quote.eventCity,quote.intakeV2.event.city,handoff.event_city],
          [data.specialRequests,data.specialRequests,data.city,data.city,data.city]
        );
      } else {
        // The intentional synthetic email mirrors the marker in lowercase.
        // Check the notes separately from contact destinations.
        const copied = value => String(value??'').toLowerCase().includes(label.toLowerCase());
        const stored = JSON.parse(records.website_intake[0].canonical_payload_json);
        assert.deepEqual([stored.notes,quote.notes,handoff.notes].map(copied),[false,false,false]);
        for (const note of [stored.notes,quote.notes,handoff.notes]) {
          assert.ok(note.startsWith('Please quote $420 for ') && note.endsWith(' on Sunday.'));
        }
        assert.ok(!copied(JSON.stringify({capture,audit,logs})));
      }
    });
  }
}
