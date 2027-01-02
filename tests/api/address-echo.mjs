// Synthetic script insertion in a VM. No scripts or network requests leave the fixture.
import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {measurementBuild} from '../../src/measurement/destination.mjs';
import {flags,origin} from '../wave4-browser-fixture.mjs';
import {explicitChoicePolicy} from '../c9-transport/measurement-policy-fixture.mjs';

const inline=['google-transport.js','consent.js'].map(f=>
  readFileSync(new URL('../../src/measurement/'+f,import.meta.url),'utf8')).join('\n');
const build=measurementBuild({HFLA_CPF_PRODUCTION_GOOGLE:'approved'});
const pref='hfla_measurement_preference_v4';
const A='gclid=TEST-Current';
function visit(query,{host=origin,saved=true,rows=new Map(),gpc=false,referrer='',state=null}={}){
  const location=new URL('/plan-my-party/?'+query,host);
  if(saved)rows.set(pref,JSON.stringify({at:Date.now(),consent:flags('granted')}));
  const storage=map=>({getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)});
  const listeners={},buttons={},scripts=[],reads=[];
  const window={location,fetch:explicitChoicePolicy,localStorage:storage(rows),sessionStorage:storage(new Map()),navigator:{globalPrivacyControl:gpc},
    history:{state,replaceState(next,_,url){this.state=next;if(url)location.href=new URL(url,location).href}},
    addEventListener(){},setTimeout:()=>1,clearTimeout(){}};
  const panel={querySelector:key=>({addEventListener:(_,fn)=>{buttons[key]=fn}}),querySelectorAll:()=>[]};
  const document={cookie:'',referrer,defaultView:window,currentScript:{dataset:{...build,cpfMode:'production',pagePath:location.pathname}},
    querySelector:()=>null,getElementById:k=>k==='hfla-choice'?panel:null,addEventListener:(type,fn)=>{listeners[type]=fn},
    createElement:()=>({remove(){this.isConnected=false}}),
    head:{appendChild(node){reads.push(location.href);scripts.push(node);node.isConnected=true}}};
  runInNewContext(inline,{...window,window,document,URL,AbortController,Response},{microtaskMode:'afterEvaluate'});
  listeners.DOMContentLoaded();
  return {location,reads,rows,history:window.history,m:window.hflaMeasure,queue:()=>window[build.queue]??[],
    accept:()=>buttons['[data-accept]'](),reject:()=>buttons['[data-reject]'](),
    load:()=>scripts[0]?.onload({target:scripts[0],isTrusted:true})};
}
function check(p,safe){
  assert.equal(p.reads.length,safe?1:0);
  p.load();
  assert.equal(Array.from(p.queue()).filter(r=>r[0]==='config').length,safe?1:0);
  assert.doesNotMatch(JSON.stringify(p.queue()),/test-current/i);
}

for(const [name,query,safe] of [
  ['clean',A+'&service=painting',true],
  ['echo',A+'&filters[region]=TEST-Current&service=painting',false],
  ['reverse','service=painting&filters[region]=TEST-Current&'+A,false],
  ['embedded',A+'&service=painting&preview=x-test-current',false],
  ['fragment',A+'&service=painting#TEST-Current',false],
  ['harmless',A+'&filters[region]=east&service=painting',true],
  ['encoded',A+'&service=painting&filters[region]=%54%45%53%54%2DCurrent',false],
]){
  test('observed URL / '+name,()=>{
    for(const saved of [false,true]){
      const p=visit(query,{saved});
      if(!saved){assert.equal(p.reads.length,0);p.accept()}
      check(p,safe);
      assert.equal(p.location.searchParams.get('service'),'painting');
      assert.equal(p.location.searchParams.has('gclid'),false);
      assert.equal(p.m.snapshot().latest.params.gclid,'TEST-Current');
    }
  });
}

for(const [name,tail] of [
  ['key','filters[TEST-current]=east'],['encoded key','%54EST%2DCurrent=east'],
  ['double escaped','filter=test%252dcurrent'],['nested anchor','#tab%3Dtest%252Dcurrent'],
  ['excess encoding','filter=test' + Array.from({length:5}).reduce(s=>encodeURIComponent(s),'%2d') + 'current'],
  ['bad escape','filter=%FF%2541'],
  ['unicode compatibility','filter=ＴＥＳＴ－Ｃｕｒｒｅｎｔ'],['long address','filter='+'x'.repeat(18000)],
  ['many selectors','filter=x&'.repeat(180)],['late fragment','#gclid=TEST-Another'],
]){
  test('unsafe or unresolved URL / '+name,()=>{
    const p=visit(A+'&service=painting&'+tail);
    check(p,false);
    assert.equal(p.location.searchParams.get('service'),'painting');
  });
}

for(const query of [
  'gclid=TEST-Current&gbraid=TEST-Companion&key=TEST-companion',
  'fbclid=TEST-Other&service=TEST-OTHER',
  'utm[source][gclid]=TEST-Other&filters[region]=TEST-Other',
  'gclid=TEST-One&gclid=TEST-Two&filters[region]=TEST-One',
  'gclid=TEST%252DCurrent&filter=TEST-current',
  'filters.vendorC.lickId=TEST-Other&service=TEST-OTHER',
  'vendorcl[ki]d=TEST-Other&service=TEST-OTHER',
  'vendorClick_Id=TEST-Other&service=TEST-OTHER',
]){
  test('inspect all raw click markers before filtering / '+query,()=>check(visit(query),false));
}

test('the optional loader rechecks the live location after consent and at delayed configuration',()=>{
  const p=visit(A+'&service=painting',{saved:false});
  p.location.hash='TeSt-Current';
  p.accept();
  check(p,false);
  const q=visit(A+'&service=painting');
  assert.equal(q.reads.length,1);
  q.location.hash='TeSt-Current';
  q.load();
  assert.equal(Array.from(q.queue()).filter(r=>r[0]==='config').length,0);
  assert.equal(q.m.event('phone_click'),false);
});

test('stored first and latest IDs cannot be exposed on a later untagged visit',()=>{
  const first=visit(A);
  const rows=first.rows;
  check(first,true);
  check(visit('gbraid=TEST-Next',{rows}),true);
  check(visit('service=painting&filter=TEST-Current',{rows}),false);
  check(visit('service=painting#TEST-Next',{rows}),false);
  const clean=visit('service=painting&discount=20%25&filters[region]=east#quote',{rows});
  check(clean,true);
  assert.equal(clean.location.searchParams.get('discount'),'20%');
  clean.reject();
  assert.equal(clean.m.snapshot().latest,null);
});

test('preview, GPC and withdrawal still suppress optional delivery',()=>{
  check(visit(A,{host:'https://abcdef12.happyfacesla.pages.dev'}),false);
  check(visit(A,{gpc:true}),false);
  const p=visit(A+'&service=painting#TEST-Current',{saved:false});
  p.reject();
  check(p,false);
  assert.equal(p.m.snapshot().latest,null);
});

const service='service=painting';
const tagged=A+'&'+service;
for(const [label,queries,safe] of [
  ['clean',[tagged,service+'&filter=west'],true],
  ['retained',[tagged,service+'&filter=TEST-Current'],false],
  ['conflicting',[tagged,'utm[source][network]=reddit&'+service+'&filter=TEST-Current'],false],
  ['overwritten',['gclid=TEST-First&'+service,'gbraid=TEST-Current&'+service,
    'gclid=TEST-Third&'+service+'&filter=TEST-Current'],false],
  ['encoded-fragment',[tagged+'#%54EST-Current'],false],
  ['unicode',[tagged+'#%54EST-Current%CC%87'],false],
  ['clean-unicode',[tagged+'#%54EST-Ad%CC%87'],true],
]){
  test('saved-grant address review / '+label,()=>{
    const rows=new Map();
    for(const [index,query] of queries.entries()){
      const p=visit(query,{rows,saved:false});
      if(index===0){
        assert.equal(p.reads.length,0);
        p.accept();
      }
      check(p,index<queries.length-1||safe);
      assert.equal(p.location.searchParams.get('service'),'painting');
    }
  });
}

for(const [label,referrer,safe] of [
  ['origin only',origin+'/',true],
  ['ordinary referral','https://example.test/article?filters[region]=west',true],
  ['retained value',origin+'/contact/?filter=TEST-Current',false],
  ['encoded value',origin+'/contact/?filter=%2554EST-Current%CC%87',false],
  ['differently tagged',origin+'/contact/?fbclid=TEST-Other',false],
]){
  test('inspect the referrer before optional loading / '+label,()=>check(visit(tagged,{referrer}),safe));
}

test('persisted ambiguities and overwritten identifiers are checked before cleanup',()=>{
  for(const params of [
    {fbclid:'TEST-Current',gclid:'TEST-First'},
    {utm_source:{fbclid:'TEST-Current'},gclid:'TEST-First'},
    {gclid:'TEST-Current',utm_source:'reddit'},
    {gclid:'TEST-%2543urrent'},
  ]){
    const rows=new Map(), latest={at:Date.now(),params};
    rows.set('hfla_evidence_v4',JSON.stringify({latest}));
    const p=visit('gclid=TEST-Next&'+service+'#%54EST-CURRENT%CC%87',{rows});
    check(p,false);
    assert.equal(p.m.snapshot().latest.params.gclid,'TEST-Next');
  }
});

test('discarded values never become public campaign labels on this or the following page',()=>{
  const rows=new Map();
  check(visit('gclid=TEST-First',{rows}),true);
  check(visit('gbraid=TEST-Current',{rows}),true);
  const page=visit('gclid=TEST-Next&utm_campaign=prefix_TEST-Current&utm_term=summer',{rows});
  check(page,true);
  assert.equal(page.m.snapshot().latest.params.utm_term,'summer');
  assert.doesNotMatch(JSON.stringify(page.m.snapshot()),/test-current/i);
  check(visit(service,{rows}),true);
});

test('reload of an unsafe history entry cannot lose a discarded marker or store a new one',()=>{
  const rows=new Map(), state={service:'painting'};
  check(visit(tagged,{rows}),true);
  const p=visit(service+'&utm[source][network]=reddit&filter=TEST-Current',{rows,state});
  check(p,false);
  assert.equal(p.history.state.service,'painting');
  assert.doesNotMatch(JSON.stringify(p.history.state),/test-current/i);
  check(visit(p.location.search.slice(1),{rows,state:p.history.state}),false);
  check(visit(service,{rows}),true);
});

test('late storage changes cannot make an existing address eligible for dispatch',()=>{
  const rows=new Map();
  const p=visit(service+'&filter=TEST-Current',{rows});
  assert.equal(p.reads.length,1);
  rows.set('hfla_evidence_v4',JSON.stringify({latest:{at:Date.now(),params:{gbraid:'TEST-Current'}}}));
  p.load();
  assert.equal(p.queue().filter(r=>r[0]==='config').length,0);
  assert.equal(p.m.event('phone_click'),false);
});
