// Reload the same history entry with its actual resulting URL and state.
// Check insertion as well as initialization. Neither invokes a real provider.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {measurementBuild} from '../../src/measurement/destination.mjs';
import {flags, origin} from '../wave4-browser-fixture.mjs';
import {explicitChoicePolicy} from '../c9-transport/measurement-policy-fixture.mjs';

const inline=['google-transport.js','consent.js'].map(file=>
  readFileSync(new URL('../../src/measurement/'+file,import.meta.url),'utf8')).join('\n');
const build=measurementBuild({HFLA_CPF_PRODUCTION_GOOGLE:'approved'});
const pref='hfla_measurement_preference_v4';
const unsafe='/plan-my-party/?gclid=TEST-Current&service=painting&filter=TEST-Current';
function visit(url,initialState,rows=new Map(),stateWrite='normal'){
  const location=new URL(url,origin), scripts=[], handlers={};
  const store=map=>({getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)});
  let state=structuredClone(initialState);
  const history={
    get state(){return structuredClone(state)},
    replaceState(next,_,href){
      const changing=JSON.stringify(next)!==JSON.stringify(state);
      if(changing && stateWrite==='throw')throw Error('state write blocked');
      if(changing && stateWrite==='ignore')return;
      state=structuredClone(next);
      if(href!==undefined)location.href=new URL(href,location).href;
    }
  };
  const window={history,location,fetch:explicitChoicePolicy,localStorage:store(rows),sessionStorage:store(new Map()),navigator:{},
    addEventListener(){},setTimeout:()=>1,clearTimeout(){}};
  const panel={querySelector:k=>({addEventListener:(_,fn)=>{handlers[k]=fn}}),querySelectorAll:()=>[]};
  const document={cookie:'',defaultView:window,
    currentScript:{dataset:{...build,cpfMode:build.mode,pagePath:location.pathname}},
    getElementById:k=>k==='hfla-choice'?panel:null,querySelector:()=>null,
    addEventListener:(k,fn)=>{handlers[k]=fn},createElement:()=>({remove(){this.isConnected=false}}),
    head:{appendChild:s=>{scripts.push(s);s.isConnected=true}}};
  runInNewContext(inline,{...window,window,document,URL,AbortController,Response},{microtaskMode:'afterEvaluate'});
  handlers.DOMContentLoaded();
  return {history,location,rows,
    reload:()=>visit(location.href,history.state,rows,stateWrite),
    accept:()=>handlers['[data-accept]'](),
    reject:()=>handlers['[data-reject]'](),
    check(enabled){
      for(const s of scripts)s.onload({target:s,isTrusted:true});
      const commands=Array.from(window[build.queue]??[]);
      assert.equal(scripts.length,Number(enabled));
      assert.equal(commands.filter(row=>row[0]==='config').length,Number(enabled));
      assert.deepEqual(commands.filter(row=>row[0]==='event').map(row=>row[1]),enabled?['page_view']:[]);
      assert.doesNotMatch(JSON.stringify(commands),/test-current/i);
    }};
}

for(const [label,state] of [
  ['array',[2]],['string','step-two'],['number',2],['false',false],['zero',0],
  ['date',new Date('2026-01-01')],['map',new Map([['step',2]])],
]){
  for(const choice of ['unselected','refused','granted']){
    test('unsafe history retains app state / '+label+' / '+choice,()=>{
      const rows=new Map();
      if(choice==='granted')rows.set(pref,JSON.stringify({at:Date.now(),consent:flags('granted')}));
      const current=visit(unsafe,state,rows);
      if(choice==='refused')current.reject();
      current.check(false);
      assert.deepEqual(current.history.state,state);
      assert.equal(current.location.searchParams.get('service'),'painting');
      const reload=current.reload();
      if(choice!=='granted')reload.accept();
      reload.check(false);
      assert.deepEqual(reload.history.state,state);
      assert.equal(reload.location.searchParams.get('service'),'painting');
      visit('/contact/',null,rows).check(true);
    });
  }
}

for(const [label,state] of [['null',null],['object',{step:2,selected:['paint'],nested:{open:true}}]]){
  test('normal app state and passive Contact remain usable / '+label,()=>{
    const p=visit('/contact/',state);
    p.accept();
    p.check(true);
    assert.deepEqual(p.history.state,state);
    p.reload().check(true);
  });
  test('a clean functional filter survives a reload before grant / '+label,()=>{
    const p=visit('/plan-my-party/?service=painting&filter=west&gclid=TEST-Current',state);
    assert.equal(p.location.searchParams.has('gclid'),false);
    assert.deepEqual(p.history.state,state);
    const reload=p.reload();
    reload.accept();
    reload.check(true);
  });
  for(const write of ['normal','ignore','throw']){
    test('a missing safety marker cannot revive an unsafe entry / '+label+' / '+write,()=>{
      const p=visit(unsafe,state,new Map(),write);
      p.check(false);
      assert.equal(p.rows.size,0);
      assert.doesNotMatch(JSON.stringify(p.history.state),/test-current|filter|painting/i);
      if(state)for(const key of Object.keys(state))assert.deepEqual(p.history.state[key],state[key]);
      const reload=p.reload();
      reload.accept();
      reload.check(false);
      assert.equal(reload.location.searchParams.get('service'),'painting');
    });
  }
}
