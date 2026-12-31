import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pins } from '../../scripts/retained-bridge.mjs';
import { releaseEnvironment, retainedFile, emitAsset } from '../../scripts/release-assets.mjs';

const preview = Object.freeze({
  CF_PAGES: '1', CF_PAGES_BRANCH: 'event-platform/release-candidate-1230',
  PUBLIC_TURNSTILE_SITE_KEY: 'test-qualification',
});
test('only the named isolated Pages review branch selects the real five-step planner', () => {
  assert.equal(releaseEnvironment(preview).HFLA_INTAKE_V2_ENABLED, 'true');
  const enabled = { ...preview, HFLA_INTAKE_V2_ENABLED: 'true' };
  assert.deepEqual(releaseEnvironment(enabled), enabled);
  for (const flag of ['false', 'TRUE', '', ' true ', true, undefined]) {
    assert.throws(() => releaseEnvironment({ ...preview, HFLA_INTAKE_V2_ENABLED: flag }), /review build/);
  }
  assert.throws(() => releaseEnvironment({ ...enabled, HFLA_LOCAL_DEMO: '1' }), /review build/);
  assert.throws(() => releaseEnvironment({ ...enabled, PUBLIC_TURNSTILE_SITE_KEY: '' }), /review build/);
  assert.throws(() => releaseEnvironment({ ...enabled, CF_PAGES_BRANCH: 'main', HFLA_PRE_CARRIER: '1' }), /historical/i);
  for (const branch of ['main', 'review', preview.CF_PAGES_BRANCH + '-untrusted']) {
    const env = {...preview, CF_PAGES_BRANCH:branch};
    assert.deepEqual(releaseEnvironment(env), env);
  }
  assert.equal(releaseEnvironment({...preview,CF_PAGES:undefined}).HFLA_INTAKE_V2_ENABLED, undefined);
  for(const name of ['HFLA_LOCAL_DEMO','HFLA_VISUAL_PREVIEW','HFLA_INTAKE_V2_ENABLED',
    'HFLA_PRE_CARRIER','HFLA_QUOTE_UI','HFLA_CPF_PRODUCTION_GOOGLE','HFLA_CPF_PREVIEW_ORIGIN']) {
    assert.throws(()=>releaseEnvironment({...preview,[name]:'1'}), /review build/);
  }
  assert.throws(()=>releaseEnvironment({...preview,PUBLIC_TURNSTILE_SITE_KEY:''}),/review build/);
  for (const mode of [{HFLA_QUOTE_UI:'previous'},{HFLA_PRE_CARRIER:'1'}]) {
    assert.throws(()=>releaseEnvironment({...preview, CF_PAGES_BRANCH:'main',...mode}),/historical/i);
  }
});
function folder(t) {
  const d=mkdtempSync(join(tmpdir(),'hfla-inventory-'));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  return d;
}
test('reject foreign paths without a request or a local write',async t=>{
  const dir=folder(t);
  for (const key of ['../hidden','/_astro/../../hidden','/_astro/new.js','https://example.test/','/_astro/%2e%2e/hidden']){
    await assert.rejects(retainedFile(dir,key,()=>assert.fail('unexpected request')),/unknown retained/);
  }
});
test('block redirects, bad status, oversized assets and stale bytes before packaging',async t=>{
  const dir=folder(t);
  const key = Object.keys(pins.union)[0];
  for (const status of [301,403,404,502,200]){
    let calls=0;
    await assert.rejects(retainedFile(dir,key,async (uri,opts)=>{
      assert.equal(String(uri),'https://5babb6e9.happyfacesla.pages.dev'+key);
      assert.equal(opts.redirect,'error');
      assert.equal(opts.credentials,'omit');
      assert(!opts.headers && opts.signal instanceof AbortSignal);
      calls++;
      return new Response('unexpected', {status});
    }),/retained/i);
    assert.equal(calls,1);
  }
  await assert.rejects(retainedFile(dir,key,async()=>new Response(new Uint8Array(2**21))),/size/i);
});
test('a damaged warm cache must fail without implicitly repairing its own evidence',async t=>{
  const dir=folder(t);
  const key=Object.keys(pins.union)[0];
  const file=join(dir,key.slice('/_astro/'.length));
  writeFileSync(file,'corrupted');
  await assert.rejects(retainedFile(dir,key,()=>assert.fail('unexpected request')), /digest/i);
  assert.equal(readFileSync(file,'utf8'),'corrupted');
});
test('only byte-identical filename overlaps can be reused',t=>{
  const dir=folder(t);
  mkdirSync(join(dir,'_astro'));
  const key='/_astro/artifact.js', buffer=Buffer.from('first');
  emitAsset(dir,key,buffer);
  emitAsset(dir,key,Buffer.from(buffer));
  assert.throws(()=>emitAsset(dir,key,Buffer.from('second')),/collision/i);
  assert.deepEqual(readFileSync(join(dir,key)),buffer);
});
