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

  run('healthy primary preserves the first request during a rescue outage', async f => {
    const client = key();
    withheld(await f.send(client, {}, {env:{INTAKE_RESCUE_D1:offline}}),503);
    f.restart();
    f.count(0);
    const [r] = f.retained();
    assert(r && JSON.parse(r.payload).canonical.email === f.email);
    assert.equal(await f.resume(r.ticket),'stored');
    assert.equal(await f.resume(r.ticket),'settled');
    assert.equal((await f.send(client)).data.lead_id,r.ticket);
    f.count(1,0);
  });

  for (const mode of ['matching','different','keyless']) {
    for (const reverse of [false,true]) run(mode+' primary outage replays, reverse '+reverse, async f => {
      const original = mode === 'keyless' ? undefined : key();
      const next = mode === 'different' ? key() : original;
      for (const request of [original,next]) {
        withheld(await f.send(request, {}, {env:{INTAKE_CONTINUITY_D1:offline}}),503);
      }
      f.restart();
      f.count(0,0);
      const rows = f.retained();
      assert(rows.length && rows.length <= 2);
      const ticket = rows[0].ticket;
      for (const row of reverse ? rows.reverse() : rows) await f.resume(row.ticket);
      f.restart();
      assert.equal(await f.resume(ticket),'settled');
      assert.equal(f.receipts()[0].website_lead_id,ticket);
      if (original) assert.equal((await f.send(original)).data.lead_id,ticket);
      else withheld(await f.send(undefined),409);
      if (mode === 'different') withheld(await f.send(next),409);
      f.count(1,0);
    });
  }

  run('two unavailable primary attempts followed by customer retry settle the original once',async f=>{
    const id=key();
    for(let i=0;i<2;i++) withheld(await f.send(id,{}, {env:{INTAKE_CONTINUITY_D1:offline}}),503);
    const ticket=f.retained()[0].ticket;
    f.restart();
    const a=await f.send(id);
    assert.equal(a.status,200);
    assert.equal(a.data.lead_id,ticket);
    assert.equal((await f.send(id)).data.duplicate,true);
    f.count(1,1);
    assert.equal(f.retained().length,0);
  });

  run('first durable reservation prevails while downstream admission is stalled',async f=>{
    const pause=pauseOnce(f.stores.first);
    const earlier=f.send(key());
    await pause.started;
    let later;
    try { later=await f.send(key(), {zip:'90002'}, {kind:other}); }
    finally { pause.resume(); }
    const original=await earlier;
    withheld(later,409);
    assert.equal(original.status,200);
    f.restart();
    assert.equal(JSON.parse(f.receipts()[0].canonical_payload_json).intakeV2.event.zip,'90001');
    assert(f.retained().some(r=>JSON.parse(r.payload).canonical.intakeV2.event.zip==='90002'));
    f.count(1);
  });

  run('explicit separate submission does not cancel an earlier interrupted one',async f=>{
    f.stores.receiver.fault='before';
    const original=key();
    withheld(await f.send(original),503);
    const ticket=f.retained()[0].ticket;
    const second=await f.send(separate(), {}, {kind:other});
    assert.equal(second.status,200);
    f.restart();
    assert.equal(await f.resume(ticket),'stored');
    assert.equal((await f.send(original)).data.lead_id,ticket);
    assert.notEqual(second.data.lead_id,ticket);
    assert.equal(await f.resume(ticket),'settled');
    f.count(2,1);
  });

  run('identical refusals coalesce and leave the original and its correction recoverable',async(f,t)=>{
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const first=key(),retry=key();
    assert.equal((await f.send(first)).status,200);
    for(let i=0;i<4;i++){
      withheld(await f.send(retry,{zip:'90002'},{kind:other}),409);
      t.mock.timers.tick(100*86_400_000);
    }
    f.restart();
    assert.equal(f.retained().length,1);
    assert.equal(JSON.parse(f.retained()[0].payload).canonical.intakeV2.event.zip,'90002');
    assert.equal((await f.send(first)).data.duplicate,true);
    f.count(1);
  });

  for (const defect of ['email','effects','capacity',...(kind==='quote'?['quote']:[])]) {
    run('exact recovery proof rejects inconsistent '+defect, async f=>{
      const id=key();
      f.stores.receiver.fault='after';
      withheld(await f.send(id),503);
      const ticket=f.retained()[0].ticket;
      const sql={
        email:"UPDATE website_intake SET canonical_payload_json=json_set(canonical_payload_json,'$.email','changed@example.test')",
        effects:"DELETE FROM website_intake_effects WHERE effect='owner'",
        capacity:"UPDATE website_intake_capacity SET participating_children=22",
        quote:"UPDATE quote_requests SET customer_email='changed@example.test'",
      };
      f.stores.receiver.sql.exec(sql[defect]);
      f.restart();
      assert.equal(await f.resume(ticket),'review');
      const retry=await f.send(id);
      assert(retry.status>=400);
      assert(!retry.data.lead_id && !retry.data.delivery_verified);
      assert.equal(f.receipts().length,1);
      assert(f.retained().some(r=>r.ticket===ticket && JSON.parse(r.payload).canonical.email===f.email));
    });
  }

  run('a recovered first receipt does not assert an owner send was queued',async f=>{
    const id=key();
    f.stores.receiver.fault='before';
    withheld(await f.send(id),503);
    const {ticket}=f.retained()[0];
    assert.equal(await f.resume(ticket),'stored');
    f.restart();
    const retry=await f.send(id);
    assert.equal(retry.data.lead_id,ticket);
    assert.equal(retry.data.ownerNotificationQueued,false);
    assert.equal(retry.data.ownerNotificationSent,false);
    assert.equal(retry.data.delivery_verified,false);
    f.count(1,0);
  });
}

test('quote legacy lookup must be freshly verified on the same capability after interruption',async t=>{
  const f=fixture(t,'quote'),id=key(),r=f.stores.receiver;
  const ordinary=r.prepare;
  r.prepare=(q,...args)=>{
    if(q.includes('SELECT 1 FROM quote_requests WHERE idempotency_key'))throw Error('Unknown legacy result');
    return ordinary(q,...args);
  };
  withheld(await f.send(id),503);
  const ticket=f.retained()[0].ticket;
  f.restart();
  assert.equal(await f.resume(ticket),'review');
  withheld(await f.send(key()),409);
  const retry=await f.send(id);
  assert.equal(retry.status,200);
  assert.equal(retry.data.lead_id,ticket);
  assert.equal(await f.resume(ticket),'settled');
  f.count(1,1);
});
