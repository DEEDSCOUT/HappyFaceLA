// Exercise the same inline program for initial markers, both prior touches
// and reloads. Script insertion is observed synchronously. No host is contacted.
import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {measurementBuild} from '../../src/measurement/destination.mjs';
import {flags,origin} from '../wave4-browser-fixture.mjs';
import {explicitChoicePolicy} from '../c9-transport/measurement-policy-fixture.mjs';

const source=['google-transport.js','consent.js'].map(file=>
  readFileSync(new URL('../../src/measurement/'+file,import.meta.url),'utf8')).join('\n');
const build=measurementBuild({HFLA_CPF_PRODUCTION_GOOGLE:'approved'});
const choice='hfla_measurement_preference_v4', evidence='hfla_evidence_v4';
const key='TEST-Current', path='/plan-my-party/?service=painting';
const touch=params=>({at:Date.now(),params});
function open(url,{rows=new Map(),state={step:2},gpc=false,referrer=''}={}){
  const location=new URL(url,origin), scripts=[], actions={};
  const store=map=>({getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)});
  const history={state,replaceState(next,_,url){this.state=next;if(url)location.href=new URL(url,location).href}};
  const window={history,location,fetch:explicitChoicePolicy,localStorage:store(rows),sessionStorage:store(new Map()),
    navigator:{globalPrivacyControl:gpc},addEventListener(){},setTimeout:()=>1,clearTimeout(){}};
  const panel={querySelector:k=>({addEventListener:(_,fn)=>{actions[k]=fn}}),querySelectorAll:()=>[]};
  const document={cookie:'',referrer,defaultView:window,
    currentScript:{dataset:{...build,cpfMode:'production',pagePath:location.pathname}},
    getElementById:k=>k==='hfla-choice'?panel:null,querySelector:()=>null,
    addEventListener:(k,fn)=>{actions[k]=fn},createElement:()=>({remove(){this.isConnected=false}}),
    head:{appendChild:script=>{scripts.push(script);script.isConnected=true}}};
  runInNewContext(source,{...window,window,document,URL,AbortController,Response},{microtaskMode:'afterEvaluate'});
  actions.DOMContentLoaded();
  return {rows,location,history,m:window.hflaMeasure,
    accept:()=>actions['[data-accept]'](),deny:()=>actions['[data-reject]'](),
    reload:()=>open(location.href,{rows,state:history.state}),
    observe(){
      for(const script of scripts)script.onload({target:script,isTrusted:true});
      const queue=window[build.queue]??[];
      assert.doesNotMatch(JSON.stringify(queue),/test[- +]current/i);
      assert.equal(location.searchParams.get('service'),'painting');
      return [scripts.length,queue.filter(row=>row[0]==='config').length];
    }};
}
function granted(){
  return new Map([[choice,JSON.stringify({at:Date.now(),consent:flags('granted')})]]);
}

for(const [label,field,value,tail] of [
  ['source then marker','utm[source][gclid]',key,'&filter=TEST-Current'],
  ['medium then marker','utm_medium[gbraid]',key,'&filter=%2554EST-Current'],
  ['platform then marker','utm_source_platform[fbclid]',key,'#TEST-Current%CC%87'],
  ['nested vendor','outer[utm][source][rdt][cid]',key,'&TEST-current=value'],
  ['space in stored identifier','gclid','TEST Current','&filter=TEST+Current'],
  ['encoded plus','gclid','TEST Current','&filter=TEST%2BCurrent'],
  ['nested plus','gbraid','TEST Current','&filter=TEST%252BCurrent'],
  ['space in address','wbraid','TEST+Current','&filter=TEST%20Current'],
  ['encoded stored value','gclid','TEST-%2543urrent','&filter=TEST-Current'],
]){
  for(const position of ['entry','first','latest']){
    test(label+' / '+position,()=>{
      const rows=granted();
      const supplied={[field]:value};
      if(position!=='entry'){
        const pair=position==='first'
          ? {first:touch(supplied),latest:touch({gbraid:'TEST-Other'})}
          : {latest:touch(supplied)};
        rows.set(evidence,JSON.stringify(pair));
      }
      const marker=position==='entry'?'&'+new URLSearchParams(supplied):'';
      const p=open(path+marker+tail,{rows});
      assert.deepEqual(p.observe(),[0,0]);
      assert.deepEqual(p.reload().observe(),[0,0]);
    });
  }
}

for(const decision of ['unselected','refused','gpc']){
  for(const [name,tail,referrer,unsafe] of [
    ['unrelated','&filter=west', '',false],
    ['retained','&filter=TEST-Current','',true],
    ['decoded','&filter=%2554EST-Current%CC%87','',true],
    ['anchor','#TEST-Current','',true],
    ['referrer','',origin+'/contact/?filter=TEST-Current',true],
  ]){
    test('same entry after reload / '+decision+' / '+name,()=>{
      const p=open(path+'&gclid=TEST-Current'+tail,{gpc:decision==='gpc',referrer});
      if(decision==='refused')p.deny();
      assert.equal(p.location.searchParams.has('gclid'),false);
      assert.deepEqual(p.observe(),[0,0]);
      assert.equal(p.history.state.step,2);
      assert.doesNotMatch(JSON.stringify(p.history.state),/test-current|filter|service|painting/i);
      assert.deepEqual([...p.rows.keys()],decision==='unselected'?[]:[choice]);
      if(decision==='gpc'){
        const rejected=JSON.parse(p.rows.get(choice));
        assert.deepEqual(rejected.consent,flags());
        assert.equal(rejected.defaultCalifornia,undefined);
      }
      const reload=p.reload();
      reload.accept();
      assert.deepEqual(reload.observe(),unsafe?[0,0]:[1,1]);
      assert.equal(reload.m.snapshot().latest,null);
      assert.deepEqual(open(path,{rows:p.rows}).observe(),[1,1]);
    });
  }
}

for(const status of ['missing','expired','denied','gpc']){
  test('unusable preference cannot erase the warning / '+status,()=>{
    const rows=granted();
    if(status==='missing')rows.delete(choice);
    if(status==='expired')rows.set(choice,JSON.stringify({at:1,consent:flags('granted')}));
    if(status==='denied')rows.set(choice,JSON.stringify({at:Date.now(),consent:flags()}));
    rows.set(evidence,JSON.stringify({latest:touch({gclid:key})}));
    const p=open(path+'&filter=TEST-Current',{rows,gpc:status==='gpc'});
    assert.equal(rows.has(evidence),false);
    assert.doesNotMatch(JSON.stringify(p.history.state),/test-current/i);
    if(status!=='gpc')p.accept();
    assert.deepEqual(p.observe(),[0,0]);
    const reload=p.reload();
    reload.accept();
    assert.deepEqual(reload.observe(),[0,0]);
    assert.equal(reload.m.snapshot().latest,null);
  });
}

test('a mixed selector vetoes an echo without treating its channel value as a private label',()=>{
  const rows=granted();
  rows.set(evidence,JSON.stringify({latest:touch({'utm[source][gclid]':'reddit',utm_campaign:'Spring_Reddit'})}));
  const page=open(path+'&filter=west',{rows});
  assert.deepEqual(page.observe(),[1,1]);
  assert.equal(page.m.snapshot().latest.params.utm_campaign,'Spring_Reddit');
});
