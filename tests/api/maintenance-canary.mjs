import { turnstileFixture } from './turnstile-fixture.mjs';
const verification = turnstileFixture('happyfacesla.com');
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as confirm } from '../../functions/api/intake/confirm-effect.ts';
import { createDb } from '../../scripts/phase2a-db.mjs';

const url='https://happyfacesla.com/api/lead';
const run=randomBytes(12).toString('hex'), key=randomBytes(32);
const now=Math.floor(Date.now()/1000), end=now+180;
const input={...verification.proof('/api/lead'),source_page:'/contact/',first_name:'Test',last_name:'Canary',
  email:['test','example.invalid'].join('@'),phone:['202','555','0135'].join(''),
  event_date:'2099-12-12',event_city:'Los Angeles',event_start_time:'15:00',event_type:'Other',
  estimated_guest_count:'10',services_requested:['Face Painting'],
  message:'TEST-CANARY '+run+' DO NOT QUOTE DO NOT BOOK',consent_to_contact:true};
const data=JSON.stringify(input),sha=s=>createHash('sha256').update(s).digest('hex');
const secret=['v1',run,end,sha(data),key.toString('hex')].join('.');
const sign=t=>['v1','submit',t,createHmac('sha256',key)
  .update(['v1','submit',t,end,run,'POST',url,sha(data)].join('\n')).digest('hex')].join('.');
const auth=sign(now);
const headers={'x-hfla-canary-run':run,'x-hfla-canary-bypass':auth};
const makeReq=(target=url,extra=headers,body=data)=>new Request(target,{method:'POST',body,
  headers:{'content-type':'application/json','content-length':String(Buffer.byteLength(body)),...extra}});

test('frozen hosts, forged selector, altered body and incomplete configuration deny before storage',async()=>{
  const env=new Proxy({HFLA_INTAKE_MAINTENANCE:'canary',CANARY_BYPASS_SECRET:secret,
    OUTCOME_MEASUREMENT_CAPTURE_ENABLED:'false',PHASE2A_DISPATCH_ENABLED:'native'},{
    get(t,k){if(!(k in t))assert.fail('Unexpected binding lookup');return t[k];}});
  for(const host of ['happyfacesla.com','www.happyfacesla.com','happyfacesla.pages.dev',
    'preview.happyfacesla.pages.dev','deadbeef.happyfacesla.pages.dev']){
    for(const [path,handler] of [['/api/lead',lead],['/api/quote-request',quote]]){
      for(const suffix of ['', '/']){
        const target='https://'+host+path+suffix;
        for(const extra of [{},{'x-hfla-canary-run':run},{'x-hfla-canary-bypass':auth},
          {...headers,'x-hfla-canary-bypass':auth+', '+auth},
          {...headers,'x-hfla-canary-run':'wrong'},{...headers,'x-hfla-canary-bypass':sign(now-50)},
          ...(target===url?[]:[headers])]){
          const request=makeReq(target,extra);
          const r=await handler({request,env});
          assert.equal(r.status,503);
          assert.equal(request.bodyUsed,false);
        }
      }
    }
  }
  for(const request of [makeReq(url+'?q=1'),makeReq(url,headers,data+' '),
    makeReq(url,{...headers,'content-length':'5000'}),makeReq(url,{...headers,'content-encoding':'gzip'})]){
    assert.equal((await lead({request,env})).status,503);
  }
  for(const delta of [{HFLA_INTAKE_MAINTENANCE:'pages-only'},{HFLA_INTAKE_MAINTENANCE:'0'},
    {OUTCOME_MEASUREMENT_CAPTURE_ENABLED:'true'},{OUTCOME_MEASUREMENT_CAPTURE_ENABLED:undefined},
    {CANARY_BYPASS_SECRET:undefined},{CANARY_BYPASS_SECRET:'malformed'},{PHASE2A_DISPATCH_ENABLED:'true'}]){
    assert.equal((await lead({request:makeReq(),env:{...env,...delta}})).status,503);
  }
});

test('concurrent authenticated attempts create one receipt, one dispatch, no capture or credential leakage',async t=>{
  const db=createDb(), native=randomBytes(20).toString('hex');
  const env={...verification.bindings,AVAILABILITY_D1:db,HFLA_INTAKE_MAINTENANCE:'canary',CANARY_BYPASS_SECRET:secret,
    OUTCOME_MEASUREMENT_CAPTURE_ENABLED:'false',PHASE2A_DISPATCH_ENABLED:'native',MAKE_WEBHOOK_API_KEY:native,
    QUOTE_REQUEST_MAKE_WEBHOOK_URL:'https://'+['hook','make','com'].join('.')+'/offline-'+run};
  let sent=0,unexpected=0;
  const old=globalThis.fetch;
  t.after(()=>{db.sql.close();globalThis.fetch=old;});
  globalThis.fetch=verification.provider(async(_,opts)=>{
    sent++;
    const out=new Headers(opts.headers);
    if(out.has('x-hfla-canary-run')||out.has('x-hfla-canary-bypass')||
       out.get('x-make-apikey')!==native||opts.body.includes(auth)||opts.body.includes(key.toString('hex'))||
       JSON.parse(opts.body).is_internal_test!==true)unexpected++;
    return new Response(null,{status:204});
  });
  const submit=()=>lead({request:makeReq(),env,waitUntil(){unexpected++;}});
  const attempts=await Promise.all([submit(),submit()]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const reply=await attempts.find(r=>r.status===200).json();
  assert.equal(reply.persisted,true);
  assert.equal(reply.duplicate,false);
  const q=sql=>db.sql.prepare(sql).get().n;
  assert.equal(q("SELECT count(*) n FROM website_intake WHERE dispatch_state='accepted'"),1);
  assert.equal(q("SELECT count(*) n FROM website_intake_effects WHERE state='pending'"),3);
  assert.equal((await submit()).status,409);
  assert.equal(sent,1);
  assert.equal(unexpected,0);
  const row=db.sql.prepare("SELECT * FROM website_intake").get();
  assert.equal(row.website_lead_id,reply.website_lead_id);
  assert.equal(row.idempotency_key,'canary_'+run);
  assert.ok(![auth,key.toString('hex'),native].some(s=>JSON.stringify(row).includes(s)));
  delete env.CANARY_BYPASS_SECRET;
  assert.equal((await submit()).status,503);
});

test('callback authority expires at the active signer boundary, including at D1 commit and on replay',async t=>{
  const db=createDb(), random=()=>randomBytes(32).toString('hex');
  t.after(()=>db.sql.close());
  const env={...verification.bindings,AVAILABILITY_D1:db,HFLA_INTAKE_MAINTENANCE:'canary',CANARY_BYPASS_SECRET:secret,
    OUTCOME_MEASUREMENT_CAPTURE_ENABLED:'false',PHASE2A_DISPATCH_ENABLED:'native',MAKE_WEBHOOK_API_KEY:random(),
    MAKE_CALLBACK_API_KEY:random(),MAKE_CALLBACK_PROOF_KEY:random(),
    QUOTE_REQUEST_MAKE_WEBHOOK_URL:'https://'+['hook','make','com'].join('.')+'/offline-'+run};
  const sent=[];
  t.mock.method(globalThis,'fetch',verification.provider(async(_,init)=>{
    sent.push(JSON.parse(init.body));
    return new Response(null,{status:204});
  }));
  const normal={HFLA_INTAKE_MAINTENANCE:'0',CANARY_BYPASS_SECRET:undefined};
  // A public submission with the exact same marker has no signed run permit.
  assert.equal((await lead({request:makeReq(url,{}),env:{...env,...normal}})).status,200);
  assert.equal((await lead({request:makeReq(),env})).status,200);
  const bodies=sent.map(item=>({website_lead_id:item.website_lead_id,effect:'sheetWritten',provider:'sheets',
    proof:item.sheet_callback_proof,evidence_sha256:random()}));
  assert.equal(bodies.length,2);
  const post=async(delta={},body=bodies[1])=>(await confirm({env:{...env,...delta},
    request:new Request('https://happyfacesla.com/api/intake/confirm-effect',{method:'POST',body:JSON.stringify(body),
      headers:{'content-type':'application/json','X-HFLA-Callback-Key':env.MAKE_CALLBACK_API_KEY}})})).status;
  const count=()=>db.sql.prepare('SELECT count(*) n FROM website_intake_evidence').get().n;
  const rotated=secret.replace(key.toString('hex'),random());
  const changedRun=secret.replace(run,randomBytes(12).toString('hex'));
  const invalid=async()=>{
    for(const delta of [
      {HFLA_INTAKE_MAINTENANCE:'pages-only'},{HFLA_INTAKE_MAINTENANCE:'closed'},
      {OUTCOME_MEASUREMENT_CAPTURE_ENABLED:'true'},{OUTCOME_MEASUREMENT_CAPTURE_ENABLED:undefined},
      {MAKE_CALLBACK_API_KEY:undefined},{MAKE_CALLBACK_PROOF_KEY:undefined},{PHASE2A_DISPATCH_ENABLED:'true'},
      {MAKE_WEBHOOK_API_KEY:undefined},{MAKE_CALLBACK_PROOF_KEY:key.toString('hex')},
      {CANARY_BYPASS_SECRET:undefined},{CANARY_BYPASS_SECRET:'invalid'},
      {CANARY_BYPASS_SECRET:secret.replace(String(end),String(now+8000))},
    ]) assert.equal(await post(delta),503);
    for (const replacement of [rotated,changedRun,secret.replace(sha(data),random())]) {
      assert.equal(await post({CANARY_BYPASS_SECRET:replacement}),409);
    }
    assert.equal(await post(normal),409);
    assert.equal(await post({},bodies[0]),409);
    const clock=t.mock.method(Date,'now',()=>end*1000);
    try { assert.equal(await post(),503); } finally { clock.mock.restore(); }
    // D1 time crosses the end between the initial SELECT and conditional write.
    let reads=0;
    db.sql.function('unixepoch',()=>reads++===0?now:end);
    assert.equal(await post(),409);
    assert.ok(reads>=2);
    db.sql.function('unixepoch',()=>now);
  };
  await invalid();
  for(const change of [
    "route='/api/quote-request'","source_page='/other/'","key_kind='client'","idempotency_key='content_other'",
    "canonical_payload_json=json_set(canonical_payload_json,'$.sourcePage','/other/')",
    "canonical_payload_json=json_set(canonical_payload_json,'$.isInternalTest',1)",
    "canonical_payload_json=json_set(canonical_payload_json,'$.message','unrelated')",
  ]) {
    db.sql.exec('SAVEPOINT fixture');
    db.sql.prepare("UPDATE website_intake SET "+change+" WHERE website_lead_id=?").run(bodies[1].website_lead_id);
    try { assert.equal(await post(),409); } finally { db.sql.exec('ROLLBACK TO fixture; RELEASE fixture'); }
  }
  assert.equal(count(),0);
  assert.equal(await post(),204);
  await invalid();
  assert.equal(count(),1);
  assert.equal(await post(),204);
  assert.equal(count(),1);
  assert.equal(await post(normal,bodies[0]),204);
  assert.equal(count(),2);
  assert.equal(sent.length,2);
});
