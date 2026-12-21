import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {prepareCutoff} from './processor.mjs';
import {makeProducer} from './producer.mjs';
import {payment,now,hist,snapshot,replica,withProcessor} from './offline.mjs';

let db;
const pi='payment_intent.succeeded',cs='checkout.session.completed';
const counts=async(d,...expected)=>assert.deepEqual((await snapshot(d)).counts,expected);
before(async()=>{db=await replica(['GUARD','DEFER','DIRECT','CHECKOUT','RACE','CONCURRENT','ADMIT',
  'LATE','SHIFT','SPLIT','PART','DRIFT','UNKNOWN','CHANGED','NOKEY','OLD','UNSURE','REVERSED'])});
after(async()=>{if(db)await db.close()});
test('C10.2 stamp requires future whole UTC seconds. No default, fractional or offset time',()=>{
  const iso=t=>new Date(t*1000).toISOString().replace('.000Z','Z');
  const t=now();assert.equal(prepareCutoff(iso(t+120)).epoch,t+120);
  for(const bad of [undefined,iso(t),iso(t-1),iso(t+30).replace('Z','+00:00'),new Date().toISOString()])
    assert.throws(()=>prepareCutoff(bad));
});
test('C10.2 rejects the legacy 7-read / 44-write key, extra access and stale fingerprints before transport',()=>{
  const x=payment(db.GUARD,'ReadScope');
  for(const change of [{writes:44,reads:[...x.audit.reads,'extra']},{writes:1},{newDedicated:false},
    {reads:x.audit.reads.slice(1)},{reads:[...x.audit.reads,'extra']},{connected:1},{fingerprint:'0'.repeat(64)}]){
    assert.throws(()=>makeProducer({...x.config(),audit:{...x.audit,...change}}),/processor-grants/);
  }
  assert.equal(x.stats.calls,0);
});
test('C10.2 only distinct sources and immutable booking and issuer authorizations are accepted',async()=>{
  const x=payment(db.GUARD,'Authority');
  const cfg=x.config();
  assert.throws(()=>makeProducer({...cfg,issueSource:cfg.bookingSource}),/separation/);
  await assert.rejects(makeProducer({...cfg,bookingApprovals:[]})(x.b.installment),/unapproved/);
  const pinned=makeProducer(cfg);
  x.b.service++;
  await assert.rejects(pinned(x.b.installment),/authority-changed/);
  x.b.service--;x.i.custody='sent';
  await assert.rejects(pinned(x.b.installment),/authority-changed/);
  await assert.rejects(x.enroll(),/authority/);
  assert.equal(x.stats.calls,0);
});
test('C10.2 protected historical bookings, processor IDs, payment IDs, 245 and 244 are refused',async()=>{
  for(const r of hist){
    const x=payment(db.GUARD,'History');
    for(const field of ['booking','payment','intent','secondary']) {
      const y=payment(db.GUARD,'History');
      if(field==='booking'||field==='payment')y.b[field]=y.i[field]=r[field];
      else y.b.installment=y.i.installment=r[field];
      await assert.rejects(y.enroll(),/consumed/);
      assert.equal(y.stats.calls,0);
    }
    x.i.intent=r.intent;
    await assert.rejects(x.enroll(),/consumed/);
  }
  await assert.rejects(payment(db.GUARD,'Retired',{suffix:'244',gross:120000}).enroll(),/identity/);
  const x=payment(db.GUARD,'BadHistory');
  assert.throws(()=>makeProducer({...x.config(),history:hist.slice(1)}),/history-count/);
  x.plan.historyRoot='0'.repeat(64);assert.throws(()=>x.enroll(),/history-pin/);
  await counts(db.GUARD,0,0,0,0);
});
test('C10.2 rejects stale authority, overcollection, expired window, payment already issued and wrong binding',async()=>{
  for (const [field,value,code] of [['asOf',now()-70,'expired'],['total',50,'balance'],['currency','eur','authority'],
    ['remaining',5,'balance'],['service',0,'balance'],['reimbursement',50,'balance'],['state','paid','authority'],
    ['column','Y','column'],['service',1.5,'balance']]){
    const f=payment(db.GUARD,'Invalid'); f.b[field]=value;
    await assert.rejects(f.enroll(),new RegExp(code));
  }
  const f=payment(db.GUARD,'Expired');
  f.b.expires=f.i.expires=now()-1;await assert.rejects(f.enroll(),/expired/);
  f.plan.outbox='enabled';assert.throws(()=>f.enroll(),/configuration/);
  f.plan.outbox='disabled';f.plan.epoch=now()+200;await assert.rejects(f.enroll(),/inactive/);
  await counts(db.GUARD,0,0,0,0);
});
test('C10.2 processor and cutoff validations reject an old linked session despite a new PI',async()=>{
  for(const [name,edit] of [
    ['prior',x=>x.session.created=x.plan.epoch-1],
    ['identity',x=>x.session.payment_intent='pi_Mismatch'],
    ['old-detail',x=>x.sessions.data=[{...x.session,created:x.plan.epoch-1}]],
    ['truncated',x=>x.sessions.has_more=true],
    ['multiple',x=>x.sessions.data.push({...x.session})],
    ['missing',x=>x.sessions.data=[]],
    ['session-late',x=>x.session.expires_at=x.b.expires+1],
    ['existing-link',x=>x.session.payment_link='existing'],
    ['previous',x=>x.charges.data.push(x.charge)],
    ['mode',x=>x.api['/v1/balance'].livemode=false],
    ['account',x=>x.api['/v1/account'].id='acct_Wrong'],
    ['failure',x=>x.stats.deny=true],
    ['attempt',x=>x.intent.latest_charge=x.charge.id],
    ['amount',x=>x.intent.amount=5],
    ['confirmed',x=>x.success()]]){
    const x=payment(db.GUARD,'Reject',{kind:'linked'});
    edit(x);await assert.rejects(x.enroll(),undefined,name);
    assert.equal(x.stats.breaches,0);
  }
  const y=payment(db.GUARD,'Hidden',{kind:'direct'});y.sessions.data=[y.session];
  await assert.rejects(y.enroll(),/session-count/);
  await counts(db.GUARD,0,0,0,0);
});
test('C10.2 pre-confirmation Checkout without a PI, PI first 202, retry 200 and related 200',async()=>{
  const x=payment(db.DEFER,'Deferred');
  assert.equal(x.session.payment_intent,null);
  assert.deepEqual(await x.enroll(),{enrolled:true,writeback:false});
  await counts(db.DEFER,1,0,0,0);
  x.success();
  await withProcessor(x,async()=>{
    assert.equal(await x.send(pi),202);
    const first=await snapshot(db.DEFER);assert.deepEqual(first.counts,[1,1,1,1]);
    assert.equal(await x.send(pi),200);assert.equal(await x.send(cs),200);
    assert.deepEqual(await snapshot(db.DEFER),first);
  });
});
test('C10.2 Checkout first and related PI second share the same durable enrollment',async()=>{
  const x=payment(db.CHECKOUT,'Checkout',{kind:'linked'});
  await x.enroll();x.success();
  await withProcessor(x,async()=>assert.deepEqual([await x.send(cs),await x.send(pi)],[202,200]));
  await counts(db.CHECKOUT,1,1,1,1);
});
test('C10.2 direct prepayment PI with no Session credits once and rejects an invented link',async()=>{
  const x=payment(db.DIRECT,'Direct',{kind:'direct'});
  await x.enroll();x.success();
  await withProcessor(x,async()=>assert.deepEqual([await x.send(pi),await x.send(pi),await x.send(cs)],[202,200,400]));
  await counts(db.DIRECT,1,1,1,1);
});
test('C10.2 old or truncated linked session detected by the receiver after enrollment',async()=>{
  const x=payment(db.OLD,'OldAfter');
  await x.enroll();x.success();
  await withProcessor(x,async()=>{
    x.session.created=x.plan.epoch-1;assert.equal(await x.send(pi),400);
    assert.equal(await x.send(cs),400);x.session.created=x.intent.created;
    x.sessions.has_more=true;assert.equal(await x.send(pi),400);
    x.sessions.has_more=false;assert.equal(await x.send(pi,{created:x.plan.epoch-1}),400);
    x.sessions.data=[{...x.session,created:x.plan.epoch-1}];assert.equal(await x.send(pi),400);
  });
  await counts(db.OLD,1,0,0,0);
});
test('C10.2 unmatched 409, invalid signature 400, restricted key mismatch 503, dark 503',async()=>{
  const x=payment(db.NOKEY,'Unmatched');x.success();
  await withProcessor(x,async()=>{
    assert.equal(await x.send(pi),409);
    assert.equal(await x.send(pi,{tamper:true}),400);
    const initial=x.stats.calls;
    assert.equal(await x.send(pi,{env:{HFLA_STRIPE_READER_SHA256:'a'.repeat(64)}}),503);
    assert.equal(await x.send(pi,{env:{HFLA_STRIPE_ENROLLMENT:'other'}}),503);
    assert.equal(await x.send(pi,{env:{HFLA_STRIPE_WEBHOOK_MODE:'dark'}}),503);
    assert.equal(x.stats.calls,initial);
  });
  await counts(db.NOKEY,0,0,0,0);
});
test('C10.2 two simultaneous distinct reservations on one balance have a single winner',async()=>{
  const a=payment(db.ADMIT,'WinnerA'), b=payment(db.ADMIT,'WinnerB');
  const results=await Promise.allSettled([a.enroll(),b.enroll()]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.filter(r=>r.reason?.message==='conflict').length,1);
  await counts(db.ADMIT,1,0,0,0);
});
test('C10.2 concurrent Checkout and PI deliveries produce one ledger entry and disabled outbox',async()=>{
  const x=payment(db.CONCURRENT,'Parallel');
  await x.enroll();x.success();
  await withProcessor(x,async()=>assert.deepEqual((await Promise.all([x.send(pi),x.send(cs),x.send(pi)])).sort(),[200,200,202]));
  await counts(db.CONCURRENT,1,1,1,1);
});
test('C10.2 no enrollment on a stale authority, partial registry read or balance drift',async()=>{
  const x=payment(db.DRIFT,'Drift');let n=0;
  await assert.rejects(x.enroll({bookingSource:()=>++n===1?x.b:{...x.b,revision:'changed'}}),/authority-changed/);
  await assert.rejects(payment(db.DRIFT,'Prior',{total:200,prior:100}).enroll(),/conflict/);
  await counts(db.DRIFT,0,0,0,0);
});
test('C10.2 ambiguous reservation acknowledgment never authorizes a blind release',async()=>{
  const x=payment(db.UNSURE,'Unclear');
  const d={prepare:q=>db.UNSURE.prepare(q),batch:async s=>{await db.UNSURE.batch(s);throw Error('lost')}};
  await assert.rejects(x.enroll({db:d}),/uncertain-verify-only/);
  await assert.rejects(x.enroll(),/already-reserved-no-release/);
  await counts(db.UNSURE,1,0,0,0);
});
test('C10.2 shifted row status Y, service and reimbursement cents, sequential installments',async()=>{
  const a=payment(db.SHIFT,'Shift',{suffix:'204'});
  a.b.column='X';await assert.rejects(a.enroll(),/column/);a.b.column='Y';await a.enroll();
  assert.equal(await db.SHIFT.prepare('SELECT status_column FROM stripe_installment_crosswalk_v1').first('status_column'),'Y');
  for (const [d,name,details,due] of [
    [db.SPLIT,'Mixed',{gross:101691,total:88000,extra:13691,suffix:'146'},0],
    [db.PART,'Initial',{gross:44000,total:59000,suffix:'216'},15000],
    [db.PART,'Balance',{gross:15000,total:59000,prior:44000,suffix:'216'},0]]){
    const f=payment(d,name,details);
    if(name==='Balance')await assert.rejects(payment(d,'WrongPrior',{gross:15000,total:59000,prior:43000,suffix:'216'}).enroll(),/conflict/);
    await f.enroll();f.success();
    await withProcessor(f,async()=>assert.deepEqual([await f.send(cs),await f.send(pi)],[202,200]));
    assert.deepEqual(await d.prepare('SELECT service_cents,reimbursement_cents,due_cents FROM stripe_payment_shadow_v1 WHERE installment_id=?').bind(f.b.installment).first(),
      {service_cents:f.b.service,reimbursement_cents:f.b.reimbursement,due_cents:due});
  }
  await counts(db.PART,2,2,2,2);await counts(db.SPLIT,1,1,1,1);
});
test('C10.2 substitution of an already known PI under the same session cannot receive credit',async()=>{
  const a=payment(db.CHANGED,'Approved',{kind:'linked'});
  await a.enroll();
  const b=payment(db.CHANGED,'Swapped',{kind:'linked'});
  b.success();
  b.session.id=a.session.id;
  b.api['/v1/checkout/sessions/'+a.session.id]=b.session;
  await withProcessor(b,async()=>assert.deepEqual([await b.send(pi),await b.send(cs)],[409,409]));
  await counts(db.CHANGED,1,0,0,0);
});
test('C10.2 rejects activation-gap event and expiry drift during enrollment',async()=>{
  const f=payment(db.LATE,'Delay');
  let n=0;
  await assert.rejects(f.enroll({bookingSource:()=>{if(++n===2) f.session.expires_at--;return f.b}}),/expiry-drift/);
  await counts(db.LATE,0,0,0,0);
  await f.enroll();f.success();
  await withProcessor(f,async()=>{
    assert.equal(await f.send(pi,{created:f.plan.confirmed-1}),400);
    assert.equal(await f.send(cs,{created:f.plan.confirmed-1}),400);
  });
  await counts(db.LATE,1,0,0,0);
});
test('C10.2 a deferred expiration is recorded exactly once without any credit',async()=>{
  const x=payment(db.UNKNOWN,'Expire');
  await x.enroll();x.session.status='expired';
  await withProcessor(x,async()=>{
    assert.equal(await x.send('checkout.session.expired'),202);
    assert.equal(await x.send('checkout.session.expired'),200);
  });
  await counts(db.UNKNOWN,1,1,0,0);
});
test('C10.2 full database receipt survives a missing provider grant and no outbox promotion',async()=>{
  const x=payment(db.RACE,'NoRights');
  await x.enroll();x.success();x.stats.deny=true;
  await withProcessor(x,async()=>{
    assert.equal(await x.send(pi),503);
    await counts(db.RACE,1,0,0,0);
    x.stats.deny=false;
    assert.equal(await x.send(pi),202);
    x.stats.deny=true;
    assert.equal(await x.send(pi),503);
  });
  const first=await snapshot(db.RACE);
  await assert.rejects(db.RACE.prepare("UPDATE stripe_writeback_outbox_v1 SET state='enabled'").run());
  assert.deepEqual(await snapshot(db.RACE),first);
  await counts(db.RACE,1,1,1,1);
});
test('C10.2 refunds remain evidence only and block a new installment',async()=>{
  const x=payment(db.REVERSED,'Reversal',{total:200});
  await x.enroll();x.success();
  await withProcessor(x,async()=>{
    assert.equal(await x.send(pi),202);
    x.charge.amount_refunded=50;assert.equal(await x.send('charge.refunded'),202);
    assert.equal(await x.send('charge.refunded'),200);
  });
  await assert.rejects(payment(db.REVERSED,'Following',{total:200,prior:100}).enroll(),/conflict/);
  await counts(db.REVERSED,1,2,1,1);
});
