// Test fixture. No credentials, configuration or environment read from the host.
import {createHmac,randomBytes} from 'node:crypto';
import {readFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import {Miniflare} from 'miniflare';
import {makeProducer,pinRecord} from './producer.mjs';
import {historyRegister,check,sha} from './history.mjs';
import {API_VERSION as version,RESOURCES} from './processor.mjs';

export const now=()=>Math.floor(Date.now()/1000);
const root = path => new URL(path,import.meta.url);
const read = path => readFileSync(root(path),'utf8');
const canonical = 'https://happyfacesla.com/api/stripe/webhook';
const accountId='acct_FIXTURE',account=sha(accountId);
const credential=['rk','live',randomBytes(30).toString('hex')].join('_');
const signing=['whsec',randomBytes(30).toString('hex')].join('_');
const built = buildSync({entryPoints:[fileURLToPath(root('../../functions/api/stripe/webhook.ts'))],
  format:'esm',platform:'browser',write:false,bundle:true,target:'es2022',logLevel:'silent'});
const {onRequest}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'));
const commit=JSON.parse(read('../../dist/build-manifest.json')).gitCommit;
const ingress=existsSync(root('../ingress/schema.sql'))?'../ingress/schema.sql':'../../../PhaseC/phase-c/ingress/schema.sql';
const sql=['../../migrations/d1/0010_payment_receipts.sql',ingress].flatMap(file=>
  read(file).replace(/^--[^\n]*/gm,'').trim().split(/\r?\n+(?=CREATE )/));
export const hist=Array.from({length:41},(_,i)=>({
  booking:'BOOK-REAL-'+'20250101'+'-'+(i===40?'245':String(300+i)),payment:'PriorPay'+i,
  intent:'pi_OldIntent'+i,secondary:(i<2?'py_':'ch_')+'Prior'+i,
  cents:i===40?4000:33360, kind:i===40?'retainer':'reconciled'}));

export async function replica(names,persist='memory:',initialize=true) {
  const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,modules:true,d1Databases:names,d1Persist:persist,
    script:'export default {fetch(){return new Response(null,{status:403})}}',
    outboundService:()=>{throw Error('outbound-forbidden')}});
  try {
    const result={close:()=>mf.dispose()};
    for(const name of names) {
      const d=result[name]=await mf.getD1Database(name);
      if(initialize)await d.batch(sql.map(s=>d.prepare(s)));
      const rows=(await d.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name").all()).results;
      const fingerprint=sha(JSON.stringify(rows.map(r=>[r.type,r.name,r.sql.replace(/\s+/g,' ').trim()])));
      check(rows.length===19 && fingerprint==='c8bcb50bad56bffa583cbf64162d87cc294e7d1aa5211a2cd346dafdf701b7bc','schema');
    }
    return result;
  } catch(e){await mf.dispose();throw e}
}

export async function snapshot(db) {
  const result=[];
  for(const t of ['installment_crosswalk','payment_shadow','payment_ledger','writeback_outbox']){
    result.push((await db.prepare('SELECT * FROM stripe_'+t+'_v1 ORDER BY rowid').all()).results);
  }
  check(result[3].every(r=>r.state==='disabled') && result[3].length===result[2].length,'outbox');
  check((await db.prepare('PRAGMA foreign_key_check').all()).results.length===0,'foreign-key');
  return {fingerprint:sha(JSON.stringify(result)),counts:result.map(a=>a.length)};
}

export function payment(db,name,{kind='deferred',gross=100,prior=0,total=gross,extra=0,suffix='811',ts=now()-3}={}) {
  const pi='pi_Fixture'+name,cs='cs_live_Fixture'+name,ch='ch_Fixture'+name;
  const linked=kind!=='direct',delayed=kind==='deferred';
  const common={account,epoch:ts-90,confirmed:ts-60,booking:'BOOK-REAL-'+'20261201'+'-'+suffix,
    payment:'PAY-'+name,installment:'INST-'+name,gross,revision:'R'+name,expires:ts+2700};
  const b={...common,currency:'usd',total,prior,remaining:total-prior,service:gross-extra,
    reimbursement:extra,column:suffix==='204'?'Y':'X',state:'collectible',asOf:ts};
  const i={...common,intent:delayed?null:pi,session:linked?cs:null,created:ts,custody:'held-unreleased'};
  const plan={version,mode:'approved-live-shadow',account,prepared:ts-120,epoch:b.epoch,confirmed:b.confirmed,
    outbox:'disabled',binding:'hfla-payments-production',historyRoot:historyRegister(hist).root};
  const attrs={livemode:true,created:ts,currency:'usd'};
  const intent={...attrs,id:pi,object:'payment_intent',amount:gross,amount_capturable:0,
    status:'requires_payment_method',amount_received:0,latest_charge:null,payment_method:null,
    last_payment_error:null,canceled_at:null};
  const session={...attrs,id:cs,object:'checkout.session',status:'open',payment_status:'unpaid',
    mode:'payment',payment_intent:i.intent,amount_total:gross,payment_link:null,recovered_from:null,expires_at:ts+2100};
  const charge={...attrs,id:ch,object:'charge',payment_intent:pi,amount:gross,amount_captured:gross,amount_refunded:0,
    status:'succeeded',paid:true,captured:true,refunded:false,disputed:false};
  const sessions={object:'list',url:'/v1/checkout/sessions',has_more:false,data:linked?[session]:[]};
  const charges={object:'list',url:'/v1/charges',has_more:false,data:[]};
  const list='?payment_intent='+pi+'&limit=100';
  const api={'/v1/account':{object:'account',id:accountId},'/v1/balance':{object:'balance',livemode:true},
    ['/v1/payment_intents/'+pi]:intent,['/v1/checkout/sessions/'+cs]:session,['/v1/charges/'+ch]:charge,
    ['/v1/checkout/sessions'+list]:sessions,['/v1/charges'+list]:charges};
  const stats={calls:0,breaches:0,deny:false};
  const audit={account,newDedicated:true,fingerprint:sha(credential),reads:[...RESOURCES],writes:0,connected:0};
  async function fake(url,init) {
    const u=new URL(url),path=u.pathname+u.search;
    if(u.origin!=='https://api.stripe.com' || init.method!=='GET'||init.redirect!=='error'||
      init.headers['stripe-version']!==version || init.headers.authorization!=='Bearer '+credential ||
      !Object.hasOwn(api,path)){stats.breaches++;throw Error('unapproved-read')}
    stats.calls++;
    if(stats.deny)return new Response(null,{status:403});
    return Response.json(api[path]);
  }
  function config() {
    const installment=b.installment;
    return {db,plan,credential,audit,history:hist,transport:fake,
      bookingApprovals:[{installment,digest:pinRecord('booking',b)}],
      issueApprovals:[{installment,digest:pinRecord('issue',i)}],
      bookingSource:async()=>b,issueSource:async()=>i};
  }
  const enroll=(patch={})=>makeProducer({...config(),...patch})(b.installment);
  function success(){
    Object.assign(intent,{status:'succeeded',amount_received:gross,latest_charge:ch});
    Object.assign(session,{status:'complete',payment_status:'paid',payment_intent:pi});
    charges.data=[charge];
  }
  async function send(type='payment_intent.succeeded',options={}) {
    const obj=type.startsWith('checkout.')?session:type.startsWith('charge.')?charge:intent;
    const event={id:'evt_C102'+name+type.replaceAll('.','_'),object:'event',created:options.created??ts,
      type,api_version:version,livemode:true,data:{object:obj}};
    const raw=JSON.stringify(event),stamp=now();
    const mac=createHmac('sha256',signing).update(stamp+'.'+raw).digest('hex');
    const req=new Request(canonical,{method:'POST',body:raw+(options.tamper?' ':''),
      headers:{'content-type':'application/json','stripe-signature':'t='+stamp+',v1='+mac}});
    const env={HFLA_STRIPE_WEBHOOK_MODE:'approved-live-shadow',HFLA_STRIPE_API_VERSION:version,
      HFLA_STRIPE_ACCOUNT_HASH:account,HFLA_STRIPE_LIVE_AFTER:String(plan.epoch),
      HFLA_STRIPE_ENROLLMENT:'c102',HFLA_STRIPE_READER_SHA256:sha(credential),
      STRIPE_WEBHOOK_SECRET:signing,STRIPE_READ_KEY:credential,PAYMENTS_D1:db,...options.env};
    const r=await onRequest({request:req,env});
    check(r.body===null&&r.headers.get('x-hfla-release')===commit&&r.headers.get('cache-control')==='no-store','response');
    if(env.HFLA_STRIPE_WEBHOOK_MODE==='dark')check(!req.bodyUsed&&r.headers.get('x-hfla-webhook-mode')==='dark','dark');
    check(stats.breaches===0,'network');
    return r.status;
  }
  return {b,i,plan,audit,api,sessions,session,charges,charge,intent,config,enroll,success,send,stats,fake};
}

// Install once around each scenario, including concurrent requests.
export async function withProcessor(f,run) {
  const liveFetch=globalThis.fetch;
  globalThis.fetch=f.fake;
  try{return await run()}finally{globalThis.fetch=liveFetch}
}
