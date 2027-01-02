// Run the two inline scripts as compiled. The document records script requests
// without making them, and the only receiver is the in-memory acknowledgement.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate as drain} from 'node:timers/promises';
import {adsId, explicitChoicePolicy, shadowDestination} from './measurement-policy-fixture.mjs';
import {measurementBuild} from '../../src/measurement/destination.mjs';
import {asJson, day, flags, granted, origin} from '../wave4-browser-fixture.mjs';

const source=['google-transport.js','consent.js'].map(file=>
  readFileSync(new URL('../../src/measurement/'+file,import.meta.url),'utf8')).join('\n');
const live=measurementBuild({HFLA_CPF_PRODUCTION_GOOGLE:'approved'});
const capture=measurementBuild({HFLA_CPF_PREVIEW_ORIGIN:'https://hfla-staging-preview.pages.dev'});
const pref='hfla_measurement_preference_v4', reserved='hfla_emitted_v4';
const id='lead_'+'a'.repeat(28);
const receipt={ok:true,persisted:true,received:true,duplicate:false,conversion_eligible:true,
  lead_id:id,leadId:id,website_lead_id:id,conversion_permit:crypto.randomUUID()};

async function browser(...args){
  const page=startBrowser(...args);
  await drain();
  return page;
}
function startBrowser(build=live, path='/plan-my-party/', rows=new Map(), session=new Map(),
    {policy=explicitChoicePolicy, protectedCapture=false, gpc=false}={}){
  const scripts=[], captured=[], posts=[], policyRequests=[], handlers={}, timers=new Map();
  const location=new URL(path,build===live ? origin : 'https://abcdfabc.hfla-staging-preview.pages.dev');
  const dataset={...build,cpfMode:build.mode,pagePath:location.pathname,...(protectedCapture&&{captureProfile:'2'})};
  const navigator={globalPrivacyControl:gpc};
  let now=Date.now();
  const localStorage={getItem:key=>rows.get(key)??null,setItem:(key,value)=>rows.set(key,value),
    removeItem:key=>rows.delete(key)};
  const panel={querySelector:key=>({addEventListener:(_,fn)=>{handlers[key]=fn;}}),querySelectorAll:()=>[]};
  const document={currentScript:{dataset},cookie:'',getElementById:key=>key==='hfla-choice'?panel:null,
    querySelector:()=>null,addEventListener:(type,fn)=>{if(type==='DOMContentLoaded')handlers.dom=fn;},
    createElement:()=>({remove(){this.isConnected=false;}}),
    head:{appendChild(node){scripts.push(node);node.isConnected=true;}}};
  const sessionStorage={getItem:key=>session.get(key)??null,setItem:(key,value)=>session.set(key,value),
    removeItem:key=>session.delete(key)};
  const window={location,navigator,localStorage,sessionStorage,addEventListener(){},
    setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);},
    async fetch(path,init){
      if(path==='/api/measurement-policy'){
        policyRequests.push(init);
        return policy(path,init);
      }
      assert.equal(path,'/api/conversion-handoff');
      assert.equal(init.method,'POST');
      posts.push(init);
      return Response.json(granted(id));
    }};
  Object.defineProperty(window,'hflaGoogleCapture',{value:Object.freeze((...args)=>{captured.push(args);return true;})});
  runInNewContext(source,{...window,window,document,URL,Response,AbortController,crypto,Date:class extends Date{static now(){return now;}}});
  handlers.dom();
  return {window,location,navigator,dataset,rows,localStorage,scripts,posts,captured,policyRequests,
    expirePolicy:()=>{const [timeout]=[...timers].find(([,ms])=>ms===4000);timeout();},
    accept:()=>handlers['[data-accept]'](),reject:()=>handlers['[data-reject]'](),
    queue:()=>window[live.queue],load:()=>scripts[0].onload({isTrusted:true,target:scripts[0]}),
    advance:ms=>{now+=ms;},event:()=>window.hflaMeasure.event('phone_click'),
    finish:(snapshot,match)=>window.hflaMeasure.finish('PLAN_MY_PARTY',receipt,'hfla_quote_submit',snapshot,match)};
}
test('SMS actions respect consent and withdrawal and do not forward the href',async()=>{
  const b=await browser();
  const click=()=>b.window.hflaMeasure.event('sms_click', {href:'sms:private'});
  assert.equal(click(),false);
  b.accept();
  b.load();
  assert.equal(click(),true);
  assert.equal(commands(b.queue()).filter(row=>row==='event sms_click').length,1);
  assert.doesNotMatch(JSON.stringify(b.queue()),/sms:private/);
  b.reject();
  assert.equal(click(),false);
});

const commands=queue=>Array.from(queue,row=>row[0]==='js'?'js':row[0]+' '+row[1]);
const labels=b=>Object.fromEntries(Object.entries(b.queue()[5][2]).filter(([k])=>k.startsWith('campaign_')));
const diagnostics=b=>({...b.window.hflaMeasure.diagnostics()});
const empty={acceptance:0,eligibility:0,permit:0,claim:0,dispatch:0};

const california=()=>Response.json({california:true,gpc:false});
const isolated='/plan-my-party/?gclid=TEST-Isolated';
const protectedPage={protectedCapture:true};
const inactive=b=>{
  assert.deepEqual(asJson(b.window.hflaMeasure.snapshot()),{consent:flags(),first:null,latest:null});
  assert.equal(b.event(),false);
  assert.equal(b.scripts.length,0);
  assert.equal(b.queue(),undefined);
  assert.equal(b.posts.length,0);
};
for(const protectedCapture of [false,true]){
  const profile=protectedCapture?'V2':'V1';
  test(profile+' waits for first-party policy, defaults only a fresh California visitor and honors refusal',async()=>{
    const reply=Promise.withResolvers(), rows=new Map(), session=new Map();
    const b=startBrowser(live,isolated,rows,session,{protectedCapture,policy:()=>reply.promise});
    assert.deepEqual(asJson(b.policyRequests),[{method:'GET',mode:'same-origin',credentials:'omit',
      referrerPolicy:'no-referrer',cache:'no-store',redirect:'error'}]);
    inactive(b);
    assert.equal(rows.size+session.size,0);
    reply.resolve(california());
    await drain();
    assert.equal(JSON.parse(rows.get(pref)).defaultCalifornia,true);
    assert.deepEqual(asJson(b.window.hflaMeasure.snapshot().consent),flags('granted'));
    b.load();
    assert.deepEqual(labels(b),{campaign_source:'google',campaign_medium:'cpc'});
    b.reject();
    assert.equal(rows.has('hfla_evidence_v4'),false);
    assert.equal(session.has('hfla_auto_entry_v1'),false);
    inactive(await browser(live,isolated,rows,session,{protectedCapture,policy:california}));
    assert.deepEqual(JSON.parse(rows.get(pref)).consent,flags());
  });

  test(profile+' a default California grant cannot follow a visitor into an explicit-choice region',async()=>{
    const rows=new Map(),session=new Map();
    const b=await browser(live,isolated,rows,session,{protectedCapture,policy:california});
    assert.equal(b.scripts.length,1);
    inactive(await browser(live,'/contact/',rows,session,{protectedCapture}));
    assert.equal(rows.has('hfla_evidence_v4'),false);
    assert.equal(session.has('hfla_auto_entry_v1'),false);
  });

  test(profile+' isolated GCLID labels stay session-only and never become UTMs, a campaign name or a raw hit',async()=>{
    const rows=new Map(),session=new Map();
    const b=await browser(live,isolated,rows,session,{protectedCapture});
    inactive(b);
    b.accept();
    b.load();
    const expected={campaign_source:'google',campaign_medium:'cpc'};
    assert.deepEqual(labels(b),expected);
    const {first,latest}=b.window.hflaMeasure.snapshot();
    for(const touch of [first,latest])assert.deepEqual(asJson(touch.params),{gclid:'TEST-Isolated'});
    const later=await browser(live,'/contact/',rows,session,{protectedCapture});
    later.load();
    assert.deepEqual(labels(later),expected);
    assert.doesNotMatch(JSON.stringify([b.queue(),later.queue(),[...session]]),/TEST-Isolated|utm_|campaign_name/);
    const other=await browser(live,'/pricing/',rows,new Map(),{protectedCapture});
    other.load();
    assert.deepEqual(labels(other),{});
    const expired=await browser(live,'/contact/',rows,session,{protectedCapture});
    expired.advance(30*60*1000);
    expired.load();
    assert.deepEqual(labels(expired),{});
  });
}

test('an unresolved, malformed or failed policy cannot use an existing permission or authorize a claim',async()=>{
  for(const policy of [()=>Response.json({california:true}),()=>Response.json({california:'true',gpc:false}),
    ()=>new Response('invalid'),()=>new Response(null,{status:503}),()=>({status:200,redirected:true,
      json:async()=>({california:true,gpc:false})}),()=>Promise.reject(Error('offline'))]){
    const rows=new Map([[pref,JSON.stringify({at:Date.now(),consent:flags('granted')})]]);
    const b=await browser(live,isolated,rows,new Map(),{...protectedPage,policy});
    inactive(b);
    b.accept();
    inactive(b);
    assert.equal(await b.finish(b.window.hflaMeasure.snapshot()),false);
    assert.equal(rows.has('hfla_evidence_v4'),false);
  }
});

test('a late California reply cannot override withdrawal, timeout, or GPC',async()=>{
  for(const action of [b=>b.reject(),b=>b.expirePolicy(),b=>{b.navigator.globalPrivacyControl=true;}]){
    const pending=Promise.withResolvers();
    const b=startBrowser(live,isolated,new Map(),new Map(),{...protectedPage,policy:()=>pending.promise});
    action(b);
    pending.resolve(california());
    await drain();
    inactive(b);
    assert.equal(b.rows.has('hfla_evidence_v4'),false);
  }
});

test('browser and server GPC independently revoke prior grants and persist only a refusal',async()=>{
  for(const gpc of [false,true]){
    const rows=new Map(),session=new Map();
    const first=await browser(live,isolated,rows,session,protectedPage);
    first.accept();
    assert(rows.has('hfla_evidence_v4'));
    const policy=()=>Response.json({california:true,gpc:!gpc});
    const next=await browser(live,'/contact/',rows,session,{...protectedPage,policy,gpc});
    inactive(next);
    next.accept();
    inactive(next);
    assert.deepEqual([...rows.keys()],[pref]);
    assert.deepEqual(JSON.parse(rows.get(pref)).consent,flags());
    assert.equal(session.has('hfla_auto_entry_v1'),false);
    inactive(await browser(live,isolated,rows,session,{...protectedPage,policy:california}));
  }
});

test('V2 matching stays on the acknowledged Ads conversion alone and replay cannot repeat it',async()=>{
  const b=await browser(live,isolated,new Map(),new Map(),protectedPage);
  b.accept();b.load();
  const m=b.window.hflaMeasure, snapshot=m.snapshot();
  const hashes={sha256_email_address:'a'.repeat(64),sha256_phone_number:'b'.repeat(64)};
  assert.equal(m.canMatch(snapshot,receipt),true);
  assert.equal(m.canMatch(snapshot,{...receipt,duplicate:true}),false);
  assert.equal(m.canMatch(snapshot,{...receipt,conversion_permit:null}),false);
  assert.equal(m.planner('hfla_planner_step',{planner_step:5,planner_steps:5,viewport_group:'mobile'}),true);
  assert.equal(m.planner('hfla_planner_step',{planner_step:6,planner_steps:5,viewport_group:'mobile'}),false);
  assert.deepEqual(commands(b.queue()).slice(-4),['config '+live.measurement,'config '+adsId,'event page_view','event hfla_planner_step']);
  assert.equal(b.queue().at(-1)[2].planner_steps,5);
  const pending=Promise.withResolvers();
  b.window.fetch=(_path,init)=>{b.posts.push(init);return pending.promise;};
  const attempt=b.finish(snapshot,Promise.resolve(hashes));
  assert.equal(b.posts.length,1);
  assert.equal(b.queue().at(-1)[1],'hfla_planner_step');
  pending.resolve(Response.json(granted(id)));
  assert.equal(await attempt,true);
  assert.equal(await b.finish(snapshot,Promise.resolve(hashes)),false);
  assert.equal(b.posts.length,1);
  const queue=b.queue();
  assert.deepEqual(commands(queue).slice(-2),['event hfla_quote_submit','event conversion']);
  assert.deepEqual(asJson(queue.at(-1)[2]),{send_to:shadowDestination,transaction_id:id,user_data:hashes});
  assert.doesNotMatch(JSON.stringify([queue.slice(0,-1),[...b.rows],b.posts[0].body]),/"user_data"|sha256_|a{64}|b{64}/);
});

test('a rejected handoff or withdrawal during matching suppresses both V2 destination events',async()=>{
  for(const withdraw of [false,true]){
    const b=await browser(live,isolated,new Map(),new Map(),protectedPage);
    b.accept();b.load();
    const pending=Promise.withResolvers();
    if(!withdraw)b.window.fetch=async()=>Response.json({...granted(id),accepted:false});
    const attempt=b.finish(b.window.hflaMeasure.snapshot(),pending.promise);
    await drain();
    assert.equal(diagnostics(b).claim,Number(withdraw));
    if(withdraw)b.reject();
    pending.resolve({sha256_email_address:'a'.repeat(64)});
    assert.equal(await attempt,false);
    assert(!commands(b.queue()).some(name=>['event hfla_quote_submit','event conversion'].includes(name)));
    assert.doesNotMatch(JSON.stringify(b.queue()),/sha256_/);
  }
});

test('unrecognized, mixed or ambiguous markers never receive the isolated GCLID label',async()=>{
  for(const query of ['gclid=short','gclid=TEST-Isolated&gclid=TEST-Second','gclid=TEST-Isolated&gbraid=TEST-Second',
    'gbraid=TEST-Isolated','wbraid=TEST-Isolated','gclid=TEST-Isolated&fbclid=TEST-Second',
    'gclid=TEST-Isolated&gad_source=1']){
    const b=await browser(live,'/?'+query);
    b.accept();b.load();
    assert.deepEqual(labels(b),{});
  }
});

const auto='/?gad_campaignid=23901051766&gad_source=1&gbraid=ExampleBraid&gclid=ExampleClick';
test('one same-touch GCLID + GBRAID carries only a session campaign label',async()=>{
  const rows=new Map(),session=new Map();
  const b=await browser(live,auto,rows,session);
  assert.equal(b.scripts.length,0);
  b.accept();b.load();
  const expected={campaign_source:'google',campaign_medium:'cpc',campaign_name:'hfla_search_birthday_party_la'};
  assert.deepEqual(labels(b),expected);
  assert.doesNotMatch(JSON.stringify(b.queue()),/ExampleClick|ExampleBraid|23901051766/);
  assert.equal(b.window.hflaMeasure.snapshot().latest.params.utm_source,undefined);
  const later=await browser(live,'/pricing/',rows,session);
  later.load();assert.deepEqual(labels(later),expected);
  const otherTab=await browser(live,'/pricing/',rows);
  otherTab.load();assert.deepEqual(labels(otherTab),{});
  later.reject();
  assert.equal(session.has('hfla_auto_entry_v1'),false);
  assert.equal(rows.has('hfla_evidence_v4'),false);
});
test('no inferred campaign for expired, duplicate or conflicting touches',async()=>{
  for(const add of ['&wbraid=AnotherOne','&gclid=AnotherOne','&gad_extra=extra','&fbclid=SomeoneElse']){
    const b=await browser(live,auto+add);b.accept();b.load();assert.deepEqual(labels(b),{});
  }
  const rows=new Map(),session=new Map();
  const b=await browser(live,auto,rows,session);
  b.accept();b.load();
  const stored=JSON.parse(rows.get('hfla_evidence_v4'));
  stored.first.at=stored.latest.at=Date.now()-31*60*1000;
  rows.set('hfla_evidence_v4',JSON.stringify(stored));
  session.set('hfla_auto_entry_v1',JSON.stringify(stored.latest.at));
  const later=await browser(live,'/pricing/',rows,session);
  later.load();assert.deepEqual(labels(later),{});
});

for(const click of ['gclid','gbraid','wbraid']){
  test(click+' stays private while the tagged visit survives untagged internal navigation',async()=>{
    const b=await browser(live,'/?utm_source=testsearch&utm_medium=cpc&utm_campaign=party&utm_id=ad1'+
      '&utm_term=party+painting&utm_content=hero_a&gad_extra=test&'+click+'=TEST-OPAQUE');
    b.accept(); b.load();
    const expected={campaign_source:'testsearch',campaign_medium:'cpc',campaign_name:'party',
      campaign_id:'ad1',campaign_term:'party painting',campaign_content:'hero_a'};
    assert.deepEqual(labels(b),expected);
    for(const path of ['/pricing/','/contact/','/packages/','/hire-face-painter-los-angeles/','/plan-my-party/']){
      const p=await browser(live,path,b.rows);
      p.load();
      assert.deepEqual(labels(p),expected);
      assert.equal(p.queue()[5][2].page_location,origin+path);
      assert.doesNotMatch(JSON.stringify(p.queue()),/TEST-OPAQUE|gad_extra|utm_|[?&#]/);
    }
    const changed=await browser(live,'/plan-my-party/?gbraid=TEST-LATER',b.rows);
    changed.load();
    assert.deepEqual(labels(changed),{});
    assert.equal(changed.window.hflaMeasure.snapshot().first.params.utm_campaign,'party');
    assert.equal(changed.window.hflaMeasure.snapshot().latest.params.utm_source,undefined);
  });
}

test('reject personal, ambiguous, duplicate and click-shaped campaign labels',async()=>{
  const b=await browser(live,'/?utm_source=bad%40example.test&utm_medium=a&utm_medium=b&utm_campaign=ad_TEST-OPAQUE_extra'+
    '&gclid=TEST-OPAQUE&utm_date=bad&utm_content=Private_Person&utm_id=123_456_7890&utm_term=192.168.0.1');
  b.accept();b.load();
  assert.deepEqual(labels(b),{});
});

test('queue diagnostics count a receipt once through delayed loader retries and clear on withdrawal',async()=>{
  const b=await browser();
  b.accept();
  const one=b.finish(), two=b.finish();
  assert.deepEqual(diagnostics(b),{...empty,acceptance:1,eligibility:1,permit:1});
  b.load();
  assert.deepEqual(await Promise.all([one,two]),[true,false]);
  assert(!await b.finish());
  assert.deepEqual(diagnostics(b),{acceptance:1,eligibility:1,permit:1,claim:1,dispatch:1});
  assert(!JSON.stringify(b.queue()).includes('eligibility'));
  b.reject();
  assert.deepEqual(diagnostics(b),empty);
});

test('diagnostics separate accepted, eligible and no permit without making a claim',async()=>{
  for(const eligible of [true,false]){
    const b=await browser();
    b.accept();b.load();
    const finish=r=>b.window.hflaMeasure.finish('PLAN_MY_PARTY',r,'hfla_quote_submit');
    assert(!await finish({...receipt,duplicate:true}));
    assert.deepEqual(diagnostics(b),empty);
    assert(!await finish({...receipt,conversion_eligible:eligible,conversion_permit:null}));
    assert.deepEqual(diagnostics(b),{...empty,acceptance:1,eligibility:Number(eligible)});
    assert.equal(b.posts.length,0);
  }
});

test('unacknowledged claims do not dispatch and GPC revokes local measurements',async()=>{
  const b=await browser();
  b.accept();b.load();
  b.window.fetch=async()=>Response.json({ok:true,accepted:false});
  assert(!await b.finish());
  assert.deepEqual(diagnostics(b),{...empty,acceptance:1,eligibility:1,permit:1});
  b.navigator.globalPrivacyControl=true;
  assert.deepEqual(diagnostics(b),empty);
  assert(!await b.finish());
  assert.deepEqual(diagnostics(b),empty);
});
const safe=['consent default','set ads_data_redaction','set url_passthrough'];
const started=[...safe,'consent update','js','config '+live.measurement,'event page_view'];
const noGrant=queue=>assert.doesNotMatch(JSON.stringify(queue),/granted|config|event|page_view/);

test('pin the reviewed loader, keep commands private and leave the one-use handoff untouched until load',async()=>{
  const b=await browser();
  Object.assign(b.dataset,{script:'https://outside.example.test/x.js',queue:'other',measurement:'other',cpfMode:'capture'});
  b.accept();
  b.accept();
  assert.equal(b.scripts.length,1);
  assert.equal(b.scripts[0].src,live.script);
  assert.equal(b.window.other,undefined);
  assert(b.event());
  assert.deepEqual(commands(b.queue()),safe);
  noGrant(b.queue());
  const delayed=b.finish();
  const duplicate=b.finish();
  assert.equal(b.posts.length,0);
  assert(!b.rows.has(reserved));
  b.load();
  b.load();
  assert.deepEqual(commands(b.queue()),[...started,'event phone_click']);
  assert.equal(b.queue()[5][2].send_page_view,false);
  assert.equal(b.queue()[5][2].page_location, origin+'/plan-my-party/');
  assert.equal(await delayed,true);
  assert.equal(await duplicate,false);
  assert.equal(b.posts[0].referrerPolicy,'strict-origin');
  assert.equal(await b.finish(),false);
  assert.equal(b.posts.length,1);
  assert.equal(commands(b.queue()).at(-1),'event hfla_quote_submit');
});

for(const [why,change] of Object.entries({
  withdrawal:b=>b.reject(),
  deletion:b=>b.rows.delete(pref),
  reduction:b=>{const saved=JSON.parse(b.rows.get(pref));saved.consent.ad_storage='denied';b.rows.set(pref,JSON.stringify(saved));},
  malformed:b=>b.rows.set(pref,'{'),
  unavailable:b=>{b.localStorage.getItem=()=>{throw Error('unavailable');};},
  expired:b=>b.advance(180*day),
  future:b=>b.advance(-day),
  privacy:b=>{b.navigator.globalPrivacyControl=true;},
  sensitive:b=>{b.location.pathname='/checkout/';},
  detached:b=>{b.window[live.queue]=[];},
  removed:b=>b.scripts[0].remove(),
  failed:b=>b.scripts[0].onerror(),
  forged:b=>b.scripts[0].onload({isTrusted:false}),
})){
  test('late load closes without grants, events or reservations after '+why,async()=>{
    const b=await browser();
    b.accept();
    assert(b.event());
    const old=b.queue();
    change(b);
    b.load();
    assert.equal(b.window['ga-disable-'+live.measurement],true);
    assert.equal(await b.finish(),false);
    assert.equal(b.posts.length,0);
    assert(!b.rows.has(reserved));
    assert.equal(b.event(),false);
    noGrant(old);
    noGrant(b.queue());
  });
}

test('a known failure or unusable queue after loading blocks the first reservation and server request',async()=>{
  for(const fail of [b=>b.scripts[0].onerror(),b=>{b.window[live.queue]=[];},b=>Object.freeze(b.queue())]){
    const b=await browser();
    b.accept();b.load();fail(b);
    assert.equal(await b.finish(),false);
    assert(!b.rows.has(reserved));
    assert.equal(b.posts.length,0);
  }
});

test('a tag error aborts an outstanding request and suppresses a late acknowledgement',async()=>{
  const b=await browser(), deferred=Promise.withResolvers();
  b.accept();b.load();
  let signal;
  b.window.fetch=(_path,init)=>{signal=init.signal;return deferred.promise;};
  const result=b.finish();
  assert.equal(signal.aborted,false);
  b.scripts[0].onerror();
  assert.equal(signal.aborted,true);
  deferred.resolve(Response.json(granted(id)));
  assert.equal(await result,false);
  noGrant(b.queue());
});

test('each command rechecks storage while draining the private buffer',async()=>{
  const b=await browser();
  b.accept();
  const queue=b.queue(), pushed=[];
  queue.push=row=>{
    pushed.push(row);
    if(row[1]==='update')b.rows.delete(pref);
    return Array.prototype.push.call(queue,row);
  };
  b.load();
  assert.equal(b.window['ga-disable-'+live.measurement],true);
  assert.deepEqual(commands(pushed),['consent update','consent update']);
  assert.deepEqual({...pushed.at(-1)[2]},flags());
});

test('queued fetch and beacon recheck consent on send without blocking site requests',async()=>{
  const b=await browser(), calls=[];
  b.window.fetch=async input=>{calls.push(input);return new Response(null,{status:204});};
  b.navigator.sendBeacon=input=>{calls.push(input);return true;};
  b.accept(); b.load();
  const event=live.collector+'/g/collect?tid='+live.measurement;
  const ads='https://www.google.com/measurement/conversion?tid='+live.measurement;
  const send=b.window.fetch, beacon=b.navigator.sendBeacon;
  assert.equal((await send(event)).status,204);
  assert.equal(beacon(ads),true);
  assert.equal((await send(event+'other')).status,403);
  b.reject();
  assert.equal((await send(event)).status,403);
  assert.equal(beacon(ads),false);
  assert.equal((await send('/api/quote-request')).status,204);
  assert.deepEqual(calls,[event,ads,'/api/quote-request']);
});

test('pending cross-tab revocation and GPC disable delayed hits before a storage notification',async()=>{
  for (const revoke of [b=>b.rows.delete(pref),b=>{b.navigator.globalPrivacyControl=true;}]) {
    const b=await browser();
    b.accept(); b.load(); revoke(b);
    assert.equal((await b.window.fetch('https://analytics.google.com/g/collect?tid='+live.measurement)).status,403);
    assert.equal(b.posts.length,0);
  }
});

test('capture retains synchronous initialization and handoff with no loader',async()=>{
  const b=startBrowser(capture);
  b.accept();
  assert.deepEqual(b.policyRequests,[]);
  assert.deepEqual(commands(b.captured),started);
  assert.equal(b.scripts.length,0);
  assert.equal(b.queue(),undefined);
  assert(await b.finish());
  assert.equal(b.posts.length,1);
  assert.equal(commands(b.captured).at(-1),'event hfla_quote_submit');
});

test('withdrawal cancels the planner waiting on a delayed tag without consuming a permit',async()=>{
  const b=await browser();
  b.accept();
  const attempt=b.finish();
  b.reject();
  b.load();
  assert.equal(await attempt,false);
  assert.equal(b.posts.length,0);
  assert(!b.rows.has(reserved));
});
