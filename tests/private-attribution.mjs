import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createDb } from '../scripts/phase2a-db.mjs';
import { lookupAttribution } from '../scripts/private-attribution.mjs';
import { syntheticGrant as consent } from './wave4-server-fixtures.mjs';

const migration = name => readFileSync(new URL('../migrations/d1/' + name + '.sql',import.meta.url),'utf8');
function fixture(t, changes={}) {
  const intake = createDb().sql, outcome = new DatabaseSync(':memory:');
  t.after(()=>{intake.close();outcome.close();});
  intake.exec(migration('0009_web_conversion_handoffs'));
  outcome.exec(migration('0006_outcome_measurement_sidecar'));
  const id = crypto.randomUUID();
  const at = Date.now()-1000, time = new Date(at).toISOString();
  const first = {at:at-5000,params:{gbraid:'TEST-OLD',utm_source:'testsearch',utm_campaign:'original'}};
  const latest = {at:at-50,params:{gclid:'TEST-NEW',utm_source:'second',gad_unused:'label'}};
  const wave4 = {consent,first,latest,...changes.wave4};
  const payload = {leadId:id,consentAcknowledgement:true,isInternalTest:false,duplicateOfLeadId:null,
    intakeV2:{inquiryType:'quote'},wave4,...changes.receipt};
  intake.prepare(`INSERT INTO website_intake(website_lead_id,route,source_page,received_at,idempotency_key,
    key_kind,request_fingerprint,canonical_payload_json,dispatch_state,dispatch_updated_at)
    VALUES(?,'/api/lead','/contact/',?,'test','client','test',?,'disabled',?)`).run(id,time,JSON.stringify(payload),time);
  if (!changes.missing) outcome.prepare(`INSERT INTO lead_attribution_v1
    (source_system,source_lead_id,submitted_at,gclid,gbraid,wbraid,capture_version,created_at,record_sha256,capture_state)
    VALUES(?,?,?,?,?,?,'ATTRIBUTION_CAPTURE_V1',?,?,?)`).run(changes.system??'HFLA_WEB_LEAD',id,time,
      changes.other?'TEST-OTHER':wave4.latest.params.gclid??null,wave4.latest.params.gbraid??null,
      changes.quarantine?'TEST-BOTH':wave4.latest.params.wbraid??null,time,'a'.repeat(64),
      changes.quarantine?'QUARANTINED':'CAPTURED');
  intake.exec('PRAGMA query_only=ON'); outcome.exec('PRAGMA query_only=ON');
  const config = {HFLA_MEASUREMENT_READ_TOKEN:crypto.randomUUID(),HFLA_CF_ACCOUNT_ID:'b'.repeat(32),
    HFLA_AVAILABILITY_D1_ID:crypto.randomUUID(),HFLA_OUTCOME_D1_ID:crypto.randomUUID()};
  const old = {...process.env};
  Object.assign(process.env,config);
  t.after(()=>{for(const k of Object.keys(config))if(k in old)process.env[k]=old[k];else delete process.env[k];});
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const {sql,params}=JSON.parse(options.body);
    const db=calls.length===0?intake:outcome;
    const target=db===intake?config.HFLA_AVAILABILITY_D1_ID:config.HFLA_OUTCOME_D1_ID;
    calls.push(sql);
    assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+config.HFLA_CF_ACCOUNT_ID+'/d1/database/'+target+'/query');
    assert.equal(options.headers.authorization,'Bearer '+config.HFLA_MEASUREMENT_READ_TOKEN);
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    assert.match(sql,/^SELECT [^;]+$/);
    assert(!sql.includes(id) && params[0]===id);
    const results=db.prepare(sql).all(...params);
    return Response.json({success:true,result:[{success:true,meta:{rows_written:0},results}]});
  });
  const auth={website_lead_id:id,purpose:'measurement',expiresAt:Date.now()+10000,globalPrivacyControl:false,consent};
  return {auth,id,calls,read:(check=()=>auth)=>lookupAttribution(id,check)};
}

for(const key of ['gclid','gbraid','wbraid']) test('single authenticated record, two separate touches, '+key,async t=>{
  const latest={at:Date.now()-3000,params:{[key]:'TEST-NEW',utm_medium:'second',gad_unused:'label'}};
  const f=fixture(t,{wave4:{latest}});
  const result=await f.read();
  assert.equal(f.calls.length,2);
  assert.deepEqual(result,{website_lead_id:f.id,
    first_touch:{gclid:null,gbraid:'TEST-OLD',wbraid:null,utm_source:'testsearch',utm_campaign:'original'},
    latest_touch:{gclid:null,gbraid:null,wbraid:null,[key]:'TEST-NEW',utm_medium:'second'}});
});

test('missing credential, invalid identity, expired consent, GPC or unauthorized purpose prevents any read',async t=>{
  const f=fixture(t);
  assert.equal(await lookupAttribution("x' OR 1=1",()=>f.auth),null);
  assert.equal(await lookupAttribution(f.id),null);
  for(const change of [{website_lead_id:'wrong'},{expiresAt:Date.now()-1},{purpose:'other'},
      {globalPrivacyControl:true},{globalPrivacyControl:undefined},
      ...['analytics_storage','ad_storage','ad_user_data'].map(k=>({consent:{...consent,[k]:'denied'}}))]){
    assert.equal(await f.read(()=>({...f.auth,...change})),null);
  }
  delete process.env.HFLA_MEASUREMENT_READ_TOKEN;
  assert.equal(await f.read(),null);
  assert.equal(f.calls.length,0);
});

for(const [title,change] of Object.entries({
  'original grant absent':{wave4:{consent:{...consent,ad_user_data:'denied'}}},
  'non-quote':{receipt:{intakeV2:{inquiryType:'general'}}},
  'internal test':{receipt:{isInternalTest:true}},
  'duplicate':{receipt:{duplicateOfLeadId:'other'}},
  'missing capture':{missing:true},'quarantine':{quarantine:true},
  'wrong source':{system:'HFLA_PLAN_MY_PARTY'},'different identifier':{other:true},
  'mixed first-touch identifiers':{wave4:{first:{at:Date.now()-6000,params:{wbraid:'TEST-A',gclid:'TEST-B'}}}},
  'masked placeholder':{wave4:{first:{at:Date.now()-6000,params:{gclid:'[present]'}}}},
  'unsafe label':{wave4:{first:{at:Date.now()-6000,params:{utm_source:'fixture@example.test'}}}},
}))test('private lookup refuses '+title,async t=>{
  const f=fixture(t,change);
  assert.equal(await f.read(),null);
  assert(f.calls.length>0);
});

test('revocation during the read withholds the result',async t=>{
  const f=fixture(t);
  assert.equal(await f.read(()=>f.calls.length?null:f.auth),null);
  assert.equal(f.calls.length,2);
});
