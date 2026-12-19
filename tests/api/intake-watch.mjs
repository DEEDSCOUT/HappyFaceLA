import assert from 'node:assert/strict';
import {createDb} from '../../scripts/phase2a-db.mjs';
import watch,{check} from '../../workers/intake-watch.ts';
const db=createDb();
const now=Date.parse('2026-12-18T12:00:00Z');
const at=new Date(now).toISOString();
const messages=[];
let health={lastOkMs:now,errors:0};
const env={INTAKE:db,ALERT_OWNER:{async fetch(req){
  assert.equal(req.method,'POST');
  assert.ok(req.headers.has('idempotency-key'));
  const json=await req.text();
  assert.doesNotMatch(json,/mock-unique|example|customer|payload|lead_id|evidence_ref/);
  messages.push(JSON.parse(json));
  return new Response(null,{status:204});
}},HEALTH:{async fetch(){return Response.json(health);}}};
await watch.scheduled({scheduledTime:now},env);
assert.deepEqual(messages[0].reasons,['intake_silent']);
db.sql.prepare(`INSERT INTO website_intake (website_lead_id,route,source_page,received_at,idempotency_key,key_kind,
request_fingerprint,canonical_payload_json,dispatch_state,dispatch_updated_at)
VALUES ('mock-unique','/api/lead','/contact/',?,'mock-key','client','fixture','{"leadId":"mock-unique"}','accepted',?)`).run(at,at);
assert.deepEqual((await check(env,now)).reasons,[]);
assert.equal(messages.length,1);
health={lastOkMs:now-31*60000,errors:3};
assert.deepEqual((await check(env,now)).reasons,['intake_error_spike','health_silent']);
health={lastOkMs:now,errors:0};
db.sql.exec("UPDATE website_intake SET dispatch_state='failed'");
assert.deepEqual((await check({...env,ERROR_THRESHOLD:'1'},now)).reasons,['transport_spike']);
db.sql.exec("UPDATE website_intake_effects SET state='failed',attempt_count=3,evidence_ref='test-absent' WHERE effect='owner'");
const overdue=await check({...env,HEALTH:undefined},now+61*60000);
assert.deepEqual(overdue.reasons,['transport_stalled','effects_need_review','dead_letters','health_unavailable']);
assert.equal(overdue.counts.overdue_effects,2);
assert.equal((await check({...env,INTAKE:null},now)).reasons[0],'monitor_query_or_config_failed');
assert.equal((await check({...env,ERROR_THRESHOLD:'0'},now)).reasons[0],'monitor_query_or_config_failed');
await assert.rejects(check({...env,ALERT_OWNER:undefined},now),/missing owner/);
await assert.rejects(check({...env,ALERT_OWNER:{fetch:async()=>new Response(null,{status:503})}},now),/not accepted/);
db.sql.close();
console.log('PASS monitor silence, healthy, errors, missing heartbeat, transport, stale effects, dead letters, invalid inputs and alert failures');
