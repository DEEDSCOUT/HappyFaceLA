// Run the two inline scripts as compiled. The document records script requests
// without making them, and the only receiver is the in-memory acknowledgement.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {measurementBuild} from '../../src/measurement/destination.mjs';
import {day, flags, granted, origin} from '../wave4-browser-fixture.mjs';

const source=['google-transport.js','consent.js'].map(file=>
  readFileSync(new URL('../../src/measurement/'+file,import.meta.url),'utf8')).join('\n');
const live=measurementBuild({HFLA_CPF_PRODUCTION_GOOGLE:'approved'});
const capture=measurementBuild({HFLA_CPF_PREVIEW_ORIGIN:'https://hfla-staging-preview.pages.dev'});
const pref='hfla_measurement_preference_v4', reserved='hfla_emitted_v4';
const id='lead_'+'a'.repeat(28);
const receipt={ok:true,persisted:true,received:true,duplicate:false,conversion_eligible:true,
  lead_id:id,leadId:id,website_lead_id:id,conversion_permit:crypto.randomUUID()};

function browser(build=live, path='/plan-my-party/', rows=new Map(), session=new Map()){
  const scripts=[], captured=[], posts=[], handlers={};
  const location=new URL(path,build===live ? origin : 'https://abcdfabc.hfla-staging-preview.pages.dev');
  const dataset={...build,cpfMode:build.mode,pagePath:location.pathname};
  const navigator={globalPrivacyControl:false};
  let now=Date.now();
  const localStorage={getItem:key=>rows.get(key)??null,setItem:(key,value)=>rows.set(key,value),
    removeItem:key=>rows.delete(key)};
  const panel={querySelector:key=>({addEventListener:(_,fn)=>{handlers[key]=fn;}})};
  const document={currentScript:{dataset},cookie:'',getElementById:key=>key==='hfla-choice'?panel:null,
    querySelector:()=>null,addEventListener:(type,fn)=>{if(type==='DOMContentLoaded')handlers.dom=fn;},
    createElement:()=>({remove(){this.isConnected=false;}}),
    head:{appendChild(node){scripts.push(node);node.isConnected=true;}}};
  const sessionStorage={getItem:key=>session.get(key)??null,setItem:(key,value)=>session.set(key,value),
    removeItem:key=>session.delete(key)};
  const window={location,navigator,localStorage,sessionStorage,addEventListener(){},setTimeout:()=>1,clearTimeout(){},
    async fetch(path,init){
      assert.equal(path,'/api/conversion-handoff');
      assert.equal(init.method,'POST');
      posts.push(init);
      return Response.json(granted(id));
    }};
  Object.defineProperty(window,'hflaGoogleCapture',{value:Object.freeze((...args)=>{captured.push(args);return true;})});
  runInNewContext(source,{...window,window,document,URL,Response,AbortController,Date:class extends Date{static now(){return now;}}});
  handlers.dom();
  return {window,location,navigator,dataset,rows,localStorage,scripts,posts,captured,
    accept:()=>handlers['[data-accept]'](),reject:()=>handlers['[data-reject]'](),
    queue:()=>window[live.queue],load:()=>scripts[0].onload({isTrusted:true,target:scripts[0]}),
    advance:ms=>{now+=ms;},event:()=>window.hflaMeasure.event('phone_click'),
    finish:()=>window.hflaMeasure.finish('PLAN_MY_PARTY',receipt,'hfla_quote_submit')};
}
test('SMS actions respect consent and withdrawal and do not forward the href',()=>{
  const b=browser();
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

const auto='/?gad_campaignid=23901051766&gad_source=1&gbraid=ExampleBraid&gclid=ExampleClick';
test('one same-touch GCLID + GBRAID carries only a session campaign label',()=>{
  const rows=new Map(),session=new Map();
  const b=browser(live,auto,rows,session);
  assert.equal(b.scripts.length,0);
  b.accept();b.load();
  const expected={campaign_source:'google',campaign_medium:'cpc',campaign_name:'hfla_search_birthday_party_la'};
  assert.deepEqual(labels(b),expected);
  assert.doesNotMatch(JSON.stringify(b.queue()),/ExampleClick|ExampleBraid|23901051766/);
  assert.equal(b.window.hflaMeasure.snapshot().latest.params.utm_source,undefined);
  const later=browser(live,'/pricing/',rows,session);
  later.load();assert.deepEqual(labels(later),expected);
  const otherTab=browser(live,'/pricing/',rows);
  otherTab.load();assert.deepEqual(labels(otherTab),{});
  later.reject();
  assert.equal(session.has('hfla_auto_entry_v1'),false);
  assert.equal(rows.has('hfla_evidence_v4'),false);
});
test('no inferred campaign for expired, duplicate or conflicting touches',()=>{
  for(const add of ['&wbraid=AnotherOne','&gclid=AnotherOne','&gad_extra=extra','&fbclid=SomeoneElse']){
    const b=browser(live,auto+add);b.accept();b.load();assert.deepEqual(labels(b),{});
  }
  const rows=new Map(),session=new Map();
  const b=browser(live,auto,rows,session);
  b.accept();b.load();
  const stored=JSON.parse(rows.get('hfla_evidence_v4'));
  stored.first.at=stored.latest.at=Date.now()-31*60*1000;
  rows.set('hfla_evidence_v4',JSON.stringify(stored));
  session.set('hfla_auto_entry_v1',JSON.stringify(stored.latest.at));
  const later=browser(live,'/pricing/',rows,session);
  later.load();assert.deepEqual(labels(later),{});
});

for(const click of ['gclid','gbraid','wbraid']){
  test(click+' stays private while the tagged visit survives untagged internal navigation',async()=>{
    const b=browser(live,'/?utm_source=testsearch&utm_medium=cpc&utm_campaign=party&utm_id=ad1'+
      '&utm_term=party+painting&utm_content=hero_a&gad_extra=test&'+click+'=TEST-OPAQUE');
    b.accept(); b.load();
    const expected={campaign_source:'testsearch',campaign_medium:'cpc',campaign_name:'party',
      campaign_id:'ad1',campaign_term:'party painting',campaign_content:'hero_a'};
    assert.deepEqual(labels(b),expected);
    for(const path of ['/pricing/','/contact/','/packages/','/hire-face-painter-los-angeles/','/plan-my-party/']){
      const p=browser(live,path,b.rows);
      p.load();
      assert.deepEqual(labels(p),expected);
      assert.equal(p.queue()[5][2].page_location,origin+path);
      assert.doesNotMatch(JSON.stringify(p.queue()),/TEST-OPAQUE|gad_extra|utm_|[?&#]/);
    }
    const changed=browser(live,'/plan-my-party/?gbraid=TEST-LATER',b.rows);
    changed.load();
    assert.deepEqual(labels(changed),{});
    assert.equal(changed.window.hflaMeasure.snapshot().first.params.utm_campaign,'party');
    assert.equal(changed.window.hflaMeasure.snapshot().latest.params.utm_source,undefined);
  });
}

test('reject personal, ambiguous, duplicate and click-shaped campaign labels',()=>{
  const b=browser(live,'/?utm_source=bad%40example.test&utm_medium=a&utm_medium=b&utm_campaign=ad_TEST-OPAQUE_extra'+
    '&gclid=TEST-OPAQUE&utm_date=bad&utm_content=Private_Person&utm_id=123_456_7890&utm_term=192.168.0.1');
  b.accept();b.load();
  assert.deepEqual(labels(b),{});
});

test('queue diagnostics count a receipt once through delayed loader retries and clear on withdrawal',async()=>{
  const b=browser();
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
    const b=browser();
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
  const b=browser();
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
  const b=browser();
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
    const b=browser();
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
    const b=browser();
    b.accept();b.load();fail(b);
    assert.equal(await b.finish(),false);
    assert(!b.rows.has(reserved));
    assert.equal(b.posts.length,0);
  }
});

test('a tag error aborts an outstanding request and suppresses a late acknowledgement',async()=>{
  const b=browser(), deferred=Promise.withResolvers();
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

test('each command rechecks storage while draining the private buffer',()=>{
  const b=browser();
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
  const b=browser(), calls=[];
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
    const b=browser();
    b.accept(); b.load(); revoke(b);
    assert.equal((await b.window.fetch('https://analytics.google.com/g/collect?tid='+live.measurement)).status,403);
    assert.equal(b.posts.length,0);
  }
});

test('capture retains synchronous initialization and handoff with no loader',async()=>{
  const b=browser(capture);
  b.accept();
  assert.deepEqual(commands(b.captured),started);
  assert.equal(b.scripts.length,0);
  assert.equal(b.queue(),undefined);
  assert(await b.finish());
  assert.equal(b.posts.length,1);
  assert.equal(commands(b.captured).at(-1),'event hfla_quote_submit');
});

test('withdrawal cancels the planner waiting on a delayed tag without consuming a permit',async()=>{
  const b=browser();
  b.accept();
  const attempt=b.finish();
  b.reject();
  b.load();
  assert.equal(await attempt,false);
  assert.equal(b.posts.length,0);
  assert(!b.rows.has(reserved));
});
