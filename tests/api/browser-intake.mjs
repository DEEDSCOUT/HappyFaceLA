// Run only via scripts/rehearse_handlers.py --phase2a under denied networking.
// Receive generated form data in memory. Print only counts or a failing case label.
import { turnstileFixture } from './turnstile-fixture.mjs';
const verification = turnstileFixture('preview.invalid');
import {createDb} from '../../scripts/phase2a-db.mjs';
import {onRequest as direct} from '../../functions/api/lead.ts';
import {onRequest as quote} from '../../functions/api/quote-request.ts';
import {onRequest as checkout} from '../../functions/api/create-checkout-session.ts';
import {onRequestPost as eligibility} from '../../functions/api/booking-eligibility.ts';
import {readFileSync} from 'node:fs';

let phase='init', index=0;
function check(pass,label){
  if(!pass){phase=label; throw new Error('fixture');}
}
try{
  check(process.permission?.has('net')===false,'network');
  const {rows,fields}=JSON.parse(readFileSync(0,'utf8'));
  check(rows.length===13 && fields.length===40,'inputs');
  let accepted=0, native=0, calls=0;
  for(const row of rows){
    index++;
    const {kind,endpoint,body}=row;
    const db=createDb();
    const handler=endpoint==='/api/lead'?direct:quote;
    const root='https://preview.invalid';
    const env={...verification.bindings,AVAILABILITY_D1:db,PHASE2A_DISPATCH_ENABLED:'true',QUOTE_REQUEST_MAKE_WEBHOOK_URL:'https://sink.invalid/test'};
    const makeReq=(value=body,origin=root)=>new Request(root+endpoint,{method:'POST',headers:{'cf-connecting-ip':'192.0.2.'+index,'Content-Type':kind==='html'?'application/x-www-form-urlencoded':'application/json',Origin:origin},body:kind==='html'?value:JSON.stringify(value)});
    let outbound,committed=false;
    globalThis.fetch=verification.provider(async (url,init)=>{
      calls++;
      if(url!=='https://sink.invalid/test')throw new Error('unexpected');
      outbound=JSON.parse(init.body);
      const receipt=db.sql.prepare('SELECT website_lead_id FROM website_intake').all();
      committed=receipt.length===1&&outbound.lead_id===receipt[0].website_lead_id;
      return new Response('Accepted');
    });
    const before=calls;
    phase='invoke';
    const run=async (request,config=env)=>handler({request,env:config});
    if(kind==='html'){
      const rejection=await run(makeReq());
      check(rejection.status===403&&(await rejection.text()).includes('Verification required'),'native_denied');
      check(db.sql.prepare('SELECT count(*) n FROM website_intake').get().n===0&&calls===before,'native_no_write');
      // Retain the original verified-native mapping and idempotency coverage.
    }
    const verifiedBody=()=>{
      if(kind==='json') return {...body,...verification.proof(endpoint)};
      const params = new URLSearchParams(body);
      params.set('cf-turnstile-response',verification.proof(endpoint)['cf-turnstile-response']);
      return params.toString();
    };
    const response=await run(makeReq(kind==='html'?verifiedBody():body));
    check(response.status===200,'receipt_status_'+response.status);
    check(committed && calls===before+1,'order');
    check(fields.every(k=>Object.hasOwn(outbound,k)) && outbound.lead_id===outbound.website_lead_id,'shape');
    if(kind==='html'){
      native++;
      const html=await response.text();
      check(html.includes('Request received')&&!html.includes('example.invalid')&&response.headers.get('cache-control')==='no-store'&&!response.headers.has('location'),'html');
      const invalid=await run(makeReq(''));
      check(invalid.status===400&&(await invalid.text()).includes('could not confirm'),'html_invalid');
      check((await run(makeReq(body,'https://other.invalid'))).status===403,'origin');
    }else{
      accepted++;
      const ack=await response.json();
      check(ack.ok && ack.persisted && ack.received && ack.leadId===outbound.lead_id && !ack.duplicate,'receipt');
      check([ack.ownerNotificationSent,ack.sheetWritten,ack.crmPosted].every(x=>x===false),'independent');
    }
    const retry=await run(makeReq(verifiedBody()));
    check(retry.status===200,'retry_status_'+retry.status);
    if(kind==='json'){
      const ack=await retry.json();
      check(ack.duplicate&&ack.leadId===outbound.lead_id,'duplicate');
    }
    const fail=await run(makeReq(verifiedBody()),verification.bindings);
    check(!fail.ok && calls===before+1,'storage_error');
    check(db.sql.prepare('SELECT count(*) n FROM website_intake').get().n===1,'one_row');
    check(db.sql.prepare("SELECT count(*) n FROM website_intake_effects WHERE state='pending'").get().n===3,'three_pending');
    db.sql.close();
  }
  check(accepted===7&&native===6,'coverage');
  for (const method of ['GET','POST','OPTIONS']){
    const response=await checkout(new Proxy({},{get(){throw new Error('unexpected checkout access');}}));
    check(response.status===503&&!(await response.json()).ok&&!response.headers.has('location'),'checkout_'+method);
  }
  const gate=await eligibility({request:new Request('https://preview.invalid/api/booking-eligibility',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({eventDate:'2030-06-20',startTime:'12:00',services:['face-painting'],eventType:'birthday-party',kidsCountExact:10,selectedDurationMinutes:90})}),env:{}});
  check(!gate.headers.has('location') && calls===13,'eligibility');
  console.log(JSON.stringify({accepted,native,mock_calls:calls,mapped_keys:fields.length,retries:rows.length,storage_faults:rows.length,native_invalid:native,cross_origin_rejected:native,checkout_unavailable:true,external_requests:0}));
}catch{
  console.error('Safe fixture failure',index,phase);
  process.exitCode=1;
}
