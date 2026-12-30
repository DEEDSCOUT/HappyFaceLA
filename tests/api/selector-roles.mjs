import assert from 'node:assert/strict';
import test from 'node:test';
import {asJson, origin, site} from '../wave4-browser-fixture.mjs';

const pair={gclid:'TEST-Current',gbraid:'TEST-Companion'};
const labels={utm_source:'google',utm_medium:'cpc',utm_source_platform:'Google Ads'};
const latest=p=>asJson(p.m.snapshot().latest?.params??null);
const evidence='hfla_evidence_v4';

for (const [name,query,expected,retained] of [
  ['style','service=paint&filters.french_braid.style=classic&gclid=TEST-Current&gbraid=TEST-Companion',
    pair,{service:'paint','filters.french_braid.style':'classic'}],
  ['campaign','gclid=TEST-Current&utm[source][gclid]=reddit&utm_campaign=Spring_Reddit',
    {utm_campaign:'Spring_Reddit'},{}],
  ['legitbraid','service=paint&braid_color=yellow&gclid=TEST-Current',
    {gclid:'TEST-Current'},{service:'paint',braid_color:'yellow'}],
  ['malformed','gclid=TEST-Current&utm[source][gclid]=TEST-Other&utm_campaign=Spring_TEST-Current',null,{}],
  ['obscured','gclid=TEST-Current&filters.gbraid.style=TEST-Other',null,{}],
]) {
  test('Chrome review query / '+name,()=>{
    const s=site();
    const p=s.open('/contact/?'+query);
    p.accept();
    assert.deepEqual(Object.fromEntries(new URL(p.url,origin).searchParams),retained);
    assert.deepEqual(latest(p),expected);
    assert.deepEqual(latest(s.open('/plan-my-party/')),expected);
  });
}

for(const field of ['hair_braid','filters[euclid]','filters.french_braid.style','braid_color',
  'filters[hair][braid]','euclid','filters[braid][length]','filters[0].fishtail_braid']){
  test('functional field survives without affecting attribution / '+field,()=>{
    const s=site();
    const p=s.open('/?'+new URLSearchParams({...pair,[field]:'blue',...labels}));
    p.accept();
    assert.deepEqual(Object.fromEntries(new URL(p.url,origin).searchParams),{[field]:'blue'});
    assert.deepEqual(latest(p),{...pair,...labels});
    s.advance(50);
    assert.deepEqual(latest(s.open('/?'+new URLSearchParams({[field]:'red'}))),{...pair,...labels});
  });
}

for(const field of [
  'gclid','gbraid','wbraid','dclid','fbclid','ttclid','twclid','rdtclid','msclkid','sccid','epik',
  'lifatid','fbc','rdtcid','srsltid','yclid','googleclid','aclid','vendor_click_id','sampleclkid',
  'filters[0][g][braid]','filters[utm][rdt][c][id]','provider.new.click[id]','s[e]nd[tt][clid]',
  'first_gclid','latestWbraid','submitgbraid','filters.gs[li][fat][id]','filters[yc][lid]',
]){
  test('known structured or explicit click veto and echoed ID / '+field,()=>{
    const s=site();
    const key='filter['+field+'][value]';
    const p=s.open('/?'+new URLSearchParams({...pair,[key]:'TEST-Other',
      utm_campaign:'Winter_TEST-Other',utm_term:'prefix_test-current',utm_content:'hero'}));
    p.accept();
    assert.equal(p.url,'/');
    assert.deepEqual(latest(p),{utm_content:'hero'});
    const saved=JSON.parse(s.localStorage.getItem(evidence));
    for(const t of [saved.first,saved.latest])Object.assign(t.params,pair,{[key]:'TEST-Other'});
    s.localStorage.setItem(evidence,JSON.stringify(saved));
    assert.deepEqual(latest(s.open('/contact/')),{utm_content:'hero'});
  });
}

for(const [field,value,removed] of [
  ['utm_source[fbclid]','reddit',['utm_source']],
  ['filters.utm_source_platform[fbclid]','reddit',['utm_source_platform']],
  ['utm_source[utm_medium][gclid]','reddit',['utm_source','utm_medium']],
  ['filters[utm][medium][gclid]','cpc',['utm_medium']],
  ['utm[source][clickid]','reddit',['utm_source']],
  ['utm_source_platform[rdt][cid]','reddit',['utm_source_platform']],
]){
  test('channel values are not private identifiers / '+field,()=>{
    for(const reverse of [false,true]){
      const s=site();
      const safe={...labels,utm_campaign:'Spring_Reddit_CPC'};
      const entries=Object.entries({...pair,[field]:value,...safe,utm_id:'prefix_TEST-Companion'});
      if(reverse)entries.reverse();
      const p=s.open('/?'+new URLSearchParams(entries));
      p.accept();
      assert.equal(p.url,'/');
      const expected={...safe};
      for(const k of removed)delete expected[k];
      assert.deepEqual(latest(p),expected);
      const saved=JSON.parse(s.localStorage.getItem(evidence));
      for(const t of [saved.first,saved.latest])Object.assign(t.params,Object.fromEntries(entries));
      s.localStorage.setItem(evidence,JSON.stringify(saved));
      assert.deepEqual(latest(s.open('/contact/')),expected);
    }
  });
}

test('click-first paths still redact actual IDs even when a channel is nested',()=>{
  for(const field of ['fbclid[utm_source]','filters[rdt][cid][utm][source]','vendor.clickid.utm_source']){
    const p=site().open('/?'+new URLSearchParams({...pair,[field]:'TEST-Other',...labels,
      utm_campaign:'Winter_TEST-Other',utm_id:'prefix_TEST-Companion'}));
    p.accept();
    assert.deepEqual(latest(p),{utm_medium:'cpc',utm_source_platform:'Google Ads'});
  }
});
