// Test-only receiver and two private stores. Real Pages functions, no external traffic.
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { onRequestPost } from '../../functions/api/_middleware.ts';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import * as intake from '../../src/lib/quote-request/intake.ts';

export const key = () => 'qrq_' + randomUUID();
export function separate() {
  const k = key();
  return k.slice(0, 18) + '8' + k.slice(19, 23) + '8' + k.slice(24);
}
const route = { lead: '/api/lead', quote: '/api/quote-request' };
const handler = { lead, quote };
const origin = 'https://happyfacesla.com';
const pendingDdl = readFileSync(new URL('./continuity-private.sql', import.meta.url),'utf8');

export function connection(path) {
  const sql = new DatabaseSync(path);
  sql.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
  const api = {
    sql,
    fault: null,
    prepare(query, args=[]) {
      const all = () => {
        const rows = sql.prepare(query).all(...args);
        return { success:true, results:rows, meta:{ changes:sql.prepare('SELECT changes() n').get().n } };
      };
      return {
        query, bind:(...params)=>api.prepare(query,params),
        async first(column) {
          const row = sql.prepare(query).get(...args);
          return (column ? row?.[column] : row) ?? null;
        },
        async run(){return all()}, async all(){return all()}, step:all,
      };
    },
    async batch(steps) {
      const fault = api.fault;
      api.fault = null;
      if (fault === 'offline') throw Error('Synthetic storage unavailable');
      sql.exec('BEGIN IMMEDIATE');
      let out;
      try {
        out = steps.map(s=>s.step());
        if (fault === 'before') throw Error('Synthetic interrupted transaction');
        sql.exec('COMMIT');
      } catch(e) { sql.exec('ROLLBACK'); throw e }
      if (fault === 'after') throw Error('Synthetic lost commit response');
      return out;
    },
  };
  return api;
}

export function fixture(t, kind) {
  const dir = mkdtempSync(join(tmpdir(),'private-delivery-'));
  const stores = {};
  const names = ['receiver','first','rescue'];
  const open = () => { for (const n of names) stores[n]=connection(join(dir,n+'.db')); };
  const close = () => { for (const s of Object.values(stores)) s.sql.close(); };
  open();
  const log=[], sent=[], requests=[], issued=new Set();
  let other=0;
  t.after(()=>{
    try {
      assert.equal(other,0);
      assert.equal(issued.size,0);
      assert.equal(stores.receiver.sql.prepare('PRAGMA foreign_key_check').all().length,0);
      for (const raw of requests) {
        assert(!JSON.stringify(log).includes(raw),'private input logged');
        for(const db of [stores.first,stores.rescue]) {
          const rows = db.sql.prepare('select * from intake_continuity_v1').all();
          assert(!JSON.stringify(rows).includes(raw),'raw request capability or advertising detail retained');
        }
      }
    } finally {
      close();
      rmSync(dir,{recursive:true});
    }
  });
  for(const name of ['0001_d1_availability_source','0007_phase2a_intake','0008_quote_projection_key',
    '0009_web_conversion_handoffs','0011_intake_capacity_v2','0012_intake_quote_options']) {
    stores.receiver.sql.exec(readFileSync(new URL('../../migrations/d1/'+name+'.sql',import.meta.url),'utf8'));
  }
  stores.first.sql.exec(pendingDdl);
  stores.rescue.sql.exec(pendingDdl);
  const secret=randomUUID(),destination='https://local-only.invalid/owner';
  requests.push(secret,'SyntheticTagOnly');
  for(const method of ['info','warn','error']) t.mock.method(console,method,(...args)=>log.push(args));
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(url==='https://challenges.cloudflare.com/turnstile/v0/siteverify' &&
       init.body.get('secret')===secret && issued.delete(init.body.get('response'))) {
      return Response.json({success:true,hostname:'happyfacesla.com',action:'intake_v2'});
    }
    if(url===destination && init.method==='POST') {
      sent.push(JSON.parse(init.body).website_lead_id);
      return new Response(null,{status:202});
    }
    other++;
    throw Error('Blocked network activity');
  });
  const env=()=>({
    AVAILABILITY_D1:stores.receiver, INTAKE_CONTINUITY_D1:stores.first, INTAKE_RESCUE_D1:stores.rescue,
    HFLA_INTAKE_V2_ENABLED:'true', TURNSTILE_SECRET_KEY:secret, TURNSTILE_HOSTNAME:'happyfacesla.com',
    PHASE2A_DISPATCH_ENABLED:'true',QUOTE_REQUEST_MAKE_WEBHOOK_URL:destination,
    WEB_LEAD_CONVERSION_HANDOFF_DB:'AVAILABILITY_D1', WEB_LEAD_CONVERSION_HANDOFF_ENABLED:'true',
  });
  const email=randomUUID().slice(0,10)+'@example.test';
  async function send(id,changes={},options={}) {
    const target=options.kind??kind, challenge=randomUUID();
    const marketing=options.grant?'granted':'denied';
    const fields={
      intakeVersion:'2',inquiryType:'quote',
      ...(target==='lead'?{source_page:'/contact/',coverageChoice:'recommended'}:
        {source_page:'/plan-my-party/',quotePolicy:'capacity-v2.1',coverageChoices:['recommended','limited']}),
      firstName:'Synthetic',lastName:'Customer',email,phone:'',preferredContactMethod:'email',
      consent:true,specialRequests:'Original local inquiry',honeypot:'',eventType:'birthday-party',
      eventDate:'2099-03-16',startTime:'15:00',endTime:'16:30',timeUnsure:false,
      locationMode:'zip_only',city:'TestCity',street:'',state:'',zip:'90001',venueName:'',
      children:24,countMode:'exact',allServices:'yes',staffingModel:'multi_skill',services:['face-painting'],
      gallerySlugs:[],quoteRequestIdempotencyKey:id,extraProperty:'SyntheticTagOnly',
      wave4:{consent:{ad_storage:marketing,analytics_storage:marketing,ad_user_data:marketing,ad_personalization:'denied'},
        latest:{at:Date.now()-100,params:{gclid:'SyntheticTagOnly',utm_source:'google'}}},
      ...changes,'cf-turnstile-response':challenge,
    };
    if(id)requests.push(id);
    requests.push(challenge);
    issued.add(challenge);
    const request=new Request(origin+route[target],{method:'POST',body:JSON.stringify(fields),
      headers:{origin,'sec-fetch-site':'same-origin','cf-connecting-ip':randomUUID(),
        'content-type':options.oldMedia?'application/json':'application/json; hfla-capture=2'}});
    const waits=[];
    const ctx={request,env:{...env(),...options.env},data:{},waitUntil:p=>waits.push(p)};
    const response=await onRequestPost({...ctx,next:()=>handler[target]({...ctx,request:request.clone()})});
    await Promise.all(waits);
    assert.equal(response.headers.get('cache-control'),'no-store');
    return {status:response.status,data:await response.json()};
  }
  const rows=(name,table='intake_continuity_v1')=>stores[name].sql.prepare('SELECT * FROM '+table+' ORDER BY rowid').all();
  const receipts=()=>rows('receiver','website_intake');
  const retained=()=>[...rows('first'),...rows('rescue')].filter(r=>r.payload!==null);
  function count(n,attempts=n) {
    assert.equal(receipts().length,n,'wrong number of durable inquiries');
    assert.equal(rows('receiver','website_intake_effects').length,3*n);
    assert.equal(rows('receiver','website_intake_capacity').length,n);
    assert.equal(rows('receiver','quote_requests').length,receipts().filter(x=>x.route===route.quote).length);
    assert.equal(sent.length,attempts,'wrong number of attempted deliveries');
    assert.equal(new Set(sent).size,sent.length);
  }
  async function resume(ticket) {
    assert.equal(typeof intake.resumePrivateIntake,'function','no private recovery path');
    return intake.resumePrivateIntake(env(),ticket);
  }
  return {send,stores,email,rows,receipts,retained,count,resume,restart(){close();open()}};
}
