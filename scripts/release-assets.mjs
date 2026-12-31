// Only public, content-addressed bytes from the pre-upgrade Pages deployment.
// These static files remain available for tabs opened before the build switch.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { strict as assert } from 'node:assert';
import { pins } from './retained-bridge.mjs';

const origin = 'https://5babb6e9.happyfacesla.pages.dev';
const limit = 1536 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const pathAllowed = path => /^\/_astro\/[\w.-]+\.(?:js|css|png|webp)$/.test(path);

export function releaseEnvironment(env) {
  if (env.CF_PAGES !== '1') return env;
  if (env.CF_PAGES_BRANCH === 'event-platform/release-candidate-1230') {
    const forbidden = ['HFLA_LOCAL_DEMO','HFLA_VISUAL_PREVIEW',
      'HFLA_PRE_CARRIER','HFLA_QUOTE_UI','HFLA_CPF_PRODUCTION_GOOGLE','HFLA_CPF_PREVIEW_ORIGIN'];
    const explicitV2 = Object.hasOwn(env, 'HFLA_INTAKE_V2_ENABLED');
    assert((!explicitV2 || env.HFLA_INTAKE_V2_ENABLED === 'true') &&
      env.PUBLIC_TURNSTILE_SITE_KEY?.trim() && !forbidden.some(name=>Object.hasOwn(env,name)),
      'Unexpected configuration for isolated review build');
    return {...env,HFLA_INTAKE_V2_ENABLED:'true'};
  }
  assert(env.HFLA_QUOTE_UI !== 'previous' && env.HFLA_PRE_CARRIER !== '1',
    'Historical variants cannot be selected for deployment');
  return env;
}

function assertDir(path) {
  mkdirSync(path,{recursive:true});
  assert(lstatSync(path).isDirectory(), 'Unsafe build directory');
}

function verified(path, bytes) {
  assert.equal(digest(bytes),pins.union[path],'Retained digest mismatch for '+path);
  return bytes;
}

export async function retainedFile(cache,path,request=fetch) {
  assert(pathAllowed(path) && Object.hasOwn(pins.union,path),'Blocked unknown retained asset');
  assertDir(cache);
  const file = join(cache,basename(path));
  if (!existsSync(file)) {
    if(request===fetch && process.env.npm_config_offline==='true') {
      throw Error('Missing retained asset. Prepare the verified cache before offline release verification.');
    }
    const res = await request(origin+path,{
      redirect:'error', credentials:'omit', signal:AbortSignal.timeout(20000),
    });
    assert(res.status===200 && res.body && !res.redirected, 'Invalid retained response');
    const chunks=[];
    let size=0;
    for await(const chunk of res.body) {
      size+=chunk.length;
      assert(size<=limit,'Retained asset size exceeds limit');
      chunks.push(chunk);
    }
    const bytes=verified(path,Buffer.concat(chunks));
    try { writeFileSync(file,bytes,{flag:'wx'}); }
    catch (e) { if(e.code!=='EEXIST') throw e; }
  }
  const stat=lstatSync(file);
  assert(stat.isFile() && stat.size<=limit, 'Invalid retained asset or size');
  return verified(path,readFileSync(file));
}

export function emitAsset(root,path,bytes) {
  assert(pathAllowed(path),'Unexpected public asset');
  const target=join(root,path);
  if(!existsSync(target)) writeFileSync(target,bytes,{flag:'wx'});
  assert(lstatSync(target).isFile() && readFileSync(target).equals(bytes),'Asset collision for '+path);
}

export async function loadRetained() {
  assertDir('.astro');
  const keys=Object.keys(pins.union).sort();
  assert.equal(keys.length,25);
  const cache=join('.astro','release-assets');
  const map=new Map();
  for(let i=0;i<keys.length;i+=4) {
    const paths=keys.slice(i,i+4);
    const data=await Promise.all(paths.map(key=>retainedFile(cache,key)));
    paths.forEach((key,n)=>map.set(key,data[n]));
  }
  return map;
}
