import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, key, separate } from './continuity-fixture.mjs';

function ok(result, duplicate=false) {
  assert.equal(result.status,200);
  assert(result.data.ok && result.data.received && result.data.persisted && result.data.lead_id);
  assert.equal(result.data.duplicate,duplicate);
  if(duplicate) assert(!result.data.conversion_permit && !result.data.conversion_eligible);
}
function privateFailure(result,status=503) {
  assert.equal(result.status,status);
  for(const k of ['received','ok','persisted','conversion_eligible','ownerNotificationQueued',
                    'ownerNotificationSent','sheetWritten','crmPosted']) assert.equal(result.data[k],false,k);
  for(const k of ['lead_id','leadId','website_lead_id','duplicate','conversion_permit']) assert(!(k in result.data),k);
}
function kept(f, status, note='Original local inquiry') {
  const rec=f.retained().find(r=>r.status===status && JSON.parse(r.payload).canonical.notes===note);
  assert(rec,'no recoverable '+status+' copy of the original operational request');
  const c=JSON.parse(rec.payload).canonical;
  assert.equal(c.email,f.email);
  assert.equal(c.firstName,'Synthetic');
  assert.equal(c.lastName,'Customer');
  assert.equal(c.preferredContactMethod,'email');
  assert(c.consentAcknowledgement);
  assert.equal(c.intakeV2.event.eventDate,'2099-03-16');
  assert.equal(c.intakeV2.event.children,24);
  assert.equal(c.intakeV2.event.startTime,'15:00');
  assert.deepEqual(c.intakeV2.event.services,['face-painting']);
  assert(!c.wave4 && !c.gclid && !c.utmSource && !c.firstGclid && !c.submitGclid);
  return rec;
}

for(const kind of ['lead','quote']) {
  const run=(title,fn)=>test(kind+' '+title,async t=>fn(fixture(t,kind),t));
  run('stored approval never implies delivery or keeps a second private contact copy',async f=>{
    const k=key();const first=await f.send(k);
    ok(first);assert.equal(first.data.delivery_verified,false);
    f.restart();ok(await f.send(k,{}, {oldMedia:true}),true);f.count(1);
    assert.equal(f.retained().length,0);
  });
  for(const fault of ['before','offline'])run('admission '+fault+' keeps an independent private recovery record',async f=>{
    const k=key();f.stores.first.fault=fault;
    privateFailure(await f.send(k));
    f.restart();f.count(0);
    const pending=kept(f,'rescue');
    assert.equal(f.rows('rescue').length,1);
    assert.equal(await f.resume(pending.ticket),'stored');
    f.restart();f.count(1,0);
    assert.equal(f.receipts()[0].website_lead_id,pending.ticket);
    assert.equal(await f.resume(pending.ticket),'settled');
    ok(await f.send(k),true);f.count(1,0);
    assert.equal(f.retained().length,0);
  });
  run('lost admission acknowledgement is read back by exact ticket before continuing',async f=>{
    const k=key();f.stores.first.fault='after';
    ok(await f.send(k));f.restart();f.count(1);
    assert.equal(f.rows('first').length,1);
    assert.equal(f.rows('rescue').length,0);
    assert.equal(f.retained().length,0);
  });
  run('no customer retry is needed after rollback of a first receiver transaction',async f=>{
    const k=key();f.stores.receiver.fault='before';
    privateFailure(await f.send(k,{}, {grant:true}));
    f.restart();f.count(0);
    const p=kept(f,'pending');
    assert.equal(await f.resume(p.ticket),'stored');
    f.restart();f.count(1,0);
    const row=f.receipts()[0];
    assert.equal(row.website_lead_id,p.ticket);
    assert.equal(row.received_at,p.requested);
    assert.equal(row.dispatch_state,'disabled');
    assert.equal(JSON.parse(row.canonical_payload_json).email,f.email);
    assert.equal(f.rows('receiver','web_conversion_handoffs_v1').length,0);
    assert(f.rows('receiver','website_intake_effects').every(r=>r.state==='pending'));
    assert.equal(await f.resume(p.ticket),'settled');
    ok(await f.send(k,{}, {oldMedia:true,grant:true}),true);f.count(1,0);
    assert.equal(f.retained().length,0);
  });
  run('lost receiver acknowledgement reconciles without repeating a send',async f=>{
    const k=key();f.stores.receiver.fault='after';
    privateFailure(await f.send(k));
    f.restart();f.count(1,0);
    const ticket=f.receipts()[0].website_lead_id;
    assert.equal(f.receipts()[0].dispatch_state,'dispatching');
    assert.equal(await f.resume(ticket),'settled');
    assert.equal(f.retained().length,0);
    const retry=await f.send(k,{}, {oldMedia:true});ok(retry,true);
    assert.equal(retry.data.lead_id,ticket);
    assert.equal(retry.data.delivery_verified,false);
    f.count(1,0);
  });
  run('replacement does not veto the interrupted original after 72 hours',async(f,t)=>{
    const first=key(),other=key(),base=Date.now();
    t.mock.timers.enable({apis:['Date'],now:base});
    f.stores.receiver.fault='before';
    privateFailure(await f.send(first));
    privateFailure(await f.send(other),409);
    const p=kept(f,'pending');kept(f,'refused');
    f.restart();f.count(0);
    t.mock.timers.tick(72*3600*1000);
    ok(await f.send(first,{}, {oldMedia:true}));
    assert.equal(f.receipts()[0].website_lead_id,p.ticket);
    privateFailure(await f.send(other),409);
    f.restart();f.count(1);
    assert.equal(await f.resume(p.ticket),'settled');
    ok(await f.send(first),true);f.count(1);
  });
  run('a competing form cannot overtake a pending admission',async f=>{
    const k=key();f.stores.receiver.fault='before';
    privateFailure(await f.send(k));
    const other=kind==='quote'?'lead':'quote';
    privateFailure(await f.send(key(),{}, {kind:other,oldMedia:true}),409);
    f.count(0);
    const pending=kept(f,'pending');
    const blocked=kept(f,'refused');
    assert.notEqual(pending.route,blocked.route);
    assert.equal(await f.resume(blocked.ticket),'review');
    assert.equal(await f.resume(pending.ticket),'stored');
    f.count(1,0);
  });
  run('a keyless interrupted original survives an unrelated replacement and a restart',async(f,t)=>{
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    f.stores.receiver.fault='before';
    privateFailure(await f.send(undefined));
    const row=kept(f,'pending');
    privateFailure(await f.send(key()),409);
    t.mock.timers.tick(72*3600*1000);f.restart();
    assert.equal(await f.resume(row.ticket),'stored');
    f.count(1,0);
    assert.equal(f.receipts()[0].website_lead_id,row.ticket);
    assert.equal(await f.resume(row.ticket),'settled');
  });
  run('failed lookup or corrupted recovery input is never a new inquiry',async f=>{
    const k=key();f.stores.receiver.fault='before';
    privateFailure(await f.send(k));
    const {ticket}=kept(f,'pending');
    f.stores.first.sql.prepare("UPDATE intake_continuity_v1 SET payload=replace(payload,'Synthetic','Altered') WHERE ticket=?").run(ticket);
    assert.equal(await f.resume(ticket),'review');
    assert.equal(await f.resume('not-a-ticket'),'review');
    f.count(0);assert.equal(f.retained().length,1);
  });
  run('same-key changed notes are private without invalidating the original',async f=>{
    const k=key();ok(await f.send(k));
    const changed='Additional flowers requested';
    privateFailure(await f.send(k,{specialRequests:changed}),409);
    const hold=kept(f,'held',changed);f.restart();
    assert.equal(await f.resume(hold.ticket),'review');
    ok(await f.send(k),true);f.count(1);
  });
  for(const change of [{zip:'90002'},{venueName:'Synthetic Pavilion'}])run('preserve separate '+Object.keys(change)[0]+' correction after day boundary',async(f,t)=>{
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const k=key(),b=key();ok(await f.send(k));
    privateFailure(await f.send(b,change),409);
    const hold=kept(f,'refused');const prop=Object.keys(change)[0];
    assert.equal(JSON.parse(hold.payload).canonical.intakeV2.event[prop],change[prop]);
    f.restart();t.mock.timers.tick(86_400_001);
    privateFailure(await f.send(b,change),409);f.count(1);
    assert.equal(await f.resume(hold.ticket),'review');
    ok(await f.send(separate(),change));f.count(2);
  });
  run('changed count with a fresh key stays separate from a pending original',async f=>{
    const k=key();f.stores.receiver.fault='before';
    privateFailure(await f.send(k));const pending=kept(f,'pending');
    ok(await f.send(key(),{children:20}));
    ok(await f.send(key(),{specialRequests:'Independent event'}));
    assert.equal(await f.resume(pending.ticket),'stored');f.count(3,2);
  });
  run('uncertain backup request cannot be overtaken by a second key',async f=>{
    f.stores.first.fault='before';
    privateFailure(await f.send(key()));
    const pending=kept(f,'rescue');f.restart();
    privateFailure(await f.send(key()),409);
    assert.equal(await f.resume(pending.ticket),'stored');
    f.count(1,0);kept(f,'refused');
  });
  run('simultaneous recovery of one ticket cannot enqueue two sets of effects',async f=>{
    f.stores.receiver.fault='before';
    privateFailure(await f.send(key()));const pending=kept(f,'pending');
    const results=await Promise.all([f.resume(pending.ticket),f.resume(pending.ticket)]);
    assert(results.includes('stored'));assert(results.every(result=>result==='settled'||result==='stored'));
    f.restart();f.count(1,0);
    assert.equal(f.retained().length,0);
  });
  run('both private stores unavailable returns failure with zero business writes',async f=>{
    f.stores.first.fault='before';f.stores.rescue.fault='before';
    privateFailure(await f.send(key()));f.count(0);
    assert.equal(f.retained().length,0,'no durable storage means this submission is unrecoverable');
  });
  run('an incomplete pair cannot silently fall back to unguarded delivery',async f=>{
    privateFailure(await f.send(key(),{}, {env:{INTAKE_RESCUE_D1:undefined}}));
    f.count(0);assert.equal(f.retained().length,1);
  });
}
