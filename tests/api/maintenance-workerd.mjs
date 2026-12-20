import { turnstileFixture } from './turnstile-fixture.mjs';
const verification = turnstileFixture('happyfacesla.com');
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const migration = readFileSync(new URL('../../migrations/d1/0007_phase2a_intake.sql', import.meta.url), 'utf8');
// This migration uses line comments, one statement per block, and standalone
// END; lines. D1 exec() splits lines and would cut the trigger bodies apart.
function statements(sql) {
  const result = [];
  let statement = '';
  for (const line of sql.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('--')) continue;
    statement += line + '\n';
    const trigger = /^CREATE TRIGGER\b/i.test(statement.trimStart());
    if (trigger ? /^\s*END;\s*$/i.test(line) : /;\s*$/.test(line)) {
      result.push(statement.trim());
      statement = '';
    }
  }
  assert.equal(statement, '', 'Incomplete migration statement');
  return result;
}

async function migrate(db, source = migration) {
  for (const sql of statements(source)) {
    const result = await db.prepare(sql).run();
    assert.equal(result.success, true);
  }
}

for (const [status, callbacks] of [[204,false],[302,false],[204,true]]) test(callbacks
  ? 'local workerd: signed canary confirms only two independent effects while public intake remains guarded'
  : 'local workerd: one D1 write, one mock, no follow for HTTP '+status, async () => {
  const bundle = await build({bundle:true, format:'esm', platform:'browser', target:'es2022',write:false,
    stdin:{resolveDir:fileURLToPath(new URL('../../',import.meta.url)),contents:`
       import {onRequest as lead} from './functions/api/lead.ts';
       import {onRequest as quote} from './functions/api/quote-request.ts';
       import {onRequest as confirm} from './functions/api/intake/confirm-effect.ts';
       export default {fetch(request,env,ctx){
         const path=new URL(request.url).pathname;
         const handler=path==='/api/lead'?lead:path==='/api/intake/confirm-effect'?confirm:quote;
         return handler({request,env,waitUntil:ctx.waitUntil.bind(ctx)});
       }};
    `}});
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
  let sent=0, delivery;
  const callbackKey=randomBytes(32).toString('hex'), proofKey=randomBytes(32).toString('hex');
  const mf=new Miniflare({modules:true,script:bundle.outputFiles[0].text,
    compatibilityDate:'2025-01-01',d1Databases:['AVAILABILITY_D1','OUTCOME_MEASUREMENT_D1'],d1Persist:false,
    bindings:{...verification.bindings,HFLA_INTAKE_MAINTENANCE:'canary',CANARY_BYPASS_SECRET:secret,OUTCOME_MEASUREMENT_CAPTURE_ENABLED:'false',
      ...(callbacks && {MAKE_CALLBACK_API_KEY:callbackKey,MAKE_CALLBACK_PROOF_KEY:proofKey}),
      PHASE2A_DISPATCH_ENABLED:'native',MAKE_WEBHOOK_API_KEY:randomBytes(24).toString('hex'),
      QUOTE_REQUEST_MAKE_WEBHOOK_URL:'https://'+['hook','make','com'].join('.')+'/fixture-'+run},
    outboundService:async request=>{
      if(new URL(request.url).hostname==='challenges.cloudflare.com'){
        return verification.provider()(request.url, {body:await request.text()});
      }
      sent++;
      assert.equal(new URL(request.url).hostname,['hook','make','com'].join('.'));
      assert.equal(request.method,'POST');
      assert.ok(request.headers.has('x-make-apikey'));
      assert.ok(!request.headers.has('x-hfla-canary-bypass'));
      delivery=await request.json();
      assert.equal(delivery.is_internal_test,true);
      assert.ok(![callbackKey,proofKey,key.toString('hex')].some(value=>JSON.stringify(delivery).includes(value)));
      return new Response(null,{status,headers:status===302?{location:'https://redirect.invalid/'}:{}});
    }});
  try {
    const db=await mf.getD1Database('AVAILABILITY_D1');
    const send=async(target,extra)=>mf.dispatchFetch(target,{method:'POST',body:data,
      headers:{'content-type':'application/json',...extra}});
    for (const host of ['happyfacesla.com','www.happyfacesla.com','happyfacesla.pages.dev','test.happyfacesla.pages.dev']){
      for(const path of ['/api/lead','/api/quote-request']){
        assert.equal((await send('https://'+host+path,{})).status,503);
      }
    }
    const sig=createHmac('sha256',key).update(['v1','probe',now,end,run,'POST',url,'-'].join('\n')).digest('hex');
    const probe=await mf.dispatchFetch(url,{method:'POST',headers:{...headers,'x-hfla-canary-bypass':'v1.probe.'+now+'.'+sig}});
    assert.equal(probe.status,204);
    await migrate(db);
    const sidecar=await mf.getD1Database('OUTCOME_MEASUREMENT_D1');
    if(callbacks) await migrate(sidecar,readFileSync(new URL('../../migrations/d1/0006_outcome_measurement_sidecar.sql',import.meta.url),'utf8'));
    const start=performance.now();
    const result=await Promise.all([send(url,headers),send(url,headers)]);
    assert.deepEqual(result.map(r=>r.status).sort(),[200,409]);
    const receipt=await result.find(r=>r.status===200).json();
    assert.equal(receipt.persisted,true);
    const dbCount=async table=>(await db.prepare('SELECT COUNT(*) AS n FROM '+table).first()).n;
    assert.equal(await dbCount('website_intake'),1);
    assert.equal(await dbCount('website_intake_effects'),3);
    assert.equal(sent,1);
    assert.equal((await db.prepare("SELECT dispatch_state FROM website_intake WHERE website_lead_id=?").bind(receipt.website_lead_id).first()).dispatch_state,status===204?'accepted':'failed');
    console.log('Isolated workerd to D1 + mocked dispatch + receipt readback (ms)',Math.ceil(performance.now()-start));
    if(!callbacks) return;
    const id=receipt.website_lead_id;
    const callbackUrl='https://happyfacesla.com/api/intake/confirm-effect';
    const post=async(body,credential=callbackKey,target=callbackUrl)=>{
      const response=await mf.dispatchFetch(target,{method:'POST',body:JSON.stringify(body),
        headers:{'content-type':'application/json','X-HFLA-Callback-Key':credential}});
      assert.equal((await response.text()).length,0);
      return response.status;
    };
    const sheet={website_lead_id:id,effect:'sheetWritten',provider:'sheets',proof:delivery.sheet_callback_proof,
      evidence_sha256:sha('sheet/fixture/tab/1/'+id)};
    const owner={website_lead_id:id,effect:'ownerNotificationSent',provider:'gmail',proof:delivery.owner_callback_proof,
      evidence_sha256:sha('gmail/'+run)};
    const stored=await db.prepare('SELECT canonical_payload_json FROM website_intake').first();
    assert.ok(sheet.proof && owner.proof && sheet.proof!==owner.proof);
    assert.ok(![sheet.proof,owner.proof,callbackKey,proofKey,key.toString('hex')].some(value=>
      stored.canonical_payload_json.includes(value)||JSON.stringify(receipt).includes(value)));
    assert.equal(await post(sheet,'invalid'),401);
    assert.equal(await post(sheet,callbackKey,callbackUrl.replace('happyfacesla.com','alias.invalid')),404);
    assert.equal(await post({...sheet,proof:owner.proof}),409);
    assert.equal(await post({...sheet,effect:'crmPosted'}),400);
    assert.equal(await dbCount('website_intake_evidence'),0);
    assert.equal(await post(sheet),204);
    assert.equal(await dbCount("website_intake_effects WHERE effect='owner' AND state='pending'"),1);
    assert.equal(await post({...owner,evidence_sha256:sheet.evidence_sha256}),409);
    assert.equal(await post(owner),204);
    const snapshot=async()=>JSON.stringify((await db.prepare(
      "SELECT * FROM website_intake_effects LEFT JOIN website_intake_evidence USING(website_lead_id,effect) ORDER BY effect").all()).results);
    const before=await snapshot();
    assert.deepEqual(await Promise.all([post(sheet),post(owner)]),[204,204]);
    assert.equal(await post({...sheet,evidence_sha256:sha('changed')}),409);
    assert.ok(await snapshot()===before);
    assert.equal(await dbCount("website_intake_effects WHERE state='confirmed' AND version=1 AND attempt_count=0"),2);
    assert.equal(await dbCount("website_intake_effects WHERE effect='crm' AND state='pending' AND version=0 AND attempt_count=0 AND evidence_ref IS NULL"),1);
    assert.equal(await dbCount('website_intake_evidence'),2);
    for (const [effect,body] of [['sheet',sheet],['owner',owner]]) {
      const evidence=await db.prepare("SELECT evidence_ref,recorded_at FROM website_intake_evidence WHERE effect=? AND version=1 AND state='confirmed'").bind(effect).first();
      assert.ok(evidence.evidence_ref===body.evidence_sha256 && Number.isFinite(Date.parse(evidence.recorded_at)));
    }
    assert.equal(await dbCount('quote_requests'),0);
    for (const table of ['lead_attribution_v1','lead_attribution_insert_audit_v1']) {
      assert.equal((await sidecar.prepare('SELECT count(*) n FROM '+table).first()).n,0);
    }
    assert.equal((await send(url,{})).status,503);
    assert.equal(await dbCount('website_intake'),1);
    assert.equal(sent,1);
  } finally {await mf.dispose();}
});
