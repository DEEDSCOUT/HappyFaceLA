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

async function migrate(db) {
  for (const sql of statements(migration)) {
    const result = await db.prepare(sql).run();
    assert.equal(result.success, true);
  }
}

for (const status of [204,302]) test('local workerd: one D1 write, one mock, no follow for HTTP '+status, async () => {
  const bundle = await build({bundle:true, format:'esm', platform:'browser', target:'es2022',write:false,
    stdin:{resolveDir:fileURLToPath(new URL('../../',import.meta.url)),contents:`
       import {onRequest as lead} from './functions/api/lead.ts';
       import {onRequest as quote} from './functions/api/quote-request.ts';
       export default {fetch(request,env,ctx){
         const handler=new URL(request.url).pathname==='/api/lead'?lead:quote;
         return handler({request,env,waitUntil:ctx.waitUntil.bind(ctx)});
       }};
    `}});
  const url='https://happyfacesla.com/api/lead';
  const run=randomBytes(12).toString('hex'), key=randomBytes(32);
  const now=Math.floor(Date.now()/1000), end=now+180;
  const input={source_page:'/contact/',first_name:'Test',last_name:'Canary',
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
  let sent=0;
  const mf=new Miniflare({modules:true,script:bundle.outputFiles[0].text,
    compatibilityDate:'2025-01-01',d1Databases:['AVAILABILITY_D1'],d1Persist:false,
    bindings:{HFLA_INTAKE_MAINTENANCE:'canary',CANARY_BYPASS_SECRET:secret,OUTCOME_MEASUREMENT_CAPTURE_ENABLED:'false',
      PHASE2A_DISPATCH_ENABLED:'native',MAKE_WEBHOOK_API_KEY:randomBytes(24).toString('hex'),
      QUOTE_REQUEST_MAKE_WEBHOOK_URL:'https://'+['hook','make','com'].join('.')+'/fixture-'+run},
    outboundService:async request=>{
      sent++;
      assert.equal(new URL(request.url).hostname,['hook','make','com'].join('.'));
      assert.equal(request.method,'POST');
      assert.ok(request.headers.has('x-make-apikey'));
      assert.ok(!request.headers.has('x-hfla-canary-bypass'));
      assert.equal((await request.json()).is_internal_test,true);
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
  } finally {await mf.dispose();}
});
