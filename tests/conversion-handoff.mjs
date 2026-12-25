import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, Response as LocalResponse } from 'miniflare';
import { origin, site } from './wave4-browser-fixture.mjs';
import { syntheticGrant } from './wave4-server-fixtures.mjs';
import { seedIntakeSchema, verifySchema0010 } from './api/fixture-intake-schema.mjs';
import { createDb } from '../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../functions/api/lead.ts';
import { queueOfflineConversionOutboxEvent } from '../src/lib/quote-request/offline-conversion-outbox.ts';
import { reconcileEffect } from '../src/lib/quote-request/intake.ts';
import { onRequest as quote } from '../functions/api/quote-request.ts';
import { onRequest as receiver } from '../functions/api/conversion-handoff.ts';
import { withConversionPermit } from '../src/lib/outcome-measurement/conversion-handoff.ts';

const migration = '../migrations/d1/0009_web_conversion_handoffs.sql';
const projection = '../migrations/d1/0008_quote_projection_key.sql';
const intake = '../migrations/d1/0007_phase2a_intake.sql';
const rollback = './api/rollback-0009-empty.sql';
const endpoint = '/api/conversion-handoff';
const stage = 'web-lead-received';
const planner = '/plan-my-party/';
const name = 'hfla_quote_submit';
const finish = (tab, receipt) => tab.m.finish('PLAN_MY_PARTY', receipt, name);
const grant = Object.keys(syntheticGrant).filter(k => syntheticGrant[k] === 'granted');
const payload = (consent = syntheticGrant) => ({
  quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(), source_page: planner, email: 'fixture@example.test',
  consentAcknowledgement: true, consent_to_contact: true,
  wave4: { consent, first: null, latest: { at: Date.now() - 500, params: { gclid: 'TEST-STRICT' } } },
});
const proof = r => ({ lead_id: r.lead_id, conversion_permit: r.conversion_permit });
const init = body => ({ method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });

function fixture(t, apply = true) {
  const core = createDb();
  t.after(() => core.sql.close());
  const install = file => core.sql.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
  install(projection);
  if (apply) install(migration);
  const enabled = { QUOTE_REQUESTS_D1: core, WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true' };
  const submit = async (body = payload(), env = enabled, host = origin) => {
    const options = init(body);
    options.headers.origin = host;
    const response = await quote({ env, request: new Request(host + '/api/quote-request', options) });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert(result.ok && result.persisted && result.received);
    return result;
  };
  const claim = async (body, env = enabled) =>
    receiver({ env, request: new Request(origin + endpoint, init(body)) });
  return { core, enabled, submit, claim, rows: () => core.sql.prepare('SELECT * FROM web_conversion_handoffs_v1').all() };
}

test('an eligible receipt can fail before the claim, with only a fixed reason logged', async t => {
  const {enabled,rows}=fixture(t);
  const log=t.mock.method(console,'info',()=>{});
  for (const [headers, reason] of [
    [{origin:'null'},'origin_null'],[{},'origin_missing'],[{origin:'https://other.example.test'},'origin_other'],
    [{origin,'sec-fetch-site':'cross-site'},'fetch_site'],
  ]) {
    const request=new Request(origin+'/api/quote-request',{...init(payload()),headers:{...headers,'content-type':'application/json'}});
    const res=await quote({request,env:enabled});
    const reply=await res.json();
    assert.equal(res.status,200);
    assert(reply.persisted && reply.conversion_eligible && !reply.conversion_permit);
    assert.deepEqual(log.mock.calls.at(-1).arguments,['hfla_handoff_v1',{outcome:reason,count:1}]);
  }
  assert.equal(rows().length,0);
});

test('no raw headers, permit, identifier, payload or exception in issuance and claim counters', async t => {
  const {submit,claim,enabled}=fixture(t);
  const log=t.mock.method(console,'info',()=>{});
  const first=await submit();
  const privacy=await receiver({env:enabled,request:new Request(origin+endpoint,{
    ...init(proof(first)),headers:{origin,'content-type':'application/json','sec-gpc':'1'}})});
  assert.equal(privacy.status,403);
  assert.equal((await (await claim(proof(first))).json()).accepted,true);
  assert.equal((await (await claim(proof(first))).json()).accepted,false);
  assert.deepEqual(log.mock.calls.map(c=>c.arguments),['issued','claim','claim_refused'].map(outcome=>
    ['hfla_handoff_v1',{outcome,count:1}]));
});

test('optional permit failures never retry or leak exception data and leave the receipt intact',async t=>{
  const log=t.mock.method(console,'info',()=>{});
  const id=crypto.randomUUID();
  const request=new Request(origin+'/api/lead',init({}));
  for(const [outcome,result] of [
    ['write_failed',{success:false}],['no_match',{success:true,meta:{changes:0}}],
    ['unconfirmed',{success:true}],['write_exception',null]
  ]){
    let writes=0;
    const db={prepare:()=>({bind:()=>({run:async()=>{
      writes++;
      if(!result)throw Error('test-exception-'+id);
      return result;
    }})})};
    const res=Response.json({lead_id:id,leadId:id,website_lead_id:id,ok:true,persisted:true,
      received:true,duplicate:false,conversion_eligible:true});
    assert.equal(await withConversionPermit(request,{
      QUOTE_REQUESTS_D1:db,WEB_LEAD_CONVERSION_HANDOFF_ENABLED:'true'},res),res);
    assert.equal(writes,1);
    assert.deepEqual(log.mock.calls.at(-1).arguments,['hfla_handoff_v1',{outcome,count:1}]);
  }
});

test('explicit C8 intake binding requires a unique route and an enabled flag', async t => {
  const { core, rows, submit, claim } = fixture(t);
  const env = { AVAILABILITY_D1: core, WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true',
    WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1' };
  const input = payload();
  const first = await submit(input, env);
  assert(first.conversion_permit);
  for (const invalid of [{ WEB_LEAD_CONVERSION_HANDOFF_ENABLED: undefined }, { QUOTE_REQUESTS_D1: core },
    { WEB_LEAD_CONVERSION_HANDOFF_DB: 'PAYMENTS_D1' }, { WEB_LEAD_CONVERSION_HANDOFF_DB: '' }]) {
    const wrong = { ...env, ...invalid };
    assert(!(await submit(payload(), wrong)).conversion_permit);
    assert.equal((await claim(proof(first), wrong)).status, 403);
  }
  assert(!(await submit(input, env)).conversion_permit);
  const results = await Promise.all([claim(proof(first), env), claim(proof(first), env)]);
  assert.deepEqual((await Promise.all(results.map(r => r.json()))).map(x => x.accepted).sort(), [false, true]);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].permit_sha256, null);
});

test('only the original three-grant intake can issue a permit, independently of personalization', async t => {
  const { rows, submit } = fixture(t);
  const keys = ['ad_storage', 'analytics_storage', 'ad_user_data', 'ad_personalization'];
  for (let mask = 0; mask < 16; mask++) {
    const consent = Object.fromEntries(keys.map((key, i) => [key, (mask & (1 << i)) ? 'granted' : 'denied']));
    const input = payload(consent);
    const first = await submit(input);
    assert.equal(!!first.conversion_permit, (mask & 7) === 7);
    const replay = await submit({ ...input, wave4: { consent: syntheticGrant } });
    assert(replay.duplicate && !replay.conversion_eligible && !replay.conversion_permit);
  }
  assert.equal(rows().length, 2);
  assert(rows().every(r => r.accepted_at === null));
});

test('absent flag, wrong binding, non-approved host or missing schema never bypasses the receiver', async t => {
  const { enabled, submit, claim, core, rows } = fixture(t);
  const active = await submit();
  for (const env of [
    { QUOTE_REQUESTS_D1: core }, { ...enabled, WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'false' },
    { ...enabled, WEB_LEAD_CONVERSION_HANDOFF_ENABLED: true },
    { ...enabled, AVAILABILITY_D1: core, QUOTE_REQUESTS_D1: undefined },
  ]) {
    assert(!(await submit(payload(), env)).conversion_permit);
    assert.equal((await claim(proof(active), env)).status, 403);
  }
  const preview = 'https://preview.example.test';
  assert(!(await submit(payload(), enabled, preview)).conversion_permit);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].accepted_at, null);
  const missing = fixture(t, false);
  const intake = await missing.submit();
  assert(intake.conversion_eligible && !intake.conversion_permit);
  assert.equal((await missing.claim(proof(active))).status, 503);
  let posts = 0;
  const s = site(undefined, async () => { posts++; throw Error('no bypass'); });
  const tab = s.open(planner);
  tab.set(grant);
  assert.equal(await finish(tab, intake), false);
  assert.equal(posts, 0);
  assert(!s.calls().some(signal => signal.lead_id));
});

test('a self-asserted stage or consent, cross-origin submission, malformed body or unknown receipt fails closed', async t => {
  const { enabled, submit, claim, rows } = fixture(t);
  const authorized = await submit();
  const body = proof(authorized);
  const send = async (url, init) => receiver({ env: enabled, request: new Request(url, init) });
  for (const bad of [
    { ...body, conversion_stage: 'booked' }, { ...body, conversion_eligible: true },
    { ...body, consent: syntheticGrant }, { ...body, lead_id: null }, { lead_id: body.lead_id },
    { ...body, conversion_permit: 'bad' }, {}, null, [],
  ]) assert.equal((await claim(bad)).status, 400);
  for (const headers of [
    { origin: 'https://www.happyfacesla.com' }, { origin: 'null' },
    { origin, 'sec-fetch-site': 'cross-site' }, {},
  ]) {
    const options = { ...init(body), headers: { ...headers, 'content-type': 'application/json' } };
    assert.equal((await send(origin + endpoint, options)).status, 403);
  }
  assert.equal((await send(origin + endpoint, { method: 'GET' })).status, 405);
  assert.equal((await send(origin + endpoint + '?extra=1', init(body))).status, 400);
  for (const raw of ['{', ' '.repeat(300) + JSON.stringify(body)]) {
    assert.equal((await send(origin + endpoint, { ...init(body), body: raw })).status, 400);
  }
  const unknown = { ...body, lead_id: 'lead_' + 'e'.repeat(28) };
  assert.equal((await (await claim(unknown)).json()).accepted, false);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].accepted_at, null);
  assert.equal((await (await claim(body)).json()).accepted, true);
});

test('the five-minute boundary uses server time, checks original grants again, and cannot be reset', async t => {
  const { core, submit, claim, rows } = fixture(t);
  let now = 5000;
  core.sql.function('unixepoch', () => now);
  const first = await submit();
  const expired = await submit();
  const redacted = await submit();
  const submitClaim = async receipt => (await (await claim(proof(receipt))).json()).accepted;
  core.sql.prepare("UPDATE website_intake SET canonical_payload_json = json_remove(canonical_payload_json,'$.wave4') WHERE website_lead_id = ?").run(redacted.lead_id);
  assert.equal(await submitClaim(redacted), false);
  now = 5299;
  assert.equal(await submitClaim(first), true);
  now = 5300;
  assert.equal(await submitClaim(expired), false);
  assert.equal(rows().filter(row => row.accepted_at !== null).length, 1);
  const before = rows();
  for (const statement of [
    'DELETE FROM web_conversion_handoffs_v1',
    'UPDATE web_conversion_handoffs_v1 SET issued_at = issued_at + 1',
    'UPDATE web_conversion_handoffs_v1 SET accepted_at = NULL',
    "UPDATE web_conversion_handoffs_v1 SET conversion_stage = 'booked'",
    'INSERT OR REPLACE INTO web_conversion_handoffs_v1 SELECT * FROM web_conversion_handoffs_v1',
  ]) assert.throws(() => core.sql.exec(statement));
  assert.deepEqual(rows(), before);
});

test('lost response after commit cannot be turned into another acceptance by a browser retry', async t => {
  const { submit, claim, rows } = fixture(t);
  const original = await submit();
  let calls = 0;
  const s = site(undefined, async (_path, options) => {
    const response = await claim(JSON.parse(options.body));
    if (++calls === 1) throw Error('acknowledgement lost after commit');
    return response;
  });
  const first = s.open(planner);
  first.set(grant);
  assert.equal(await finish(first, original), false);
  assert.equal(await finish(first, original), false);
  assert.equal(calls, 1);
  assert.equal(rows().length, 1);
  assert(rows()[0].accepted_at !== null);
  first.reject();
  const fresh = s.open(planner);
  fresh.set(grant);
  assert.equal(await finish(fresh, original), false);
  assert.equal(calls, 2);
  assert(!s.calls().some(signal => signal.lead_id));
});

// Exercise all three actual Pages entry points. Dummy HTTP requests go to the
// local worker only. The trusted HTTPS origin exists solely as a Request value.
async function localWorker(d1Persist, counters) {
  const destination = 'https://receiver.example.test/notification';
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: [
        "import {onRequest as quote} from '../functions/api/quote-request.ts';",
        "import {onRequest as lead} from '../functions/api/lead.ts';",
        "import {onRequest as receive} from '../functions/api/conversion-handoff.ts';",
        "const routes={'/api/quote-request':quote,'/api/lead':lead,'/api/conversion-handoff':receive};",
        'export default {async fetch(input, env) {',
        '  const {hostname,pathname}=new URL(input.url);',
        "  if(hostname!=='127.0.0.1'||!routes[pathname]) return new Response(null,{status:403});",
        "  const request=new Request('https://happyfacesla.com'+pathname,input);",
        '  return routes[pathname]({request,env});',
        '}};',
      ].join('\n'),
    },
    format: 'esm', bundle: true, write: false,
  });
  return new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2024-09-23', d1Persist, d1Databases: ['QUOTE_REQUESTS_D1'],
    bindings: { PHASE2A_DISPATCH_ENABLED: 'true', WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', QUOTE_REQUEST_MAKE_WEBHOOK_URL: destination },
    async outboundService(request) {
      if (request.url !== destination || request.method !== 'POST') {
        counters.unexpected++;
        return new LocalResponse(null, { status: 403 });
      }
      const body = await request.json();
      counters.operational++;
      if (JSON.stringify(body).includes('conversion_permit')) counters.unexpected++;
      return new LocalResponse(JSON.stringify({ ok: true, lead_id: body.lead_id }));
    },
  });
}

async function migrate(db, file, transform = sql => sql) {
  const statements = [];
  let sql = '';
  for (const raw of transform(readFileSync(new URL(file, import.meta.url), 'utf8')).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('--')) continue;
    sql += line + '\n';
    if (sql.startsWith('CREATE TRIGGER') ? line !== 'END;' : !line.endsWith(';')) continue;
    statements.push(db.prepare(sql));
    sql = '';
  }
  assert.equal(sql, '');
  const results = await db.batch(statements);
  assert.equal(results.length, statements.length);
  assert(results.every(row => row.success));
}

test('Wave 7 faults cross the real browser and workerd receiver and survive a cold D1 restart', async t => {
  const scratch = realpathSync(tmpdir());
  const dir = mkdtempSync(join(scratch, 'synthetic-handoff-'));
  const counters = { operational: 0, unexpected: 0 };
  let worker;
  t.after(async () => {
    await worker?.dispose();
    assert.equal(dirname(realpathSync(dir)), scratch);
    assert.match(basename(dir), /^synthetic-handoff-[a-z0-9]{6}$/i);
    rmSync(dir, { recursive: true, force: true });
  });
  worker = await localWorker(dir, counters);
  let db = await worker.getD1Database('QUOTE_REQUESTS_D1');
  for (const file of [intake, projection, migration, migration]) await migrate(db, file);

  const dispatch = (path, options) => worker.dispatchFetch('http://127.0.0.1' + path, options);
  const post = async (path, body) => {
    const res = await dispatch(path, init(body));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  const row = id => db.prepare(
    'SELECT * FROM web_conversion_handoffs_v1 WHERE immutable_lead_id = ? AND conversion_stage = ?',
  ).bind(id, stage).first();
  const attempts = [];
  const network = async (path, options) => {
    assert.equal(path, endpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'strict-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(), ['conversion_permit', 'lead_id']);
    const reply = await post(path, body);
    attempts.push(reply.accepted);
    return Response.json(reply);
  };
  const browser = () => site(undefined, network);
  const signals = (...sites) => sites.flatMap(s => s.calls()).filter(x => x.lead_id);
  const quoteBody = payload();
  const original = await post('/api/quote-request', quoteBody);
  const duplicate = await post('/api/quote-request', quoteBody);
  assert(original.conversion_eligible && original.conversion_permit && !original.duplicate);
  assert(duplicate.duplicate && !duplicate.conversion_eligible && !duplicate.conversion_permit);
  assert.equal(duplicate.lead_id, original.lead_id);
  const pending = await row(original.lead_id);
  assert.equal(pending.accepted_at, null);
  assert(pending.permit_sha256 && !JSON.stringify(pending).includes(original.conversion_permit));
  assert.doesNotMatch(JSON.stringify(pending), /@|TEST-STRICT|gclid|utm_/);
  const first = browser();
  const a = first.open(planner);
  a.set(grant);
  const stale = browser();
  for (const [key, value] of first.localStorage.rows) stale.localStorage.setItem(key, value);
  const b = stale.open(planner);
  const results = await Promise.all([finish(a, original), finish(b, original)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(attempts.length, 2);
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(signals(first, stale).length, 1);
  const saved = await row(original.lead_id);
  assert(saved.accepted_at && saved.permit_sha256 === null);
  assert(!JSON.stringify(signals(first, stale)).includes(original.conversion_permit));
  t.diagnostic('Two independent stale views raced. Two receiver requests, one D1 acceptance, one host signal.');

  a.reject();
  assert(!first.localStorage.getItem('hfla_emitted_v4'));
  assert.equal(await finish(a, original), false);
  assert.equal(attempts.length, 2);
  await worker.dispose();
  worker = await localWorker(dir, counters);
  db = await worker.getD1Database('QUOTE_REQUESTS_D1');
  assert.deepEqual(await row(original.lead_id), saved);
  const fresh = first.open(planner);
  fresh.set(grant);
  assert.equal(await finish(fresh, duplicate), false);
  assert.equal(attempts.length, 2);
  assert.equal(await finish(fresh, original), false);
  assert.equal(attempts.length, 3);
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(signals(first, stale).length, 1);
  assert.deepEqual(await row(original.lead_id), saved);
  t.diagnostic('Withdrawal erased the reservation. After restart and regrant the original positive envelope hit D1 again. Three requests total, one acceptance and one host signal.');

  const other = await post('/api/lead', payload());
  assert(other.conversion_eligible && other.conversion_permit);
  assert.equal((await post(endpoint, { ...proof(original), lead_id: other.lead_id })).accepted, false);
  assert.equal((await post(endpoint, { ...proof(other), conversion_permit: crypto.randomUUID() })).accepted, false);
  const parallel = await Promise.all(Array.from({ length: 16 }, () => post(endpoint, proof(other))));
  assert.equal(parallel.filter(r => r.accepted).length, 1);
  assert.equal((await post(endpoint, proof(other))).accepted, false);
  assert.equal((await row(other.lead_id)).permit_sha256, null);
  const accepted = await db.prepare('SELECT COUNT(*) AS n FROM web_conversion_handoffs_v1 WHERE accepted_at IS NOT NULL').first('n');
  assert.equal(accepted, 2);
  assert.deepEqual(counters, { operational: 2, unexpected: 0 });
  t.diagnostic('A second lead had one acceptance across 16 concurrent requests and zero on retry. No unexpected outbound calls.');
});

test('local D1 retains the 0008 projection and confirmed evidence through 0009, reversal and reapply', async t => {
  const local = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, d1Persist: 'memory:',
    d1Databases: ['LOCAL_HANDOFF', 'LOCAL_SIDECAR'], script: 'export default { fetch() {return new Response(null,{status:403})} };',
    outboundService: () => { throw Error('outbound disabled'); },
  });
  t.after(() => local.dispose());
  const db = await local.getD1Database('LOCAL_HANDOFF');
  const sidecar = await local.getD1Database('LOCAL_SIDECAR');
  const env = { QUOTE_REQUESTS_D1: db, PHASE2A_DISPATCH_ENABLED: 'false',
    OUTCOME_MEASUREMENT_D1: sidecar, OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true' };
  const post = async (handler, body) => {
    const route = handler === quote ? '/api/quote-request' : '/api/lead';
    const response = await handler({ request: new Request(origin + route, init(body)), env });
    assert.equal(response.status, 200);
    return response.json();
  };
  const state = async () => {
    const result = [];
    for (const table of ['website_intake', 'website_intake_effects', 'website_intake_evidence', 'quote_requests',
      'google_ads_offline_conversion_outbox', 'availability_slots', 'slot_holds', 'booking_slot_links',
      'slot_audit_log', 'slot_admin_events']) {
      result.push((await db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()).results);
    }
    for (const table of ['lead_attribution_v1', 'lead_attribution_insert_audit_v1']) {
      result.push((await sidecar.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()).results);
    }
    return result;
  };
  const originalSchema = async () => Promise.all([db, sidecar].map(async connection =>
    (await connection.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema " +
      "WHERE tbl_name NOT GLOB 'web_conversion_*' ORDER BY type,name").all()).results));
  const check = async () => {
    assert.deepEqual(await originalSchema(), original);
    assert.equal((await sidecar.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
    assert.equal(await db.prepare("SELECT COUNT(*) n FROM quote_requests WHERE idempotency_key NOT GLOB 'qrq_*'").first('n'), 0);
    assert.equal(await db.prepare("SELECT COUNT(*) n FROM website_intake WHERE NOT json_valid(canonical_payload_json)").first('n'), 0);
  };
  await seedIntakeSchema({ db, sidecar, migrate, intake, projection });
  const predecessor = await originalSchema();
  const old = payload();
  const first = await post(quote, old);
  await post(lead, payload());
  const canonical = JSON.parse(await db.prepare(
    'SELECT canonical_payload_json FROM quote_requests WHERE lead_id=?').bind(first.leadId).first('canonical_payload_json'));
  const queued = await queueOfflineConversionOutboxEvent(db, canonical, 'qualified_lead',
    { qualifiedStatus: 'qualified' }, { GOOGLE_ADS_OFFLINE_OUTBOX_ENABLED: 'true' });
  assert.equal(queued.queued, true);
  await db.batch([
    db.prepare("INSERT INTO availability_slots (slot_id,event_date,start_time,end_time,service_ids_json," +
      "service_combo_key,travel_zone,capacity_units_total,status,created_by_actor,updated_by_actor,created_at,updated_at) " +
      "VALUES ('s','2030-01-01','11:00','12:00','[]','test','local',1,'held','test','test','t','t')"),
    db.prepare("INSERT INTO slot_holds VALUES ('h','s','b','k',NULL,1,'held','t','t','t')"),
    db.prepare("INSERT INTO booking_slot_links VALUES ('l','b','s','h',NULL,'pending','t','t')"),
    db.prepare("INSERT INTO slot_audit_log VALUES ('a','s','h','b','test','system','{}','t')"),
    db.prepare("INSERT INTO slot_admin_events VALUES ('e','s','test','test','{}','t')"),
  ]);
  assert.equal(await reconcileEffect(db, {
    websiteLeadId: first.leadId, effect: 'owner', expectedVersion: 0, outcome: 'confirmed',
    evidence: { websiteLeadId: first.leadId, reference: crypto.randomUUID(), observed: 'present',
      kind: 'gmail', observedAt: new Date().toISOString() },
  }), true);
  // Historical Phase 2A records have no nested snapshot.
  await db.prepare("UPDATE website_intake SET canonical_payload_json=json_remove(canonical_payload_json,'$.wave4')").run();
  await db.prepare("UPDATE quote_requests SET canonical_payload_json=json_remove(canonical_payload_json,'$.wave4')").run();
  const before = await state();
  assert.deepEqual(before.map(rows => rows.length), [2, 6, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2]);
  assert.equal(before[4][0].order_id, queued.orderId);
  assert(before[10].every(row => row.capture_version === 'ATTRIBUTION_CAPTURE_V1'));
  assert.deepEqual(before[10].map(row => row.record_sha256), before[11].map(row => row.record_sha256));
  assert.match(before[3][0].idempotency_key, /^qrq_request_/);
  const schema = () => db.prepare("SELECT name,sql FROM sqlite_schema WHERE name LIKE 'web_conversion_%' ORDER BY name").all();
  await migrate(db, migration);
  assert.deepEqual(await originalSchema(), predecessor);
  await verifySchema0010({ db, sidecar, migrate, state, before });
  // Preserve the entire verified successor schema through the 0009 rollback and retry.
  const original = await originalSchema();
  const forward = (await schema()).results;
  assert.equal(forward.length, 5);
  assert.equal(await db.prepare('SELECT count(*) n FROM web_conversion_eligible_receipts_v1').first('n'), 0);
  assert.deepEqual(await state(), before);
  await check();
  await migrate(db, rollback);
  assert.deepEqual((await schema()).results, []);
  assert.deepEqual(await state(), before);
  await check();
  await migrate(db, migration);
  await migrate(db, migration);
  assert.deepEqual((await schema()).results, forward);
  env.WEB_LEAD_CONVERSION_HANDOFF_ENABLED = 'true';
  const retry = await post(quote, { ...old, wave4: payload().wave4 });
  assert.equal(retry.leadId, first.leadId);
  assert.ok(retry.duplicate && retry.notification_ack && !retry.sheet_ack && !retry.crm_ack &&
    !retry.delivery_verified && !retry.conversion_eligible && !retry.conversion_permit);
  assert.deepEqual(await state(), before);
  const fresh = await post(quote, payload());
  assert(fresh.conversion_permit);
  await assert.rejects(migrate(db, rollback), /CHECK constraint failed/i);
  assert.equal(await db.prepare('SELECT count(*) n FROM web_conversion_handoffs_v1').first('n'), 1);
  assert.equal(await db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='rollback_0009_empty_guard'").first('n'), 0);
  assert.deepEqual((await schema()).results, forward);
  const after = await state();
  assert.deepEqual(after.map(rows => rows.length), [3, 9, 1, 2, 1, 1, 1, 1, 1, 1, 3, 3]);
  assert.deepEqual(after.map((rows, idx) => rows.slice(0, before[idx].length)), before);
  await check();
  t.diagnostic('Preserved 12 seeded tables, including the 0005 outbox and the separate 0006 attribution/audit pair. Nonempty rollback aborted atomically.');
});

test('SQLite integrity check remains clean before and after an empty reversal', async t => {
  const { core } = fixture(t);
  const check = () => assert.equal(core.sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  check();
  core.sql.exec(readFileSync(new URL(rollback, import.meta.url), 'utf8'));
  check();
  core.sql.exec(readFileSync(new URL(migration, import.meta.url), 'utf8'));
  check();
});
