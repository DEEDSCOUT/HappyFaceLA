// Local VM only. Exercise the raw inline runtime and actual public snapshot interface.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {asJson, flags, origin, site} from '../wave4-browser-fixture.mjs';
import {measurementBuild} from '../../src/measurement/destination.mjs';
import {explicitChoicePolicy} from '../c9-transport/measurement-policy-fixture.mjs';

const pair='gclid=TEST-Current&gbraid=TEST-Companion';
const click='gclid=TEST-Current';
const evidence='hfla_evidence_v4';
const latest=p=>asJson(p.m.snapshot().latest?.params??null);

for (const [prefix,tail,expected] of [
  [click,'utm_medium[0]=cpc&utm_campaign=Spring',{utm_campaign:'Spring'}],
  [click,'utm_medium[0]=cpc&utm_campaign=Spring_CPC',{utm_campaign:'Spring_CPC'}],
  [click,'utm%5Bsource%5D=reddit',null],
  [click,'utm%5Bsource%5D%5Bvalue%5D=reddit',null],
  [pair,'utm[source][network]=reddit',null],
  [pair,'filters[utm][source]=reddit',null],
  [pair,'rdt[cid][value]=TEST-Other',null],
  [pair,'utm_source=google&utm_source[0]=reddit&utm_medium=cpc',{utm_medium:'cpc'}],
]) {
  test('prior review / '+tail,()=>{
    const s=site();
    const p=s.open('/contact/?service=painting&'+prefix+'&'+tail);
    p.accept();
    assert.equal(p.url,'/contact/?service=painting');
    assert.deepEqual(latest(p),expected);
    assert.deepEqual(latest(s.open('/plan-my-party/')),expected);
  });
}

for (const field of [
  'utm_source.network','filters.utm_source','filters[0].utm_medium','utm[medium][type]',
  'filters[utm][source]','utm%5Bsource%5D%2Enetwork','utm[source][network]',
  'filters.utm.source.platform[network]','utm[source][platform][network]','source.platform[0]',
  'rdt.cid.provider','rdt[cid][value]','gclid.secondary','srsltid.free','g[cl][id][more]',
  'sub[li][fat][id].type','utm%5Fsource','ＵＴＭ［ｓｏｕｒｃｅ］.site',
  'filters[utm][0][source].network','utm[source.network','amp;utm_source',
]) {
  test('aliased landing and storage / '+field,()=>{
    const extra=new URLSearchParams([[field,'reddit']]).toString();
    for(const query of [extra, pair+'&'+extra,extra+'&'+click]){
      const s=site();
      s.open('/?gclid=TEST-Prior').accept();
      s.advance(10);
      const landing=s.open('/?service=painting&'+query);
      assert.equal(landing.url,'/?service=painting');
      for(const p of [landing,s.open('/contact/')]){
        assert.equal(latest(p),null);
        assert.equal(p.m.snapshot().first,null);
      }
    }
    const p=site().open('/?'+pair+'&'+extra);
    p.set(['ad_storage','ad_user_data']);
    assert.equal(latest(p),null);
    const storage=site();
    storage.open('/?'+pair).accept();
    const touches=JSON.parse(storage.localStorage.getItem(evidence));
    for (const t of [touches.first,touches.latest])t.params[field]='reddit';
    storage.localStorage.setItem(evidence,JSON.stringify(touches));
    assert.equal(latest(storage.open('/contact/')),null);
  });
}

for (const [key,value,alias] of [
  ['utm_source','google','filters[utm][source]'],
  ['utm_medium','cpc','filters[0].utm_medium'],
  ['utm_source_platform','Google Ads','utm[source][platform][network]'],
  ['utm_source_platform','Google Ads','source.platform[0]'],
  ['utm_source_platform','Google Ads','utm_platform[0]'],
]) {
  test('suppress colliding canonical '+key+' with '+alias+' in either order',()=>{
    for(const reverse of [false,true]){
      const labels=[[key,value],[alias,value],['utm_campaign','Spring_CPC'],['utm_term','prefix_TEST-Current']];
      if(reverse)labels.reverse();
      const s=site();
      s.open('/?gclid=TEST-Prior').accept();
      s.advance(12);
      const page=s.open('/?'+pair+'&gad_source=1&'+new URLSearchParams(labels));
      assert.deepEqual(latest(page),{utm_campaign:'Spring_CPC'});
      assert.equal(page.m.snapshot().first.params.gclid,'TEST-Prior');
      assert.deepEqual(latest(s.open('/contact/')),{utm_campaign:'Spring_CPC'});
    }
  });
}

test('a stored object cannot hide an unrelated channel beside a clean pair',()=>{
  for(const added of [{utm:{source:'other'}},{filters:[{rdt:{cid:'TEST-Other'}}]}]){
    const s=site();
    s.open('/?'+pair+'&utm_campaign=Summer+Party').accept();
    const touches=JSON.parse(s.localStorage.getItem(evidence));
    for(const t of [touches.first,touches.latest])Object.assign(t.params,added);
    s.localStorage.setItem(evidence,JSON.stringify(touches));
    assert.deepEqual(latest(s.open('/contact/')),{utm_campaign:'Summer Party'});
  }
});

test('campaign and ordinary filters survive canonical decoding and clean navigation',()=>{
  const s=site();
  const page=s.open('/?g%63lid=TEST-Current&gbraid=TEST-Companion&utm%5Fsource=google&utm_medium=cpc'+
    '&utm_source_platform=Google+Ads&utm_campaign=Summer+Party&gad_source=1&gad_campaignid=42'+
    '&service=paint&filters[region]=west&filters.source=catalog&discount=20%25');
  page.accept();
  const params={gclid:'TEST-Current',gbraid:'TEST-Companion',utm_source:'google',utm_medium:'cpc',
    utm_source_platform:'Google Ads',utm_campaign:'Summer Party',gad_source:'1',gad_campaignid:'42'};
  assert.deepEqual(latest(page),params);
  assert.deepEqual(Object.fromEntries(new URL(page.url,origin).searchParams),{
    service:'paint','filters[region]':'west','filters.source':'catalog',discount:'20%'});
  s.advance(10);
  const next=s.open('/?gbraid=TEST-Next');
  assert.deepEqual(latest(next),{gbraid:'TEST-Next'});
  assert.deepEqual(asJson(next.m.snapshot().first.params),params);
  next.reject();
  assert.equal(latest(s.open('/contact/')),null);
});

const inline=['google-transport.js','consent.js'].map(file=>
  readFileSync(new URL('../../src/measurement/'+file,import.meta.url),'utf8')).join('\n');
const live=measurementBuild({HFLA_CPF_PRODUCTION_GOOGLE:'approved'});
function replay(host,replace,gpc=false) {
  const location=new URL('/contact/?'+pair+'&utm[source][network]=reddit',host);
  const navigator={globalPrivacyControl:gpc};
  const scripts=[], listeners={};
  const rows=new Map([['hfla_measurement_preference_v4',JSON.stringify({at:Date.now(),consent:flags('granted')})]]);
  const localStorage={getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k)};
  const window={location,navigator,fetch:explicitChoicePolicy,localStorage,sessionStorage:localStorage,setTimeout:()=>1,clearTimeout(){},
    history:{replaceState:(_,__,url)=>replace(location,url)},addEventListener(){}};
  const document={defaultView:window,currentScript:{dataset:{...live,cpfMode:'production',pagePath:'/contact/'}},
    cookie:'',getElementById:()=>null,querySelector:()=>null,createElement:()=>({remove(){}}),
    addEventListener:(type,fn)=>{listeners[type]=fn},head:{appendChild:node=>scripts.push(node)}};
  runInNewContext(inline,{...window,window,document,URL,Response,AbortController},{microtaskMode:'afterEvaluate'});
  listeners.DOMContentLoaded();
  if(scripts.length)scripts[0].onload({isTrusted:true,target:scripts[0]});
  return {window,scripts,queue:window[live.queue]??[]};
}

for(const [reason,replace] of [['throws',()=>{throw Error('unavailable')}],['silently fails',()=>{}]]){
  test('no remote measurement if URL cleanup '+reason,()=>{
    const p=replay(origin,replace);
    assert.equal(p.scripts.length,0);
    assert.equal(p.queue.length,0);
    assert.equal(p.window.hflaMeasure.event('phone_click'),false);
    assert.equal(p.window.hflaMeasure.snapshot().latest,null);
  });
}

test('a clean production Contact view is passive and copied production or GPC stays silent',()=>{
  const replace=(location,url)=>{location.href=new URL(url,location).href};
  for(const host of [origin,'https://www.happyfacesla.com']){
    const p=replay(host,replace);
    assert.equal(p.scripts.length,1);
    assert.deepEqual(Array.from(p.queue).filter(row=>row[0]==='event').map(row=>row[1]),['page_view']);
    assert.doesNotMatch(JSON.stringify(p.queue),/TEST-Current|TEST-Companion|reddit/);
  }
  for(const p of [replay('https://abcdef12.happyfacesla.pages.dev',replace),replay(origin,replace,true)]){
    assert.equal(p.scripts.length,0);
    assert.equal(p.queue.length,0);
    assert.equal(p.window.hflaMeasure.snapshot().latest,null);
  }
});
