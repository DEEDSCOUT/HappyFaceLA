// In-memory browser only. The mock document records script nodes without fetching them.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {measurementBuild} from '../src/measurement/destination.mjs';
import {policyForHtml} from '../scripts/check-delivery.mjs';
import {adsId, shadowDestination} from './c9-transport/measurement-policy-fixture.mjs';

const source = readFileSync(new URL('../src/measurement/google-transport.js', import.meta.url), 'utf8');
const canonical = 'https://happyfacesla.com';
const rehearsal = 'https://abcdfabc.hfla-staging-preview.pages.dev';
const stage = {HFLA_CPF_PREVIEW_ORIGIN:'https://hfla-staging-preview.pages.dev'};
const release = {HFLA_CPF_PRODUCTION_GOOGLE:'approved'};
const keys = ['analytics_storage','ad_storage','ad_user_data','ad_personalization'];
const states = value => Object.fromEntries(keys.map(k=>[k,value]));
const record = () => ({at:Date.now(), consent:states('granted')});

function host(build, origin, gpc=false, captureProfile='1') {
  const scripts=[], captures=[], saved=record(), flags={}, storage={value:saved};
  const policy={defaults:states('denied'),consent:saved.consent,expiresAt:saved.at+180*86400000,redactAdsData:true};
  const window={addEventListener:(key,fn)=>{flags[key]=fn;}};
  Object.defineProperty(window,'hflaGoogleCapture',{value:Object.freeze((...args)=>{captures.push(args);return true;})});
  const document={currentScript:{dataset:{...build,cpfMode:build.mode,captureProfile}},addEventListener:()=>{},
    createElement:()=>({remove(){this.removed=true;}}),head:{appendChild:node=>scripts.push(node)}};
  const factory=runInNewContext(source+'\ncreateGoogleAdapter;',{
    window,document,location:{origin},navigator:{globalPrivacyControl:gpc},
    localStorage:{getItem:()=>JSON.stringify(storage.value)},setTimeout:()=>1,clearTimeout:()=>{},
  });
  const adapter=factory();
  return {adapter,scripts,window,captures,policy,storage,flags};
}

test('no public activation from an absent, conflicting, malformed or preview-only build selection',()=>{
  assert.equal(measurementBuild({}).mode,'off');
  assert.throws(()=>measurementBuild({...stage,...release}));
  assert.throws(()=>measurementBuild({HFLA_CPF_PREVIEW_ORIGIN:'https://untrusted.example.test'}));
  assert.throws(()=>measurementBuild({HFLA_CPF_PRODUCTION_GOOGLE:'true'}));
  assert.equal(host(measurementBuild({}),canonical).adapter,undefined);
  for (const origin of [canonical,stage.HFLA_CPF_PREVIEW_ORIGIN,rehearsal+'.example.test']) {
    assert.equal(host(measurementBuild(stage),origin).adapter,undefined);
  }
});

test('a copied release setting cannot enable delivery on previews, incomplete Pages builds or demos',()=>{
  const production=measurementBuild(release);
  const pages={...release,CF_PAGES:'1',CF_PAGES_BRANCH:'main'};
  assert.deepEqual(measurementBuild(pages),production);
  const tag='<script data-cpf-mode="production" data-measurement="'+production.measurement+
    '" data-script="'+production.script+'" data-queue="'+production.queue+'">void 0</script>';
  for(const metadata of [
    {CF_PAGES:'1'}, {CF_PAGES_BRANCH:'main'}, {CF_PAGES_URL:'https://preview.example.test'},
    {CF_PAGES_COMMIT_SHA:'abc'}, {CF_PAGES:'0',CF_PAGES_BRANCH:'main'},
    {...pages,CF_PAGES_BRANCH:'event-platform/phase2b-upgrade'}, {...pages,CF_PAGES_BRANCH:'main-preview'},
    {...pages,HFLA_VISUAL_PREVIEW:'1'}, {HFLA_LOCAL_DEMO:'1'},
  ]){
    const build=measurementBuild({...release,...metadata});
    assert.equal(build.mode,'off');
    for(const key of ['collector','queue','script'])assert.equal(build[key],undefined);
    assert.throws(()=>policyForHtml(tag,build.mode),/outside release build/);
  }
  assert(policyForHtml(tag,'production').includes(production.collector));
  assert.equal(measurementBuild({...stage,CF_PAGES:'1',CF_PAGES_BRANCH:'capture'}).mode,'capture');
});

test('reserved conversion names never cross the passive action path',()=>{
  const build=measurementBuild(release);
  const {adapter,scripts,window,policy}=host(build,canonical);
  assert(adapter.configure(policy));
  scripts[0].onload();
  for(const name of ['hfla_quote_submit','generate_lead','hire_face_painter_form_submit','ads_conversion_Contact_Us_1','conversion']){
    assert.equal(adapter.send(Object.freeze({name})),false);
  }
  const lead='lead_'+'a'.repeat(28);
  assert.equal(adapter.send(Object.freeze({name:'page_view',lead_id:lead,event_id:lead,transaction_id:lead})),false);
  assert(adapter.send(Object.freeze({name:'page_view'})));
  assert.deepEqual(Array.from(window[build.queue].filter(c=>c[0]==='event'),c=>c[1]),['page_view']);
});

test('all four consent bits independently constrain V2 configuration, personalization and matching',()=>{
  const build=measurementBuild(release);
  for(let mask=0;mask<16;mask++){
    const {adapter,scripts,window,policy}=host(build,canonical,false,'2');
    for(const [index,key] of keys.entries())policy.consent[key]=(mask & (1<<index))?'granted':'denied';
    const analytics=(mask & 1)===1, ads=(mask & 7)===7, personalize=mask===15;
    if(!personalize)assert.equal(adapter.configure({...policy,personalization:true}),false);
    if(!ads)assert.equal(adapter.configure({...policy,enhancedConversions:true}),false);
    assert.equal(adapter.configure({...policy,personalization:personalize,enhancedConversions:ads}),analytics);
    assert.equal(scripts.length,Number(analytics));
    if(!analytics)continue;
    scripts[0].onload();
    const queue=window[build.queue], configs=Array.from(queue).filter(row=>row[0]==='config');
    assert.deepEqual(configs.map(row=>row[1]),ads?[build.measurement,adsId]:[build.measurement]);
    for(const [,destination,fields] of configs){
      assert.equal(fields.send_page_view,false);
      assert.equal(fields.allow_google_signals,false);
      assert.equal(fields.allow_ad_personalization_signals,personalize);
      assert.equal(fields.allow_enhanced_conversions,destination===adsId);
    }
    const lead='lead_'+'b'.repeat(28);
    const submit=Object.freeze({name:'hfla_quote_submit',lead_id:lead,event_id:lead,transaction_id:lead});
    const digest='c'.repeat(64);
    assert.equal(adapter.send(submit,{sha256_email_address:digest,sha256_phone_number:'invalid',extra:'omit'}),ads);
    const events=Array.from(queue).filter(row=>row[0]==='event');
    assert.deepEqual(events.map(row=>row[1]),ads?['hfla_quote_submit','conversion']:[]);
    if(ads){
      assert.equal(events[0][2].user_data,undefined);
      assert.deepEqual(JSON.parse(JSON.stringify(events[1][2])),{send_to:shadowDestination,transaction_id:lead,
        user_data:{sha256_email_address:digest}});
      assert.equal(adapter.send(submit),false);
    }
  }
});

test('V1 and capture reject V2-only policy flags even with all permissions',()=>{
  for(const [build,origin,profile] of [[measurementBuild(release),canonical,'1'],[measurementBuild(stage),rehearsal,'2']]){
    const {adapter,policy}=host(build,origin,false,profile);
    assert.equal(adapter.configure({...policy,personalization:true}),false);
    assert.equal(adapter.configure({...policy,enhancedConversions:true}),false);
  }
});

test('only reviewed host plus explicit grant can append one bootstrap and withdrawal disables a delayed load',()=>{
  const build=measurementBuild(release);
  for (const origin of [rehearsal,canonical+'.example.test','http://happyfacesla.com']) {
    assert.equal(host(build,origin).adapter,undefined);
  }
  const blocked=host(build,canonical,true);
  assert(!blocked.adapter.configure(blocked.policy));
  assert.equal(blocked.scripts.length,0);
  const {adapter,scripts,window,captures,policy,storage,flags}=host(build,canonical);
  assert.equal(scripts.length,0);
  assert(!adapter.configure({...policy,consent:states('denied')}));
  assert.equal(scripts.length,0);
  assert(adapter.configure(policy));
  assert(adapter.configure(policy));
  assert.equal(scripts.length,1);
  assert.equal(scripts[0].src,build.script);
  assert.equal(scripts[0].referrerPolicy,'no-referrer');
  assert.equal(captures.length,0);
  const queue=window[build.queue];
  assert.deepEqual({...queue[0][2]},states('denied'));
  assert.equal(queue.length,3);
  assert(!adapter.canHandoff());
  scripts[0].onload();
  assert(adapter.canHandoff());
  assert.equal(queue[5][2].send_page_view,false);
  const lead='lead_'+'a'.repeat(28);
  const event=Object.freeze({name:'generate_lead',lead_id:lead,event_id:lead,transaction_id:lead});
  assert(adapter.send(event));
  assert(!adapter.send(event));
  assert.equal(queue.filter(a=>a[1]==='hfla_quote_submit').length,1);
  storage.value=null;
  flags.storage({key:null});
  assert.equal(window['ga-disable-'+build.measurement],true);
  assert(scripts[0].removed);
  scripts[0].onload();
  assert(!adapter.send(event));
  assert.equal(queue.length,1);
  assert.deepEqual({...queue[0][2]},states('denied'));
});

test('compiled policy hashes actual inline bytes and keeps the collector out of capture and off modes',()=>{
  const build=measurementBuild(release);
  const html=mode=>'<script data-cpf-mode="'+mode+'">void 0</script>';
  const capture=policyForHtml(html('capture'));
  assert.match(capture,/script-src 'self' 'sha256-/);
  assert.notEqual(capture,policyForHtml(html('capture').replace('void 0','void 1')));
  assert(!capture.includes('https://'));
  assert.throws(()=>policyForHtml(html('production')));
  assert.throws(()=>policyForHtml('<script src="https://outside.example.test/a.js"></script>'));
  const candidate=policyForHtml('<script data-cpf-mode="production" data-measurement="'+build.measurement+
    '" data-script="'+build.script+'" data-queue="'+build.queue+'">void 0</script>');
  assert(candidate.includes(build.collector));
  assert(candidate.includes(new URL(build.script).origin));
  assert(!policyForHtml(html('off')).includes(build.collector));
});
