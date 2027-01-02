import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { policyForHtml } from '../../scripts/compile-csp.mjs';
import { approvedDestination } from '../../src/measurement/destination.mjs';
import { onRequestGet, onRequestPost } from '../../functions/api/_middleware.ts';

const baseline='e677864b0fbe10904778dcce5ed0bfd74f5b031a';
test('unchanged static headers and reviewed production compiler',()=>{
  const path='public/_headers';
  assert(readFileSync(path).equals(execFileSync('git',['show',baseline+':'+path])));
  assert.equal(createHash('sha256').update(readFileSync('scripts/compile-csp.mjs')).digest('base64'),
    '0N9aJ+Jc308nNRX+YvV4qmkiXtdYgR9KD0D+oiXk9ck=');
});

test('only reviewed production measurement documents add Ads sources alongside exact widget permissions',()=>{
  const target=approvedDestination();
  const widget='https://challenges.cloudflare.com';
  const tag='https://www.googletagmanager.com';
  const scripts=[tag,'https://www.googleadservices.com','https://www.google.com'];
  const images=[...scripts,'https://googleads.g.doubleclick.net','https://pagead2.googlesyndication.com'];
  const collectors=[target.collector+'/g/collect','https://analytics.google.com/g/collect',
    'https://stats.g.doubleclick.net/g/collect',...images,'https://ad.doubleclick.net'];
  for(const mode of ['production','off','capture','absent'])for(const keyed of [false,true]){
    const prod=mode==='production';
    const attrs=prod?' data-script="'+target.script+'" data-queue="'+target.queue+'" data-measurement="'+target.measurement+'"':'';
    const html=(mode==='absent'?'':'<script data-cpf-mode="'+mode+'"'+attrs+'>void 0</script>')+
      (keyed?'<form data-intake-v2><div data-challenge data-sitekey="test"></div></form>':'');
    const directives=Object.fromEntries(policyForHtml(html).split('; ').map(row=>{
      const [key,...tokens]=row.split(' ');
      return [key,tokens.sort()];
    }));
    const frames=[...keyed?[widget]:[],...prod?[tag]:[]];
    const digest="'sha256-"+createHash('sha256').update('void 0').digest('base64')+"'";
    assert.deepEqual(directives['script-src'],["'self'",...mode==='absent'?[]:[digest],...keyed?[widget]:[],...prod?scripts:[]].sort());
    assert.deepEqual(directives['frame-src'],frames.length?frames.sort():["'none'"]);
    assert.deepEqual(directives['connect-src'],["'self'",...prod?collectors:[]].sort());
    assert.deepEqual(directives['img-src'],["'self'",'data:',...prod?images:[]].sort());
    assert.deepEqual(directives['script-src-attr'],["'none'"]);
    assert.deepEqual(directives['frame-ancestors'],["'none'"]);
  }
});

test('policy GET uses only the edge region and GPC, keeps POST capture independent and never caches',async()=>{
  const path='https://local.example.test/api/measurement-policy';
  const next=()=>Promise.resolve(new Response(null,{status:204}));
  for(const [cf,california] of [
    [{country:'US',regionCode:'CA'},true],[{country:'US',regionCode:'NY'},false],
    [{country:'CA',regionCode:'CA'},false],[{country:'US'},null],[{country:'XX'},null],[undefined,null],
  ])for(const gpc of [true,false]){
    const headers={'CF-IPCountry':'US','X-Region-Code':'CA',...gpc?{'Sec-GPC':'1'}:{}};
    const response=await onRequestGet({request:Object.assign(new Request(path,{headers}),{cf}),next});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    assert.equal(response.headers.get('cdn-cache-control'),'no-store');
    assert.deepEqual(await response.json(),{california,gpc});
  }
  assert.equal((await onRequestGet({request:new Request(path+'-other'),next})).status,204);
  const data={};
  assert.equal((await onRequestPost({data,next})).status,204);
  assert.deepEqual(data,{hflaCaptureCutover:'2'});
});
