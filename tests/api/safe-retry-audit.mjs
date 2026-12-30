// Disposable SQLite fault injection complements the workerd cold-restart probes.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as claim } from '../../functions/api/conversion-handoff.ts';

const origin = 'https://happyfacesla.com';
const key = () => 'qrq_' + randomUUID();
const id = value => 'audit_' + createHash('sha256').update('hfla:intake-retry-rejected:v1:' + value).digest('hex');

function fixture(t) {
  const db = createDb();
  const {sql} = db;
  t.after(() => sql.close());
  for (const item of ['0001_d1_availability_source','0008_quote_projection_key','0009_web_conversion_handoffs',
    '0010_payment_receipts','0011_intake_capacity_v2','0012_intake_quote_options'])
    sql.exec(readFileSync(new URL('../../migrations/d1/' + item + '.sql',import.meta.url),'utf8'));
  sql.exec("INSERT INTO slot_audit_log VALUES ('untouched',NULL,NULL,NULL,'prior','system','{}','earlier')");
  const originalBatch = db.batch.bind(db);
  const env = { AVAILABILITY_D1:db,HFLA_INTAKE_V2_ENABLED:'true',TURNSTILE_HOSTNAME:new URL(origin).hostname,
    TURNSTILE_SECRET_KEY:randomUUID(),PHASE2A_DISPATCH_ENABLED:'false',WEB_LEAD_CONVERSION_HANDOFF_ENABLED:'true',
    WEB_LEAD_CONVERSION_HANDOFF_DB:'AVAILABILITY_D1' };
  const tokens = new Set();
  let blocked = 0;
  t.after(() => assert.equal(blocked,0));
  t.mock.method(globalThis,'fetch',async (url,options) => {
    if (url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      blocked++;
      throw Error('Network blocked');
    }
    const value = options.body.get('response');
    assert(value && !tokens.has(value));
    tokens.add(value);
    return Response.json({success:true,hostname:env.TURNSTILE_HOSTNAME,action:'intake_v2'});
  });
  t.mock.method(console,'info',() => {});
  const send = async (handler,body) => {
    const request = new Request(origin + (handler === quote ? '/api/quote-request' : '/api/conversion-handoff'),{
      method:'POST',headers:{origin,'content-type':'application/json','sec-fetch-site':'same-origin',
        'cf-connecting-ip':'192.0.2.2'},body:JSON.stringify(body) });
    const reply = await handler({request,env});
    return { status:reply.status, data:await reply.json() };
  };
  const post = (clientKey, granted = false, specialRequests = '') => send(quote,{
    intakeVersion:'2',inquiryType:'quote',source_page:'/plan-my-party/',firstName:'Synthetic',lastName:'Fixture',
    email:'fixture@example.test',phone:'',preferredContactMethod:'email',specialRequests,consent:true,honeypot:'',
    quotePolicy:'capacity-v2.1',eventType:'birthday-party',eventDate:'2099-03-16',startTime:'15:15',endTime:'16:45',
    timeUnsure:false,locationMode:'zip_only',street:'',city:'TestCity',state:'',zip:'90001',venueName:'',
    countMode:'exact',children:24,allServices:'yes',staffingModel:'multi_skill',services:['face-painting'],
    coverageChoices:['recommended','limited'],gallerySlugs:[],quoteRequestIdempotencyKey:clientKey,
    'cf-turnstile-response':randomUUID(),...(granted ? {wave4:{consent:{analytics_storage:'granted',
      ad_storage:'granted',ad_user_data:'granted'}}} : {}),
  });
  const accept = async first => {
    const result = await send(claim,{lead_id:first.data.lead_id,conversion_permit:first.data.conversion_permit});
    assert(result.status === 200 && result.data.accepted);
  };
  const audit = () => sql.prepare('SELECT * FROM slot_audit_log ORDER BY rowid').all();
  const state = () => JSON.stringify(sql.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'slot_audit_log' ORDER BY name",
  ).all().map(({name}) => [name,sql.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()]));
  const fault = kind => {
    if (kind === 'absent') db.batch = undefined;
    if (kind === 'throws') db.batch = async () => { throw Error('Unavailable'); };
    if (kind === 'failed') db.batch = async items => items.map(() => ({success:false,results:[]}));
    if (kind === 'rollback') db.batch = items => originalBatch([...items, db.prepare(
      "INSERT INTO slot_audit_log VALUES ('invalid',NULL,NULL,NULL,'blocked','invalid-actor','{}','x')",
    )]);
    if (kind === 'lost') db.batch = async items => {
      await originalBatch(items);
      throw Error('Local acknowledgement lost');
    };
  };
  return { post,accept,audit,state,fault,restore:() => { db.batch=originalBatch; } };
}

function denied(result,status) {
  assert.equal(result.status,status);
  assert(!result.data.ok && !result.data.received && !result.data.persisted && !result.data.conversion_eligible);
  assert(!result.data.ownerNotificationQueued && !result.data.ownerNotificationSent);
  assert(!result.data.leadId && !result.data.website_lead_id && !result.data.lead_id && !result.data.conversion_permit);
}

test('record exactly one private audit event per rejected random key without changing existing rows',async t => {
  const {post,audit,state} = fixture(t);
  const first = key(), second = key(), third = key();
  const [untouched] = audit();
  assert.equal(audit().length,1);
  assert.equal((await post(first,true)).status,200);
  assert((await post(first)).data.duplicate);
  denied(await post(first,false,'Different answers'),409);
  assert.equal(audit().length,1);
  const prior = state(), at = Date.now();
  for (const response of await Promise.all([post(second),post(second),post(second,true)])) denied(response,409);
  const check = (record,k) => {
    const {created_at,...fields} = record;
    assert(Date.parse(created_at) >= at && Date.parse(created_at) <= Date.now());
    assert.deepEqual(fields,{audit_id:id(k),slot_id:null,hold_id:null,booking_id:null,
      event_type:'intake_retry_rejected',actor_type:'public_api',safe_details_json:'{}'});
  };
  assert.equal(audit().length,2);
  check(audit()[1],second);
  const previous = audit()[1];
  denied(await post(third),409);
  assert.equal(audit().length,3);
  assert.deepEqual(audit().slice(0,2),[untouched,previous]);
  check(audit()[2],third);
  assert(state() === prior,'An earlier receipt, delivery, claim, or booking record changed');
});

for (const failure of ['absent','throws','failed','rollback']) {
  test('audit batch ' + failure + ' cannot report success or write half a request',async t => {
    const {post,audit,state,fault,restore} = fixture(t);
    const first = key(), second = key(), empty = state();
    fault(failure);
    denied(await post(first),503);
    assert(state() === empty && audit().length === 1);
    restore();
    const original = await post(first,true);
    assert(original.status === 200 && !original.data.duplicate);
    const before = state();
    fault(failure);
    denied(await post(second),503);
    assert(state() === before && audit().length === 1);
    restore();
    denied(await post(second),409);
    assert(state() === before && audit().length === 2);
    assert((await post(first)).data.duplicate);
  });
}

test('loss of batch acknowledgements cannot reopen a receipt or a rejected retry',async t => {
  const {post,accept,audit,state,fault,restore} = fixture(t);
  const first = key(), second = key();
  fault('lost');
  denied(await post(first,false,'Unrelated inquiry'),503);
  restore();
  const after = state();
  assert((await post(first,false,'Unrelated inquiry')).data.duplicate);
  assert(after === state() && audit().length === 1);
  const original = await post(key(),true);
  const prior = state();
  fault('lost');
  denied(await post(second),503);
  restore();
  assert(audit().length === 2 && state() === prior);
  await accept(original);
  const consumed = state();
  denied(await post(second),409);
  assert(audit().length === 2 && consumed === state());
});
