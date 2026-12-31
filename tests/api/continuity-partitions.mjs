import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture, key, separate} from './continuity-fixture.mjs';

const offline = {
  prepare() { throw Error('Independent store disconnected'); },
  async batch() { throw Error('Independent store disconnected'); },
};
function withheld(result, status) {
  assert.equal(result.status, status);
  assert.equal(result.data.received, false);
  assert.equal(result.data.conversion_eligible, false);
  assert.equal(result.data.ownerNotificationSent, false);
  assert(!result.data.conversion_permit && !result.data.lead_id);
}
function pauseOnce(store) {
  let resume, signal;
  const gate = new Promise(resolve => { resume = resolve; });
  const started = new Promise(resolve => { signal = resolve; });
  const previous = store.batch;
  store.batch = async steps => {
    store.batch = previous;
    signal();
    await gate;
    return previous(steps);
  };
  return {started, resume};
}

for (const kind of ['lead','quote']) {
  const other = kind === 'lead' ? 'quote' : 'lead';
  const run = (title, fn) => test(kind + ' ' + title, t => fn(fixture(t,kind),t));


  const firstDown={env:{INTAKE_CONTINUITY_D1:offline}};
  const rescueDown={env:{INTAKE_RESCUE_D1:offline}};
  const disabled={env:{PHASE2A_DISPATCH_ENABLED:'false'}};
  const ledger='intake_continuity_v1';
  const backup=(f,ticket)=>f.rows('rescue').find(r=>r.ticket===ticket);
  const original=(f,ticket)=>f.rows('first').find(r=>r.ticket===ticket);
  function proof(f,ticket) {
    const source=original(f,ticket),copy=backup(f,ticket);
    assert(source && copy);
    assert.equal(source.status,'settled');
    assert.equal(source.payload,null);
    assert.deepEqual(copy,source);
    assert.equal(original(f,'restored.'+ticket)?.status,'settled');
    assert.equal(backup(f,'restored.'+ticket),undefined);
  }

  for(const mode of ['matching','same key correction','other key','keyless']) {
    for(const reverse of [false,true]) run('no invented order across split stores '+mode+' reverse '+reverse,async f=>{
      const id=mode==='keyless'?undefined:key(), second=mode==='other key'?key():id;
      const edited=mode.endsWith('correction')||mode==='other key';
      withheld(await f.send(id,{},firstDown),503);
      const a=f.rows('rescue')[0].ticket;
      withheld(await f.send(second,edited?{zip:'90002'}:{},rescueDown),503);
      const b=f.rows('first')[0].ticket;
      assert.notEqual(a,b);
      f.restart();
      for(const ticket of reverse?[b,a]:[a,b]) assert.equal(await f.resume(ticket),'review');
      assert([409,503].includes((await f.send(id)).status));
      f.restart();
      assert.equal(await f.resume(a),'review');
      assert.equal(await f.resume(b),'review');
      for (const [ticket,zip] of [[a,'90001'],[b,edited?'90002':'90001']]) {
        const c=JSON.parse(f.retained().find(r=>r.ticket===ticket).payload).canonical;
        assert.equal(c.leadId,ticket);
        assert.equal(c.email,f.email);
        assert.equal(c.intakeV2.event.zip,zip);
      }
      f.count(0);
    });
  }

  run('two identical backup-outage attempts recover exactly one original with stable browser retries',async f=>{
    const id=key();
    for(let i=0;i<2;i++)withheld(await f.send(id,{},rescueDown),503);
    const ticket=f.retained()[0].ticket;
    f.restart();
    for(let i=0;i<2;i++){
      const answer=await f.send(id);
      assert.equal(answer.status,200);
      assert.equal(answer.data.duplicate,i===1);
      assert.equal(answer.data.lead_id,ticket);
      f.restart();
    }
    assert.equal(f.retained().length,0);
    f.count(1,1);
  });

  run('identical keyless correction keeps one review copy without disclosing ownership',async f=>{
    const result=await f.send(key());
    assert.equal(result.status,200);
    for(let i=0;i<3;i++) withheld(await f.send(undefined,{zip:'90002'},{kind:other}),409);
    f.restart();
    assert.equal(f.retained().length,1);
    const [held]=f.retained();
    assert.equal(held.status,'refused');
    assert.equal(JSON.parse(held.payload).canonical.intakeV2.event.zip,'90002');
    assert.equal(await f.resume(held.ticket),'review');
    f.count(1);
  });

  for(const stall of [false,true]) run('separate ticket survives two interruptions, stalled primary '+stall,async f=>{
    const id=key(), next=separate();
    let a,first,gate;
    if(stall){
      gate=pauseOnce(f.stores.first);
      first=f.send(id);
      await gate.started;
      a=f.rows('rescue')[0].ticket;
    }else{
      f.stores.receiver.fault='before';
      withheld(await f.send(id),503);
      a=f.retained()[0].ticket;
    }
    let second;
    try {
      f.stores.receiver.fault='before';
      second=await f.send(next,{},{kind:other});
    }finally{gate?.resume()}
    if(stall) assert.equal((await first).status,200);
    withheld(second,503);
    const b=f.retained().find(r=>r.ticket!==a);
    assert(b);
    assert.equal(JSON.parse(b.payload).identity.separateFrom,a);
    f.restart();
    assert.equal(await f.resume(b.ticket),'stored');
    f.restart();
    assert.equal(await f.resume(a),stall?'settled':'stored');
    assert.equal((await f.send(id)).data.lead_id,a);
    assert.equal((await f.send(next,{},{kind:other})).data.lead_id,b.ticket);
    assert.equal(JSON.parse(f.receipts().find(r=>r.website_lead_id===b.ticket).canonical_payload_json).separateFromPending,a);
    f.count(2,Number(stall));
    assert.equal(f.retained().length,0);
  });

  run('private receiver only dispatches after reading a complete projection',async f=>{
    f.stores.receiver.sql.exec("CREATE TRIGGER missing_owner AFTER INSERT ON website_intake_effects "+
      "WHEN NEW.effect='owner' BEGIN DELETE FROM website_intake_effects WHERE website_lead_id=NEW.website_lead_id AND effect=NEW.effect; END");
    const id=key();
    withheld(await f.send(id),503);
    f.restart();
    assert.equal(f.receipts().length,1);
    assert.equal(f.retained().length,1);
    assert.equal(await f.resume(f.receipts()[0].website_lead_id),'review');
    // Repair the isolated projection to measure the delivery counter.
    f.stores.receiver.sql.exec("DROP TRIGGER missing_owner; INSERT INTO website_intake_effects "+
      "(website_lead_id,effect,state,updated_at) SELECT website_lead_id,'owner','pending',received_at FROM website_intake");
    f.count(1,0);
  });

  run('original transport disabled stays disabled after enabling',async f=>{
    const id=key();
    f.stores.receiver.fault='before';
    withheld(await f.send(id,{},disabled),503);
    const {ticket}=f.retained()[0];
    f.restart();
    const answer=await f.send(id);
    assert.equal(answer.status,200);
    assert.equal(answer.data.lead_id,ticket);
    assert.equal(answer.data.ownerNotificationQueued,false);
    assert.equal(f.receipts()[0].dispatch_state,'disabled');
    assert(!original(f,'restored.'+ticket));
    if(kind==='quote')assert.equal(f.rows('receiver','quote_requests')[0].owner_notification_queued,0);
    f.count(1,0);
  });

  run('a configuration change cannot silently suppress the original delivery',async f=>{
    const id=key();
    f.stores.receiver.fault='before';
    withheld(await f.send(id),503);
    const {ticket}=f.retained()[0];
    f.restart();
    withheld(await f.send(id,{},disabled),503);
    assert(f.retained().some(r=>r.ticket===ticket));
    f.count(0,0);
    assert.equal(await f.resume(ticket),'stored');
    proof(f,ticket);
    f.count(1,0);
  });

  for(const phase of ['after-commit','before-rescue','before-proof']) run('recipient recovery after '+phase,async f=>{
    const id=key();
    f.stores.receiver.fault='before';
    withheld(await f.send(id),503);
    const {ticket}=f.retained()[0];
    if(phase==='after-commit') f.stores.receiver.fault='after';
    else {
      const destination=phase==='before-rescue'?f.stores.rescue:f.stores.first;
      destination.sql.exec('CREATE TRIGGER block_marker BEFORE INSERT ON '+ledger+
        " WHEN NEW.status='settled' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END");
    }
    assert(['review','pending'].includes(await f.resume(ticket)));
    assert(f.retained().some(r=>r.ticket===ticket));
    for(const name of ['first','rescue'])f.stores[name].sql.exec('DROP TRIGGER IF EXISTS block_marker');
    f.restart();
    const retry=await f.send(id);
    assert.equal(retry.status,200);
    assert.equal(retry.data.lead_id,ticket);
    assert.equal(retry.data.duplicate,true);
    assert.equal(retry.data.ownerNotificationQueued,false);
    assert.equal(retry.data.ownerNotificationSent,false);
    assert.equal(JSON.parse(f.receipts()[0].canonical_payload_json).restoredIntake,1);
    assert.equal(await f.resume(ticket),'settled');
    if(kind==='quote')assert.equal(f.rows('receiver','quote_requests')[0].owner_notification_queued,0);
    proof(f,ticket);
    f.count(1,0);
    assert.equal(f.retained().length,0);
  });

  run('lost retirement update cannot be certified',async f=>{
    const id=key();
    f.stores.receiver.fault='before';
    withheld(await f.send(id),503);
    const {ticket}=f.retained()[0];
    f.stores.first.sql.exec("CREATE TRIGGER skip_finish BEFORE UPDATE ON "+ledger+
      " WHEN NEW.status='settled' BEGIN SELECT RAISE(IGNORE); END");
    assert.equal(await f.resume(ticket),'review');
    assert(f.retained().some(r=>r.ticket===ticket));
    f.stores.first.sql.exec('DROP TRIGGER skip_finish');
    f.restart();
    assert.equal(await f.resume(ticket),'settled');
    proof(f,ticket);
    f.count(1,0);
  });

  for(const drift of ['missing backup','changed backup','missing effect','missing projection','missing proof','unrelated receipt']) {
    run('previously settled recovery rechecks '+drift,async f=>{
      f.stores.receiver.fault='before';
      withheld(await f.send(key()),503);
      const {ticket}=f.retained()[0];
      assert.equal(await f.resume(ticket),'stored');
      const [store,sql]={
        'missing backup':['rescue','DELETE FROM '+ledger],
        'changed backup':['rescue',"UPDATE "+ledger+" SET requested='2000-01-01'"],
        'missing effect':['receiver',"DELETE FROM website_intake_effects WHERE effect='sheet'"],
        'missing projection':['receiver',"UPDATE website_intake_capacity SET requested_end_time='13:00'"],
        'missing proof':['first',"DELETE FROM "+ledger+" WHERE ticket LIKE 'restored.%'"],
        'unrelated receipt':['receiver',"UPDATE website_intake SET canonical_payload_json=json_set(canonical_payload_json,'$.notes','Other')"],
      }[drift];
      assert.equal(f.stores[store].sql.prepare(sql).run().changes,1);
      f.restart();
      assert.equal(await f.resume(ticket),'review');
      assert.equal(f.receipts().length,1);
    });
  }

  run('concurrent keyless recovery reopens one ticket before recording a refusal',async f=>{
    f.stores.receiver.fault='before';
    withheld(await f.send(undefined),503);
    const {ticket}=f.retained()[0];
    const statuses=await Promise.all([f.resume(ticket),f.resume(ticket)]);
    assert(statuses.includes('stored'));
    assert(statuses.every(value=>value==='stored'||value==='settled'));
    f.restart();
    proof(f,ticket);
    assert.equal(await f.resume(ticket),'settled');
    withheld(await f.send(undefined),409);
    f.count(1,0);
  });
}
