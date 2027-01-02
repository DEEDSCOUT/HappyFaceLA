// Synthetic fixtures only. Exercise the stored receipt and the independent
// SQLite sidecar. A failed assertion must never print a row or match digest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { exportOfflineConversion } from '../../scripts/private-offline-conversions.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { validIntakeEmail, validIntakePhone } from '../../src/lib/forms/contact-syntax.ts';
import { buildLeadAttributionRecord, persistLeadAttributionRecord } from '../../src/lib/outcome-measurement/attribution-store.ts';
import { attributionFields, TOUCH_TTL_MS } from '../../src/lib/outcome-measurement/submission-attribution.ts';
import { evaluateOfflineConversionOutboxEvent, queueOfflineConversionOutboxEvent, selectedClickId }
  from '../../src/lib/quote-request/offline-conversion-outbox.ts';
import { syntheticGrant as grant } from '../wave4-server-fixtures.mjs';

const day = 86_400_000;
const iso = ms => new Date(ms).toISOString();
const base = Date.parse('2026-11-15T01:00:00Z');
const pair = { gclid: 'TEST-GoogleClick', gbraid: 'TEST-GoogleBraid' };
const web = { wbraid: 'TEST-WebBraid' };
const sha = text => createHash('sha256').update(text).digest('hex');
const ddl = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');
const enabled = { GOOGLE_ADS_OFFLINE_OUTBOX_ENABLED: 'true' };
const qualified = { qualifiedStatus: 'qualified' };
const complete = { ...grant, ad_personalization: 'granted' };
const destination = { mode: 'enhanced', supportsBraid: true };
const clickOnly = { mode: 'click', supportsBraid: true };
const gmail = name => name + '@' + 'gmail.com';

function sample(params = pair, at = base, consent = grant) {
  return {
    leadId: crypto.randomUUID(), createdAt: iso(at + 1000), sourcePage: '/contact/', endpoint: 'lead-adapter',
    consentAcknowledgement: true, duplicateOfLeadId: null, isInternalTest: false,
    email: 'fixture@example.test', phone: '(213) 555-0142',
    sourceConfidence: params.gclid ? 'gclid' : params.gbraid ? 'gbraid' : 'wbraid',
    ...attributionFields({ consent, first: null, latest: { at, params: { ...params } } }),
  };
}

function manifest(t) {
  const root = resolve('.astro');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'offline-test-'));
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  return dir;
}

function stores(t) {
  const core = createDb(), side = createDb();
  t.after(() => { core.sql.close(); side.sql.close(); });
  side.sql.exec(ddl('0006_outcome_measurement_sidecar'));
  return { AVAILABILITY_D1: core, OUTCOME_MEASUREMENT_D1: side };
}

function request(t, env, id, time, now = time + 1000) {
  const outcome = {
    website_lead_id: id, event_name: 'qualified_lead', first_qualified_at: iso(time),
    verified: true, is_internal_test: false, duplicate_of_lead_id: null, refunded: false, invalidated: false,
  };
  const currentAuthorization = async website_lead_id => ({
    website_lead_id, purpose: 'measurement', globalPrivacyControl: false, expiresAt: now + 100 * day, consent: complete,
  });
  return { env, outcome, destination, currentAuthorization, manifestDirectory: manifest(t), clock: () => now };
}

async function fixture(t, { receipt = sample(), side = {}, omit = false, time, now, route = '/api/lead' } = {}) {
  const env = stores(t);
  const { leadId: id, sourcePage, createdAt, gclid, gbraid, wbraid } = receipt;
  env.AVAILABILITY_D1.sql.prepare(`INSERT INTO website_intake
    (website_lead_id, route, source_page, received_at, idempotency_key, key_kind, request_fingerprint,
     canonical_payload_json, dispatch_state, dispatch_updated_at)
    VALUES (?, ?, ?, ?, ?, 'client', ?, ?, 'disabled', ?)`)
    .run(id, route, sourcePage, createdAt, crypto.randomUUID(), sha(id), JSON.stringify(receipt), createdAt);
  const insert = async extra => {
    const record = await buildLeadAttributionRecord({
      source_system: 'HFLA_WEB_LEAD', source_lead_id: id, submitted_at: createdAt,
      source_page: sourcePage, gclid, gbraid, wbraid, ...extra,
    }, createdAt);
    await persistLeadAttributionRecord(env.OUTCOME_MEASUREMENT_D1, record);
  };
  if (!omit) await insert(side);
  return { args: request(t, env, id, time ?? Date.parse(createdAt) + day, now), insert };
}

function booking(args, when, cents = 12345) {
  const { first_qualified_at, ...evidence } = args.outcome;
  return { ...args, outcome: { ...evidence, event_name: 'booked_event', booking_committed_at: iso(when),
    contracted_service_value_cents: cents, currency_code: 'USD', excludes_tax_and_tips: true } };
}

async function projected(args) {
  const result = await exportOfflineConversion(args);
  assert.ok(result.exported, result.reason);
  return result.row;
}

async function suppressed(args, reason) {
  const result = await exportOfflineConversion(args);
  assert.ok(result.exported === false && !('row' in result), 'Expected a suppressed conversion');
  assert.equal(result.reason, reason);
  assert.deepEqual(Object.keys(result).sort(), ['exported', 'reason']);
}

for (const [name, params] of [
  ['gclid', { gclid: pair.gclid }], ['gbraid', { gbraid: pair.gbraid }], ['wbraid', web], ['pair', pair],
]) {
  test(name + ' survives only as one consented latest touch', async t => {
    const receipt = sample(params);
    const { args } = await fixture(t, { receipt });
    assert.ok(evaluateOfflineConversionOutboxEvent(receipt, 'qualified_lead', qualified).eligible);
    const db = { prepare() { return { bind: () => ({ run: async () => ({ success: true, meta: { changes: 1 } }) }) }; } };
    const result = await queueOfflineConversionOutboxEvent(db, receipt, 'qualified_lead', qualified, enabled);
    assert.equal(result.queued, name !== 'pair');
    if (name === 'pair') assert.equal(result.reason, 'paired_ids_require_private_export');
    if (name !== 'gclid') await suppressed({ ...args, destination: { ...destination, supportsBraid: false } }, 'braid_unsupported');
    const row = await projected(args);
    for (const key of ['gclid', 'gbraid', 'wbraid']) assert.ok(row[key] === (params[key] ?? null));
    assert.equal(readdirSync(args.manifestDirectory).length, 1);
    assert.equal(row.conversion_action_id, String(7_678_592_591));
    assert.equal(row.conversion_value, 0);
    assert.equal(row.currency_code, 'USD');
    assert.equal(row.order_id, 'hfla:' + receipt.leadId + ':qualified_lead');
    assert.ok(row.order_id.length <= 64);
    assert.equal(row.event_source, 'WEB');
    assert.equal(row.ad_user_data, 'GRANTED');
    assert.equal(row.ad_personalization, 'DENIED');
    assert.equal(row.hash_encoding, 'HEX');
    assert.deepEqual(Object.keys(row).sort(), ['ad_personalization', 'ad_user_data', 'conversion_action_id',
      'conversion_time_pacific', 'conversion_value', 'currency_code', 'event_source', 'gbraid', 'gclid',
      'hash_encoding', 'order_id', 'sha256_email_address', 'sha256_phone_number', 'wbraid']);
  });
}

test('click conflicts fail closed, including partial sanitization, veto and cross-touch mixing', () => {
  for (const mixed of [{ ...web, ...pair }, { ...web, gclid: pair.gclid }, { ...web, gbraid: pair.gbraid }]) {
    assert.equal(selectedClickId(sample(mixed)).reason, 'mixed_wbraid');
  }
  assert.equal(selectedClickId(sample({ ...pair, gbraid: pair.gclid })).reason, 'identical_click_ids');
  assert.equal(selectedClickId(sample({ ...pair, gbraid: 'TEST-bad id' })).reason, 'click_snapshot_conflict');
  assert.equal(selectedClickId(sample({ ...pair, utm_source: 'other' })).reason, 'attribution_conflict');
  assert.equal(selectedClickId(sample({})).reason, 'missing_google_click_id');
  for (const field of ['gclid', 'gbraid', 'wbraid', 'submitGclid', 'submitGbraid', 'submitWbraid']) {
    assert.equal(selectedClickId({ ...sample(), [field]: 'TEST-Other' }).reason, 'click_snapshot_conflict');
  }
  const receipt = sample();
  receipt.wave4.first = { at: base - 100, params: web };
  assert.ok(selectedClickId(receipt).gbraid === pair.gbraid);
  receipt.wave4.first.at = base;
  assert.equal(selectedClickId(receipt).reason, 'click_snapshot_conflict');
  receipt.wave4.attributionConflict = true;
  assert.equal(selectedClickId(receipt).reason, 'attribution_conflict');
  assert.equal(selectedClickId({ ...sample(), sourceConfidence: 'manual_review' }).reason, 'attribution_conflict');
});

test('receipt TTL has an exclusive boundary and rejects missing, future and malformed times', () => {
  const receipt = sample();
  for (const delta of [-1, TOUCH_TTL_MS, TOUCH_TTL_MS + 1]) {
    assert.equal(selectedClickId({ ...receipt, createdAt: iso(base + delta) }).reason, 'invalid_touch_time');
  }
  assert.ok(selectedClickId({ ...receipt, createdAt: iso(base + TOUCH_TTL_MS - 1) }).gclid === pair.gclid);
  for (const createdAt of ['', 'bad', '2026-02-30T00:00:00.000Z']) {
    assert.equal(selectedClickId({ ...receipt, createdAt }).reason, 'invalid_receipt_time');
  }
});

test('historical grants, fresh grants, revocation, GPC and expiry are all independent', async t => {
  for (const field of ['ad_storage', 'ad_user_data']) {
    for (const state of ['denied', undefined]) {
      const consent = { ...grant, [field]: state };
      const receipt = sample(pair, base, consent);
      assert.equal(selectedClickId(receipt).reason, 'missing_ad_consent');
      const { args } = await fixture(t, { receipt });
      await suppressed(args, 'receipt_ineligible');
      const good = (await fixture(t)).args;
      await suppressed({ ...good, currentAuthorization: async id => ({ ...await good.currentAuthorization(id), consent }) },
        'current_consent_missing');
    }
  }
  const { args } = await fixture(t, { receipt: sample(pair, base, complete) });
  for (const change of [{ globalPrivacyControl: true }, { expiresAt: args.clock() }, { purpose: 'other' },
    { website_lead_id: crypto.randomUUID() }, { consent: null }]) {
    await suppressed({ ...args, currentAuthorization: async id => ({ ...await args.currentAuthorization(id), ...change }) },
      'current_consent_missing');
  }
  let calls = 0;
  await suppressed({ ...args, currentAuthorization: id => ++calls === 1 ? args.currentAuthorization(id) : null },
    'current_consent_missing');
  assert.equal(calls, 2);
  assert.equal(readdirSync(args.manifestDirectory).length, 0);
  assert.equal((await projected(args)).ad_personalization, 'GRANTED');
});

test('sidecar source, time, audit, identity and full click tuple must agree', async t => {
  for (const side of [{ source_system: 'HFLA_PLAN_MY_PARTY' }, { submitted_at: iso(base) },
    { source_page: '/other/' }, { gbraid: null }, { gclid: 'TEST-Another' }, web]) {
    await suppressed((await fixture(t, { side })).args, 'attribution_conflict');
  }
  await suppressed((await fixture(t, { omit: true })).args, 'attribution_conflict');
  const { args, insert } = await fixture(t);
  await insert({ source_system: 'HFLA_PLAN_MY_PARTY' });
  await suppressed(args, 'attribution_conflict');
  const single = (await fixture(t)).args;
  const side = single.env.OUTCOME_MEASUREMENT_D1;
  for (const change of [{ audit_digest: null }, { has_gbraid: 0 }, { utm_source: 'edited' }]) {
    const altered = { prepare: query => ({ bind: id => ({ all: async () => {
      const record = await side.prepare(query).bind(id).first();
      return { success: true, results: [{ ...record, ...change }] };
    } }) }) };
    await suppressed({ ...single, env: { ...single.env, OUTCOME_MEASUREMENT_D1: altered } }, 'attribution_conflict');
  }
});

test('exclude non-milestones, internal tests, duplicates, invalidated and unverified amounts or dates', async t => {
  const { args } = await fixture(t);
  const booked = booking(args, base + day);
  for (const [reason, changes] of [
    ['unsupported_event', [{ event_name: 'quote_sent' }, { event_name: 'constructor' }]],
    ['ineligible_outcome', [{ verified: false }, { verified: undefined }, { refunded: true }, { invalidated: true },
      { duplicate_of_lead_id: crypto.randomUUID() }, { is_internal_test: true }]],
    ['invalid_lead_id', [{ website_lead_id: 'lead_' + 'a'.repeat(56) }, { website_lead_id: 'fixture@example.test' }]],
    ['invalid_service_value', [{ contracted_service_value_cents: 0 }, { contracted_service_value_cents: 1.2 },
      { contracted_service_value_cents: -10 }, { currency_code: 'EUR' }, { excludes_tax_and_tips: false }]],
    ['invalid_event_time', [{ booking_committed_at: iso(base) }, { booking_committed_at: iso(base + 2 * day) },
      { booking_committed_at: null }, { booking_committed_at: '2026-02-30T21:00:00Z' }]],
  ]) {
    for (const change of changes) await suppressed({ ...booked, outcome: { ...booked.outcome, ...change } }, reason);
  }
  for (const change of [{ isInternalTest: true }, { duplicateOfLeadId: crypto.randomUUID() },
    { consentAcknowledgement: false }, { intakeV2: { version: '2', inquiryType: 'general' } }]) {
    await suppressed((await fixture(t, { receipt: { ...sample(), ...change } })).args, 'receipt_ineligible');
  }
  assert.equal(readdirSync(args.manifestDirectory).length, 0);
});

test('late booking uses actual commitment, net service cents and the separate 63 / 90 day limits from click', async t => {
  const { args } = await fixture(t, { time: base + 2 * day, now: base + 63 * day });
  const booked = booking(args, base + 42 * day);
  const row = await projected(booked);
  assert.equal(row.conversion_action_id, String(7_678_592_807));
  assert.equal(row.conversion_time_pacific, '2026-12-26 17:00:00-08:00');
  assert.equal(row.conversion_value, 123.45);
  assert.equal(row.order_id, 'hfla:' + args.outcome.website_lead_id + ':booked_event');
  await suppressed({ ...booked, clock: () => base + 63 * day + 1 }, 'enhanced_window_expired');
  const clickArgs = { ...args, destination: clickOnly, clock: () => base + 90 * day };
  const click = await projected(clickArgs);
  assert.ok(click.sha256_email_address === null && click.sha256_phone_number === null);
  assert.equal(click.conversion_time_pacific, '2026-11-16 17:00:00-08:00');
  await suppressed({ ...clickArgs, clock: () => base + 90 * day + 1 }, 'click_window_expired');
  const july = Date.parse('2026-07-09T19:00:00Z');
  const stale = (await fixture(t, { receipt: sample(pair, july), now: base })).args;
  await suppressed({ ...stale, destination: clickOnly }, 'click_window_expired');
  await suppressed(booking(stale, july + day), 'click_window_expired');
});

test('both sides of spring and fall Pacific clock changes use the offset of the actual milestone', async t => {
  for (const [utc, expected] of [
    ['2026-03-08T09:59:59Z', '2026-03-08 01:59:59-08:00'],
    ['2026-03-08T10:00:00Z', '2026-03-08 03:00:00-07:00'],
    ['2026-11-01T08:30:00Z', '2026-11-01 01:30:00-07:00'],
    ['2026-11-01T09:30:00Z', '2026-11-01 01:30:00-08:00'],
  ]) {
    const time = Date.parse(utc);
    const { args } = await fixture(t, { receipt: sample(pair, time - day), time });
    args.outcome.first_qualified_at = utc;
    assert.equal((await projected(args)).conversion_time_pacific, expected);
  }
});

test('a returning visitor cannot renew a repeated ID or backfill a missing one', async t => {
  const receipt = sample({ gclid: pair.gclid }, base + day);
  receipt.wave4.first = { at: base, params: pair };
  const { args } = await fixture(t, { receipt, now: base + 63 * day + 1 });
  await suppressed(args, 'enhanced_window_expired');
  await suppressed({ ...args, destination: clickOnly, clock: () => base + 90 * day + 1 }, 'click_window_expired');
  const row = await projected({ ...args, destination: clickOnly });
  assert.ok(row.gclid === pair.gclid && row.gbraid === null);
});

test('one durable reservation per order across concurrent attempts, value edits, mode changes and partial writes', async t => {
  const { args } = await fixture(t);
  const order = booking(args, base + day);
  const attempts = await Promise.all([exportOfflineConversion(order), exportOfflineConversion(order)]);
  assert.equal(attempts.filter(r => r.exported).length, 1);
  assert.equal(attempts.filter(r => r.reason === 'duplicate_order').length, 1);
  await suppressed(booking(args, base + day, 22222), 'changed_payload');
  await suppressed({ ...order, destination: clickOnly }, 'changed_payload');
  const [file] = readdirSync(args.manifestDirectory);
  assert.ok(/^[a-f0-9]{64}\.claim$/.test(file));
  const path = join(args.manifestDirectory, file);
  assert.ok(/^[a-f0-9]{64}$/.test(readFileSync(path, 'utf8')));
  writeFileSync(path, '');
  await suppressed(order, 'manifest_uncertain');
});

test('Data Manager matches PR 111 for standard inputs and additionally strips Gmail aliases and whitespace', async t => {
  const mount = readFileSync(new URL('../../src/components/intake/mount.ts', import.meta.url), 'utf8');
  const helpers = mount.slice(mount.indexOf('function normalizedEmail('), mount.indexOf('function prepareAdsMatch('));
  const browser = runInNewContext(ts.transpileModule(helpers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
    .outputText + '\n({normalizedEmail, normalizedPhone, digest})', { validIntakeEmail, validIntakePhone, crypto, TextEncoder });
  const phone = '(213) 555-0142';
  const mail = gmail('F.ix.Ture');
  const standard = await projected((await fixture(t, { receipt: { ...sample(), email: mail, phone } })).args);
  assert.ok(standard.sha256_email_address === await browser.digest(browser.normalizedEmail(mail)));
  assert.ok(standard.sha256_phone_number === await browser.digest(browser.normalizedPhone(phone)));
  assert.ok(standard.sha256_phone_number === sha('+12135550142'));
  for (const domain of ['gmail.com', 'googlemail.com']) {
    const alias = 'F.ix.Ture+party@' + domain;
    const browserHash = await browser.digest(browser.normalizedEmail(alias));
    const { args } = await fixture(t, { receipt: { ...sample(), email: '  ' + alias.replace('ix', 'i x') + '  ' } });
    const result = await projected(args);
    assert.ok(result.sha256_email_address === sha('fixture@' + domain));
    assert.ok(result.sha256_email_address !== browserHash && browserHash === sha('fixture+party@' + domain));
  }
  const external = 'a.b+party@example.test';
  const other = await projected((await fixture(t, { receipt: { ...sample(), email: external, phone: '+44 20 7555 0123' } })).args);
  assert.ok(other.sha256_email_address === sha(external));
  assert.ok(other.sha256_phone_number === sha('+442075550123'));
  for (const bad of ['+000 2135550142', '+999 2135550142', '555-0142', '2135550142 x123', '+1 555 01']) {
    const { args } = await fixture(t, { receipt: { ...sample(), phone: bad } });
    assert.ok((await projected(args)).sha256_phone_number === null);
  }
});

test('operator exceptions are redacted, no retries, writes, logs or network requests', async t => {
  const { args } = await fixture(t);
  const calls = ['log', 'info', 'error', 'warn'].map(level => t.mock.method(console, level, () => {}));
  calls.push(t.mock.method(globalThis, 'fetch', () => assert.fail('external request')));
  const broken = () => { throw Error('TEST-Secret fixture@example.test'); };
  await suppressed({ ...args, currentAuthorization: broken }, 'projection_unavailable');
  await suppressed({ ...args, env: { ...args.env, OUTCOME_MEASUREMENT_D1: { prepare: broken } } }, 'projection_unavailable');
  for (const db of Object.values(args.env)) db.sql.exec('PRAGMA query_only=ON');
  await projected(args);
  assert.ok(calls.every(fn => fn.mock.callCount() === 0));
});

// Exercise both actual receipt writers and their independent audited captures.
// The handlers are called in process. Only the synthetic challenge can call fetch.
for (const v2 of [false, true]) {
  for (const planner of [false, true]) {
    const route = planner ? '/api/quote-request' : '/api/lead';
    test((v2 ? 'V2 ' : 'V1 ') + route + ' joins by the immutable route-specific ID', async t => {
      const env = stores(t);
      const core = env.AVAILABILITY_D1.sql;
      for (const name of ['0008_quote_projection_key', '0009_web_conversion_handoffs', '0010_payment_receipts',
        '0011_intake_capacity_v2', '0012_intake_quote_options']) core.exec(ddl(name));
      const origin = 'https://happyfacesla.com';
      Object.assign(env, {
        HFLA_INTAKE_V2_ENABLED: String(v2), TURNSTILE_HOSTNAME: new URL(origin).hostname,
        TURNSTILE_SECRET_KEY: crypto.randomUUID(), OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
        PHASE2A_DISPATCH_ENABLED: 'false',
      });
      const network = t.mock.method(globalThis, 'fetch', async url => {
        assert.ok(v2 && url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
        return Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME, action: 'intake_v2' });
      });
      const data = {
        source_page: planner ? '/plan-my-party/' : '/contact/', email: 'fixture@example.test',
        quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(),
        wave4: { consent: grant, first: null, latest: { at: Date.now() - 1000, params: pair } },
        ...(v2 ? {
          intakeVersion: '2', inquiryType: 'quote', ...(planner ? { quotePolicy: 'capacity-v2.1' } : {}),
          firstName: 'Synthetic', lastName: 'Fixture', phone: '', preferredContactMethod: 'email',
          consent: true, specialRequests: 'Please send options.', honeypot: '', eventType: 'birthday-party',
          eventDate: '2099-03-16', services: ['face-painting'], startTime: '12:00', endTime: '13:30',
          timeUnsure: false, locationMode: 'zip_only', city: 'Fixture', zip: '90001', countMode: 'exact',
          children: 19, allServices: 'yes', staffingModel: 'multi_skill', coverageChoice: 'recommended',
          'cf-turnstile-response': crypto.randomUUID(),
        } : { consentAcknowledgement: true, consent_to_contact: true }),
      };
      const handler = planner ? quote : lead;
      const response = await handler({ env, request: new Request(origin + route, {
        method: 'POST', body: JSON.stringify(data), headers: { origin, 'sec-fetch-site': 'same-origin',
          'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID() },
      }) });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.ok(result.persisted && !result.duplicate);
      assert.equal(network.mock.callCount(), Number(v2));
      const id = result.lead_id;
      assert.ok(planner ? id.startsWith('lead_') : id.length === 36);
      const captured = env.OUTCOME_MEASUREMENT_D1.sql.prepare(
        'SELECT source_system FROM lead_attribution_v1 WHERE source_lead_id=?').get(id);
      assert.equal(captured?.source_system, planner ? 'HFLA_PLAN_MY_PARTY' : 'HFLA_WEB_LEAD');
      const args = request(t, env, id, Date.now() + 1000);
      const row = await projected(args);
      assert.ok(row.gclid === pair.gclid && row.gbraid === pair.gbraid && !row.wbraid);
      assert.equal(row.order_id, 'hfla:' + id + ':qualified_lead');
      assert.ok(!JSON.stringify(result).includes(pair.gclid) && !JSON.stringify(result).includes(pair.gbraid));
      await suppressed(args, 'duplicate_order');
    });
  }
}
