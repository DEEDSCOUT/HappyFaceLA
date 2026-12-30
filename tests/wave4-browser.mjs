import {test} from 'node:test';
import assert from 'node:assert/strict';
import {day,personal,keys,flags,asJson,granted,site} from './wave4-browser-fixture.mjs';
const planner='/plan-my-party/';
const name='hfla_quote_submit';
const id='lead_'+'a'.repeat(28);
const valid={lead_id:id,leadId:id,website_lead_id:id,ok:true,received:true,persisted:true,duplicate:false,conversion_eligible:true,
  conversion_permit:crypto.randomUUID()};
test('the host stays silent on denied, malformed, mismatched, uncertain or missing first-party acknowledgement',async()=>{
  for(const receiver of [
    async()=>Response.json({ok:true,accepted:false}),
    async()=>Response.json({...granted(id),ok:false}),
    async()=>Response.json({...granted(id),accepted:'true'}),
    async()=>Response.json({...granted(id),conversion_stage:'booking'}),
    async()=>Response.json(granted('lead_'+'f'.repeat(32))),
    async()=>Response.json(granted(id),{status:503}),
    async()=>new Response('{'),
    async()=>{throw Error('interrupted')},
  ]){
    let attempts=0;
    const s=site(undefined,async()=>{attempts++;return receiver()}),p=s.open(planner);
    p.accept();
    assert.equal(await p.m.finish('PLAN_MY_PARTY',valid,name),false);
    assert.equal(await p.m.finish('PLAN_MY_PARTY',valid,name),false);
    assert.equal(attempts,1);
    assert(!s.calls().some(x=>x.lead_id));
  }
});

test('planner errors restrict reason and step and never expose arbitrary diagnostic text',()=>{
  const p=site().open(planner);
  p.accept();
  for(const error_reason of ['edge_challenge','turnstile','rate_limit','validation','past_date','server',
    'network','timeout','eligibility','consent','invalid_receipt',personal]){
    assert(p.m.planner('hfla_planner_error',{...diagnostic,step:99,error_reason}));
    const signal=asJson(p.queue.at(-1)).signal;
    assert.equal(signal.step,diagnostic.planner_step);
    assert.equal(signal.error_reason,error_reason===personal?'validation':error_reason);
    assert(!JSON.stringify(signal).includes(personal));
  }
});
test('a reduction, expiry or cross-tab withdrawal while the receiver is deciding cancels the host signal',async()=>{
  for(const mode of ['withdrawal','expiry','cross-tab']){
    const deferred=Promise.withResolvers();
    let signal;
    const s=site(undefined,(_path,init)=>{signal=init.signal;return deferred.promise});
    const p=s.open(planner);p.accept();
    const attempt=p.m.finish('PLAN_MY_PARTY',valid,name);
    assert(signal&&!signal.aborted);
    assert(!s.calls().some(x=>x.lead_id));
    if(mode==='withdrawal')p.reject();
    if(mode==='expiry')s.advance(180*day);
    if(mode==='cross-tab')s.localStorage.removeItem('hfla_measurement_preference_v4');
    deferred.resolve(Response.json(granted(id)));
    assert.equal(await attempt,false);
    assert(signal.aborted);
    assert(!s.calls().some(x=>x.lead_id));
  }
});
test('all four defaults precede initialization, no optional storage or remote tag before choice',async()=>{
  const s=site(),a=s.open('/face-painting-los-angeles/?gclid=TEST-Z');
  assert.deepEqual(asJson(a.m.snapshot().consent),flags());
  assert.equal(s.configured(),0);
  assert.deepEqual(s.history(),[]);
  assert.equal(s.localStorage.rows.size,0);assert.equal(s.sessionStorage.rows.size,0);
  assert.equal(s.scripts.length,0);assert.equal(a.m.snapshot().first,null);
  assert(!a.m.event('phone_click'));assert(!await a.m.finish('A',valid,name));
  a.accept();
  assert.equal(s.scripts.length,0);
  assert.deepEqual(s.history().map(x=>x.type),['configure','send']);
  const policy=s.history()[0].policy;
  assert.deepEqual(asJson(policy),{defaults:flags(),consent:flags('granted'),
    expiresAt:JSON.parse(s.localStorage.getItem('hfla_measurement_preference_v4')).at+180*day,
    redactAdsData:true,urlPassthrough:false,automaticPageViews:false,signals:false,
    personalization:false,enhancedConversions:false});
  assert.deepEqual(asJson(s.calls()),[{name:'page_view'}]);
});
for(const [key,value] of Object.entries({gclid:'TEST-C_L-1',gbraid:'TEST-GB-2',wbraid:'TEST-WB-3',gad_source:'1',gad_campaignid:'TEST-CAMP',gad_new_signal:'TEST-NEW',utm_id:'sourceA',utm_campaign:'Birthday Party',utm_source:'google',utm_term:'face painting',utm_medium:'cpc',utm_content:'creative'})){
  test(key+' survives service → clean planner → submission → untagged return',()=>{
    const s=site(),a=s.open('/face-painting-los-angeles/?'+key+'='+encodeURIComponent(value));
    a.accept();
    assert(!a.url.includes(value));
    const p=s.open(planner),payload={wave4:p.m.snapshot()};
    assert.equal(payload.wave4.first.params[key],value);
    assert.equal(payload.wave4.latest.params[key],value);
    s.advance(2*day);
    assert.deepEqual(asJson(s.open('/contact/').m.snapshot()),asJson(payload.wave4));
  });
}
test('a malformed or competing marker never leaves a surviving click or reuses a prior visit',()=>{
  for(const query of [
    'gclid=TEST-CURRENT&gclid=TEST-CURRENT','gclid=TEST-CURRENT&GCLID=TEST-ALIAS',
    'gclid=TEST-CURRENT&gbraid=',
    'gclid=TEST-CURRENT&msclkid=TEST-OTHER',
    'gclid=TEST-CURRENT&FbClId=TEST-OTHER','gclid=TEST-CURRENT&wbraid=TEST-bad%20value',
    'gbraid=TEST-CURRENT&gclid=TEST-'+'z'.repeat(252),
    'wbraid=',
    'GCLID=TEST-ALIAS','fbclid=TEST-OTHER'
  ]){
    for(const label of [false,true]){
      const s=site(),a=s.open('/?gclid=TEST-FIRST');
      a.accept();
      s.advance(10);
      const p=s.open('/?'+query+'&gad_source=1'+(label?'&utm_campaign=Spring':''));
      const expected=label?{utm_campaign:'Spring'}:null;
      for(const visit of [p,s.open('/contact/')]){
        const pair=visit.m.snapshot();
        assert.deepEqual(asJson(pair.latest?.params??null),expected);
        assert.equal(pair.first?.params.gclid,label?'TEST-FIRST':undefined);
      }
    }
  }
});

test('conflicting channels and non-Google markers cannot silently lose their veto',()=>{
  for(const channel of [
    'UTM_SOURCE=yelp','utm_source=yelp.com%2Fref','utm_medium=bad%2Fref',
    'utm_source=google&UTM_SOURCE=yelp','utm_source=yelp&utm_source=google',
    'utm_medium=cpc&UTM_MEDIUM=email','utm_medium=cpc&utm_medium=cpc',
    'utm_source=','utm_medium=','utm_source=google%00','utm_source%5B%5D=yelp',
    'ttclid=TEST-OTHER','TTCLID=TEST-OTHER','rdtclid=TEST-OTHER','li_fat_id=TEST-OTHER',
    'twclid=TEST-OTHER','dclid=TEST-OTHER','epik=TEST-OTHER','sccid=TEST-OTHER',
    'other_click_id=TEST-OTHER','fbc=TEST-OTHER','utm_medium=%7Bmedium%7D',
  ]){
    for(const markers of ['', 'gclid=TEST-CURRENT&gbraid=TEST-PAIRED&']){
      const s=site(),a=s.open('/?gclid=TEST-PAST');
      a.accept();s.advance(10);
      const p=s.open('/?'+markers+channel);
      assert.equal(p.url,'/');
      for(const visit of [p,s.open('/contact/')]){
        assert.equal(visit.m.snapshot().latest,null,channel);
        assert.equal(visit.m.snapshot().first,null,channel);
      }
    }
  }
});

test('independent campaign tags survive without competing Google IDs or echoed identifiers',()=>{
  for(const [source,medium] of [
    ['yelp','referral'],['google','organic'],['other','cpc'],['testsearch','testclick'],
    ['newsletter','mailing'],['google','social']
  ]){
    const s=site(),p=s.open('/?gclid=TEST-MARKER&utm_source='+source+'&utm_medium='+medium+
      '&utm_campaign=Spring&utm_id=prefix_TEST-MARKER');
    p.accept();
    const expected={utm_source:source,utm_medium:medium,utm_campaign:'Spring'};
    for(const visit of [p,s.open('/contact/')]){
      assert.deepEqual(asJson(visit.m.snapshot().latest.params),expected);
    }
  }
  const generic=site().open('/?utm_source=yelp&utm_medium=organic&utm_campaign=Spring');
  generic.accept();
  assert.deepEqual(asJson(generic.m.snapshot().latest.params),
    {utm_source:'yelp',utm_medium:'organic',utm_campaign:'Spring'});
});

test('supported paid Google channels preserve same-visit pairs, including ads-only consent',()=>{
  for(const medium of ['cpc','Paid','paid_search','PPC','SEM']){
    const s=site(),p=s.open('/?gclid=TEST-CLICK&gbraid=TEST-BRAID&utm_source=Google&utm_medium='+medium);
    p.accept();
    assert.deepEqual(asJson(p.m.snapshot().latest.params),{
      gclid:'TEST-CLICK',gbraid:'TEST-BRAID',utm_source:'Google',utm_medium:medium
    });
  }
  for(const source of ['google','yelp']){
    const p=site().open('/?gclid=TEST-CLICK&utm_source='+source+'&utm_medium=cpc');
    p.set(['ad_storage','ad_user_data']);
    assert.deepEqual(asJson(p.m.snapshot().latest?.params??null),source==='google'?{gclid:'TEST-CLICK'}:null);
  }
});

test('competing platform declarations and free-listing markers cannot authorize or revive Google clicks',()=>{
  for(const platform of [
    'utm_source_platform=yelp','utm_source_platform=testplatform','utm_source_platform=yelp.com%2Fref',
    'utm_source_platform=','utm_source_platform=google%00','utm_source_platform=%7Bplatform%7D',
    'UTM_SOURCE_PLATFORM=Google','utm-source-platform=yelp','Utm.Source.Platform=GoogleAds',
    'utm_source_platform=Google&UTM_SOURCE_PLATFORM=yelp','utm_source_platform=google&utm_source_platform=google',
    'utm_source_platform=google&source-platform=yelp','utm_platform=google','source_platform=GoogleAds',
    'srsltid=TEST-FREE','SRSLTID=TEST-FREE','srsl_tid=TEST-FREE'
  ]){
    const s=site(),first=s.open('/?gclid=TEST-PAST');
    first.accept();s.advance(10);
    const p=s.open('/?gclid=TEST-CURRENT&gbraid=TEST-PAIR&gad_source=1&utm_campaign=Spring&utm_content=hero&'+platform);
    assert.equal(p.url,'/');
    for(const current of [p,s.open('/contact/')]){
      const params=current.m.snapshot().latest.params;
      assert.equal(params.gclid,undefined,platform);
      assert.equal(params.gbraid,undefined,platform);
      assert.equal(params.gad_source,undefined,platform);
      assert.equal(params.utm_campaign,'Spring');
      assert.equal(params.utm_content,'hero');
    }
    const adsOnly=site().open('/?gclid=TEST-CURRENT&'+platform);
    adsOnly.set(['ad_storage','ad_user_data']);
    assert.equal(adsOnly.m.snapshot().latest,null,platform);
  }
});

test('canonical paid platforms retain paired Google identifiers and separate campaign metadata',()=>{
  for(const value of ['Google','Google Ads','GOOGLE_ADS','google-ads','GoogleAds']){
    const s=site(),p=s.open('/?gclid=TEST-CLICK&gbraid=TEST-PAIR&gad_source=1&utm_campaign=Spring&utm_content=hero'+
      '&utm_source_platform='+encodeURIComponent(value));
    p.accept();
    for(const visit of [p,s.open('/contact/')]){
      assert.deepEqual(asJson(visit.m.snapshot().latest.params),{
        gclid:'TEST-CLICK',gbraid:'TEST-PAIR',gad_source:'1',utm_campaign:'Spring',utm_content:'hero',utm_source_platform:value
      });
    }
  }
});

test('stored malformed pairs are rechecked before an untagged return',()=>{
  const s=site(),a=s.open('/?gclid=TEST-FIRST');
  a.accept();
  const key='hfla_evidence_v4';
  const data=JSON.parse(s.localStorage.getItem(key));
  data.latest.params.gbraid='TEST-bad value';
  s.localStorage.setItem(key,JSON.stringify(data));
  const result=s.open('/contact/').m.snapshot();
  assert.equal(result.first,null);
  assert.equal(result.latest,null);
});

test('first/latest touch never combines campaigns, old identifiers expire separately at 30 days',()=>{
  const s=site(),a=s.open('/?gclid=TEST-FIRST&utm_campaign=Spring');a.accept();s.advance(10*day);
  const p=s.open('/?wbraid=TEST-LATEST');
  assert.equal(p.m.snapshot().first.params.gclid,'TEST-FIRST');
  assert.deepEqual(asJson(p.m.snapshot().latest.params),{wbraid:'TEST-LATEST'});
  s.advance(20*day);
  assert(!JSON.stringify(p.m.snapshot()).includes('TEST-FIRST'));
  s.advance(10*day);assert.equal(p.m.snapshot().latest,null);
});
test('analytics-only consent strips click IDs, ad-only strips UTM, personalization separately denied',async()=>{
  const s=site(),a=s.open('/?gclid=TEST-FIRST&utm_source=google');a.set(['analytics_storage']);
  assert.deepEqual(asJson(a.m.snapshot().latest.params),{utm_source:'google'});
  assert.equal(a.m.snapshot().consent.ad_personalization,'denied');
  const z=site(),b=z.open('/?gclid=TEST-FIRST&utm_source=google');b.set(['ad_storage','ad_user_data']);
  assert.deepEqual(asJson(b.m.snapshot().latest.params),{gclid:'TEST-FIRST'});
  assert.equal(z.scripts.length,0);assert(!await b.m.finish('a',valid,name));
});
test('withdrawal clears prior attribution and emitted references, propagates to open tabs and blocks replay',async()=>{
  const s=site(),a=s.open('/?gclid=TEST-A');a.accept();const b=s.open(planner);
  assert(await a.m.finish('A',valid,name));a.reject();b.listener.storage({key:'hfla_measurement_preference_v4'});
  for(const p of [a,b,s.open(planner)]){assert(!p.m.event('pricing_view'));assert.equal(p.m.snapshot().latest,null)}
  assert(!JSON.stringify([...s.localStorage.rows]).includes('TEST-A'));
  assert(!JSON.stringify([...s.localStorage.rows]).includes(id));
  assert.equal(s.calls().filter(x=>x.name===name).length,1);
});
test('preference expiry also suppresses a still-open page',()=>{
  const s=site(),p=s.open(planner);p.accept();s.advance(180*day);
  assert(!p.m.event('phone_click'));assert.equal(p.m.snapshot().consent.ad_storage,'denied');
});
test('empty / partial / wrong / suppressed responses cannot manufacture an accepted event',async()=>{
  const s=site(),p=s.open(planner);p.accept();
  for(const override of [{website_lead_id:undefined},{website_lead_id:personal},{ok:false},{persisted:false},{received:false},{duplicate:true},{duplicate:undefined},
    {conversion_eligible:false},{leadId:personal},{leadId:personal,lead_id:personal},
    {conversion_permit:undefined},{conversion_permit:'bad'}])
    assert(!await p.m.finish('a',{...valid,...override},name));
  assert(!p.m.event(name));assert(!p.m.event('conversion'));assert(!p.m.event(personal));
  assert(!s.calls().some(x=>x.name===name));
});
test('PII, arbitrary dispatch, guest, child and payment fields excluded even when supplied maliciously',async()=>{
  const s=site(),a=s.open('/plan-my-party/?email=synthetic%40example.test&gclid=TEST-SAFE&gad_email=bad&utm_campaign=synthetic%40example.test');
  a.accept();
  const bad={email:personal,child_name:'ChildFixture',kidsCountActual:31,card:'PaymentFixture',message:'PrivateRequest',send_to:'UnexpectedDestination'};
  a.m.event('phone_click',bad);assert(await a.m.finish('a',{...valid,...bad},name));
  assert.doesNotMatch(JSON.stringify(s.calls()),/synthetic|ChildFixture|kidsCount|PaymentFixture|PrivateRequest|UnexpectedDestination|TEST-SAFE|gad_email/);
  assert.equal(a.m.snapshot().first.params.gad_email,undefined);
  assert.equal(s.calls().filter(x=>x.name===name).length,1);
  const b=s.open('/booking-confirmed/?session_id=TEST-PRIVATE');
  assert(!b.m.event('phone_click'));assert.equal(s.scripts.length,0);
  assert.deepEqual(b.queue,[]);assert.equal(s.configured(),1);
});
const diagnostic={planner_steps:4,planner_step:2,viewport_group:'mobile'};
test('planner events require a choice and stop at withdrawal and on payment pages',()=>{
  const s=site(),a=s.open('/plan-my-party/');
  const signal=x=>x.m.planner('hfla_planner_step',diagnostic);
  assert.equal(signal(a),false);
  a.accept();
  assert.equal(signal(a),true);
  a.reject();
  assert.equal(signal(a),false);
  const b=site().open('/checkout/');
  b.accept();
  assert.equal(signal(b),false);
});
test('planner strips extra fields, never exports raw identifiers and restricts schema',()=>{
  const s=site(),a=s.open('/plan-my-party/?gclid=TEST-C_L-1');
  a.accept();
  for(const [k,v] of Object.entries({planner_steps:9,planner_step:5,viewport_group:personal})){
    assert.equal(a.m.planner('hfla_planner_error',{...diagnostic,[k]:v}),false);
  }
  assert.equal(a.m.planner('unknown',diagnostic),false);
  for(const event of ['hfla_planner_step','hfla_planner_error','hfla_planner_exit','hfla_planner_accepted']){
    assert.equal(a.m.planner(event,{...diagnostic,email:personal,lead_id:'private',click_evidence:personal}),true);
    const row=asJson(s.calls().at(-1));
    assert.equal(row.name,event);
    assert.equal(row.click_evidence,'google_marker');
    assert(!JSON.stringify(row).match(/example\.test|private|TEST-C_L-1/));
  }
});
test('analytics-only consent may see a step but no Google attribution',()=>{
  const a=site().open('/plan-my-party/?gclid=TEST-C_L-1');
  a.set(['analytics_storage']);
  assert.equal(a.m.planner('hfla_planner_step',diagnostic),true);
  assert.equal(asJson(a.queue.at(-1)).signal.click_evidence,'unknown');
});


const preference='hfla_measurement_preference_v4';
test('all sixteen purpose combinations enforce independent storage, diagnostic and receipt gates',async()=>{
  for(let mask=0;mask<16;mask++){
    const choices=keys.filter((_,i)=>mask&(1<<i));
    const analytics=choices.includes('analytics_storage');
    const ads=choices.includes('ad_storage')&&choices.includes('ad_user_data');
    const s=site(),p=s.open('/?gclid=TEST-DENIED&utm_source=google');
    p.set(choices);
    assert.equal(s.configured(),Number(analytics));
    assert.equal(p.m.event('phone_click'),analytics);
    assert.equal(p.m.planner('hfla_planner_step',diagnostic),analytics);
    assert.equal(await p.m.finish('PLAN_MY_PARTY',valid,name),analytics&&ads);
    assert.equal(Boolean(p.m.snapshot().latest?.params.gclid),ads);
    assert.equal(Boolean(p.m.snapshot().latest?.params.utm_source),analytics);
    if(!analytics)assert.deepEqual(s.history(),[]);
    assert.equal(s.scripts.length,0);
  }
});
test('no host, invalid version, mutable registration or accessor cannot enable delivery',async()=>{
  for(const host of [()=>undefined,h=>({...h,version:2}),h=>({...h,stop:null})]){
    const s=site(host),a=s.open('/');a.accept();
    assert(!a.m.event('phone_click'));assert(!await a.m.finish('A',valid,name));
    assert.deepEqual(s.history(),[]);
    assert(!s.localStorage.getItem('hfla_emitted_v4'));
  }
  const host=Object.freeze({version:1,configure:()=>true,send:()=>true,stop(){}});
  let reads=0;
  for(const slot of [{value:host,writable:true},{value:{...host}},{get(){reads++;return host;}}]){
    const s=site(()=>null),a=s.open('/');
    Object.defineProperty(a.window,'hflaMeasurementTransport',slot);
    a.accept();assert(!a.m.event('phone_click'));assert.equal(reads,0);
  }
});
test('saved opt-in can bind an inert host by DOM ready without replay or duplicated page views',()=>{
  const s=site(()=>null),a=s.open('/');a.accept();
  const signals=[];
  const p=s.open('/',w=>{
    assert(!w.hflaMeasure.event('phone_click'));
    Object.defineProperty(w,'hflaMeasurementTransport',{value:Object.freeze({
      version:1,configure:()=>true,send:x=>{signals.push(x);return true;},stop(){}
    })});
  });
  p.listener.pageshow({persisted:true});p.accept();
  assert.deepEqual(asJson(signals),[{name:'page_view'}]);
});
test('no measurement on sensitive pages, previews or untrusted origins and stop on route change',async()=>{
  for(const url of ['/api','/api/quote','/checkout','/receipt','/payment','/booking-confirmed/',
    '/%63heckout','https://preview.example.test/','http://happyfacesla.com/','http://localhost/']){
    const s=site(),a=s.open(url);a.accept();
    assert(!a.m.event('phone_click'));assert(!await a.m.finish('A',valid,name));assert.deepEqual(s.history(),[]);
  }
  const s=site(),p=s.open('https://www.happyfacesla.com/');p.accept();
  p.window.location.pathname='/checkout/';
  assert(!p.m.event('phone_click'));assert.equal(p.queue.at(-1).type,'stop');
});
test('timer expiry, delayed cross-tab notification and restored document stop before another signal',()=>{
  for(const mode of ['timeout','delayed','restore','clear']){
    const s=site(),a=s.open('/?gclid=TEST-REVOKE');a.accept();
    if(mode==='timeout'){s.advance(180*day);s.tick();}
    else {
      s.localStorage.removeItem(preference);
      if(mode==='restore')a.listener.pageshow({persisted:true});
      if(mode==='clear')a.listener.storage({key:null});
      if(mode==='delayed')assert(!a.m.event('phone_click'));
    }
    assert.equal(a.queue.at(-1).type,'stop');
    assert.deepEqual(asJson(a.m.snapshot().consent),flags());
    assert.equal(a.m.snapshot().latest,null);assert.equal(s.calls().length,1);
  }
});
test('reduction closes the document, clears optional cookies and never restores discarded entry data',()=>{
  const s=site(),p=s.open('/?gclid=TEST-REVOKE');p.accept();
  p.document.cookie='_ga=test';p.set(['analytics_storage']);
  assert.match(p.document.cookie,/Max-Age=0/);p.accept();
  assert(!p.m.event('phone_click'));assert.equal(p.m.snapshot().latest,null);
  assert.equal(s.history().filter(x=>x.type==='stop').length,1);
  assert.equal(s.configured(),1);assert.equal(s.calls().length,1);
});
test('malformed preference or inaccessible storage fails closed',()=>{
  const s=site();
  s.localStorage.setItem(preference,JSON.stringify({at:Date.now()-500,consent:{analytics_storage:'granted'}}));
  const p=s.open('/');
  assert.equal(s.configured(),0);
  s.localStorage.setItem=()=>{throw Error('unavailable')};
  p.accept();assert(!p.m.event('phone_click'));
  assert.deepEqual(asJson(p.m.snapshot().consent),flags());
});
test('false or throwing host shuts down without disrupting quotes, duplicate retries or replay',async()=>{
  for(const fail of ['configure','reject','send']){
    const s=site(h=>({...h,configure:p=>fail==='configure'?false:h.configure(p),
      send:x=>{if(x.name===name){if(fail==='send')throw Error('lost');return false;}return h.send(x);},
      stop(){h.stop();throw Error('unavailable');}}));
    const p=s.open('/');p.accept();
    assert(!await p.m.finish('A',valid,name));assert(!await p.m.finish('A',valid,name));
    assert(!p.m.event('phone_click'));assert.equal(s.sessionStorage.rows.size,0);
    assert.equal(s.history().filter(x=>x.type==='stop').length,1);
    assert(!await s.open('/').m.finish('A',valid,name));
  }
});
test('all policy and signal data is frozen and excludes URL, free text and adversarial objects',async()=>{
  const s=site(),p=s.open('/?first_name=Private&user_email=Private&service=art#Private');p.accept();
  assert.equal(p.url,'/?service=art#Private');
  const policy=p.queue[0].policy;
  for(const value of [policy,policy.defaults,policy.consent])assert(Object.isFrozen(value));
  const fake={toString:()=>id,private:personal};
  assert(!await p.m.finish('A',{...valid,lead_id:fake,leadId:fake},name));
  assert(p.m.event('phone_click',{private:personal}));
  assert.deepEqual(asJson(s.calls().at(-1)),{name:'phone_click'});
  assert(s.calls().every(Object.isFrozen));
  assert.doesNotMatch(JSON.stringify(s.history()),/Private|example\.test|service=art/);
});

test('Phase 2A direct and planner identities require three matching aliases and deduplicate',async()=>{
  for(const lead of [crypto.randomUUID(),id]){
    const s=site(),p=s.open(planner);p.accept();
    const receipt={...valid,lead_id:lead,leadId:lead,website_lead_id:lead};
    assert(await p.m.finish('PLAN_MY_PARTY',receipt,name));
    assert(!await p.m.finish('PLAN_MY_PARTY',receipt,name));
    assert(!await s.open(planner).m.finish('PLAN_MY_PARTY',receipt,name));
    assert.equal(s.calls().filter(row=>row.lead_id===lead).length,1);
  }
});
