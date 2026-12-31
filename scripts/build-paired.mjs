// Browser imports can cross a Pages switch in either direction. Keep the same
// static closure on both builds. Never publish the other build's HTML or config.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { pins, stage } from './retained-bridge.mjs';
import { emitAsset, loadRetained, releaseEnvironment } from './release-assets.mjs';
import { loadRecoveryAssets } from './recovery-assets.mjs';
import { projectPeer } from './guarded-interface.mjs';
import { lstatSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { checkDelivery } from './check-delivery.mjs';

const inspect = process.argv.length === 3 && process.argv[2] === '--inspect';
assert(process.argv.length === 2 || (inspect && !process.env.CF_PAGES),'Unexpected build parameters');
const environment = releaseEnvironment(process.env);
const previous = '6c5aac53556ba6b35e97ed3e165a29571f1f7e87';
const sorted = paths => [...new Set(paths)].sort();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const integrity = bytes => 'sha256-'+createHash('sha256').update(bytes).digest('base64');
const files = dir => readdirSync(dir,{recursive:true}).filter(path=>path.endsWith('.html')).sort();

const selected = stage(environment);
assert(selected !== 0,'Pre-carrier builds require their original isolated checkout');
const ui = environment.HFLA_QUOTE_UI;
if (ui !== undefined && ui !== 'previous') throw Error('Unknown quote UI selection');
if (ui === 'previous' && (selected !== 2 || environment.HFLA_INTAKE_V2_ENABLED !== 'true' ||
    !environment.PUBLIC_TURNSTILE_SITE_KEY?.trim() || environment.HFLA_LOCAL_DEMO ||
    environment.HFLA_VISUAL_PREVIEW || environment.HFLA_CPF_PREVIEW_ORIGIN ||
    environment.HFLA_CPF_PRODUCTION_GOOGLE !== 'approved')) {
  throw Error('Previous quote UI requires the same verified V2 release configuration');
}
const active = selected === 2 ? 'v2' : 'v1';
const visual = selected === 2 && environment.CF_PAGES === '1' &&
  environment.CF_PAGES_BRANCH === 'event-platform/phase2c-retained-assets';

function build(mode, env, dir, cwd = process.cwd()) {
  // A separate process avoids retaining Vite aliases and SSR modules across modes.
  execFileSync(process.execPath, [resolve('node_modules/astro/bin/astro.mjs'), 'build', '--outDir', dir], {stdio:'inherit', env, cwd});
  const html = readFileSync(join(dir,'plan-my-party/index.html'), 'utf8');
  if (html.includes('data-intake-v2') !== (mode === 'v2')) throw Error('Unexpected planner mode');
  const files = new Map();
  const root = join(dir,'_astro');
  for (const name of readdirSync(root, {recursive:true}).sort()) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) continue;
    const key = '/_astro/' + name.replaceAll('\\','/');
    if (!stat.isFile() || !/^\/_astro\/[\w./-]+\.(js|mjs|css|png|webp|avif|jpe?g|svg|woff2?)$/.test(key))
      throw Error('Unexpected file in client assets');
    files.set(key, readFileSync(path));
  }
  if (![...files.keys()].some(k => k.endsWith('.js'))) throw Error('Empty client build');
  return files;
}

// This comparison variant is available offline only. It tests the previous
// template under the current compiler and is never an emergency release.
function buildPrevious(scratch, dir) {
  assert(!environment.CF_PAGES);
  const project=join(scratch,'comparison'), archive=join(scratch,'prior.tar');
  mkdirSync(project);
  execFileSync('git',['-c','core.autocrlf=false','archive','--format=tar','--output='+archive,previous]);
  execFileSync('tar',['-xf',archive,'-C',project]);
  rmSync(archive);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    ['PATH','SYSTEMROOT','TMPDIR','TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA',
      'CI','COMSPEC','PATHEXT'].includes(key.toUpperCase())));
  return build('v2',{...env,ASTRO_TELEMETRY_DISABLED:'1',HFLA_INTAKE_V2_ENABLED:'true',
    PUBLIC_TURNSTILE_SITE_KEY:inspect?'test-qualification':environment.PUBLIC_TURNSTILE_SITE_KEY,
    HFLA_CPF_PRODUCTION_GOOGLE:'approved'},dir,project);
}

function addGraph(target, assets) {
  for (const [path,bytes] of assets) {
    if (target.has(path)) assert(target.get(path).equals(bytes),'Hashed asset collision: '+path);
    target.set(path,bytes);
  }
  return [...assets.keys()].sort();
}

function compareReview(graphs,paired,file) {
  const reviewed=JSON.parse(readFileSync(file,'utf8'));
  for(const [mode,paths] of Object.entries(graphs)) {
    assert.deepEqual(paths,reviewed[mode],mode+' public asset graph changed');
  }
  assert.deepEqual(sorted([...reviewed.v1,...reviewed.v2,...reviewed.previous]),Object.keys(reviewed.assets).sort());
  for(const [path,bytes] of paired) {
    assert.equal(integrity(bytes),reviewed.assets[path],'Unreviewed bytes '+path);
  }
}

function proposal(graphs,paired) {
  const assets=Object.fromEntries(sorted(paired.keys()).map(path=>[path,integrity(paired.get(path))]));
  return JSON.stringify({...graphs,assets},null,2)+'\n';
}

mkdirSync('.astro',{recursive:true});
assert(lstatSync('.astro').isDirectory());
const scratch=mkdtempSync(join(process.cwd(),'.astro','hfla-paired-'));
try {
  const graphs={}, paired=new Map(), peerGraphs={}, peer=new Map();
  const project=projectPeer(scratch);
  for(const mode of ['v1','v2']) {
    const dest=!inspect && active===mode ? 'dist' : join(scratch,mode);
    const env={...environment,HFLA_INTAKE_V2_ENABLED:String(mode==='v2')};
    if(visual && mode==='v2') env.HFLA_VISUAL_PREVIEW='1';
    const alternate=join(scratch,'peer-'+mode);
    graphs[mode]=addGraph(paired,build(mode,env,dest));
    if (dest!== 'dist') rmSync(dest,{recursive:true,force:true});
    peerGraphs[mode]=addGraph(peer,build(mode,env,alternate,project));
    rmSync(alternate,{recursive:true,force:true});
  }
  rmSync(project,{recursive:true,force:true});
  if(inspect || ui==='previous') {
    const earlier=join(scratch,'previous');
    const comparison=buildPrevious(scratch,earlier);
    graphs.previous=addGraph(paired,comparison);
    peerGraphs.previous=addGraph(peer,comparison);
    if(!inspect) {
      const docs=files(earlier);
      assert.equal(docs.length,32);
      assert.deepEqual(docs,files('dist'));
      const planner=readFileSync(join(earlier,'plan-my-party/index.html'),'utf8');
      assert(planner.includes('data-intake-v2') && !planner.includes('data-auto-coverage'));
      assert.equal(planner.split('data-sitekey="'+environment.PUBLIC_TURNSTILE_SITE_KEY+'"').length,3);
      for (const doc of docs) copyFileSync(join(earlier,doc),join('dist',doc));
    }
  }
  assert.notDeepEqual(graphs.v2,peerGraphs.v2,'Missing alternate presentation');
  const combined=new Map(paired);
  addGraph(combined,peer);
  if (inspect) {
    // The review command never modifies approved inputs or publishes a build.
    writeFileSync('.astro/proposed-assets.json',proposal(graphs,paired));
    writeFileSync('.astro/proposed-peer-assets.json',proposal(peerGraphs,peer));
    console.log('Compare both proposed inventories in .astro against the reverse checkout before acceptance.');
  } else {
    checkDelivery('dist',files('dist'),environment);
    compareReview(graphs,paired,'scripts/current-assets.json');
    compareReview(peerGraphs,peer,'scripts/peer-assets.json');
    const union=await loadRetained();
    addGraph(union,combined);
    addGraph(union,loadRecoveryAssets(union));
    for(const [path,bytes] of union) emitAsset('dist',path,bytes);
    const assets=Object.fromEntries([...union].map(([path,bytes])=>[path,digest(bytes)]));
    assert.deepEqual(readdirSync('dist/_astro').map(p=>'/_astro/'+p).sort(),Object.keys(assets).sort());
    copyFileSync('public/_headers','dist/_headers');
    execFileSync(process.execPath,['scripts/build-manifest.mjs'],{stdio:'inherit'});
    const {gitCommit:revision}=JSON.parse(readFileSync('dist/build-manifest.json','utf8'));
    const retained={stage:selected,sourceRevision:ui==='previous'?previous:revision,assets,
      graphs:{v1:sorted([...pins.prior,...graphs.v1]),v2:graphs.previous??graphs.v2},legacy:pins.prior};
    const catalog = JSON.stringify({version:1,revision,mode:active,...retained})+'\n';
    // Pages bundles this private input in the exact-path Function. Never upload
    // a static copy that could populate the preservation cache on a fallback.
    // Pages' hosted bundler predates JSON import attributes. Export the exact
    // bytes as a JS string literal instead of relying on its JSON loader.
    writeFileSync('.astro/release-manifest.mjs','export default '+JSON.stringify(catalog)+';\n');
    if (Object.hasOwn(process.env, 'CF_PAGES')) {
      if (process.env.CF_PAGES !== '1' || readdirSync('dist').includes('release-manifest.json'))
        throw Error('Unexpected Pages packaging for release manifest');
    } else {
      // The offline verification tools pin each build from its local directory.
      writeFileSync('dist/release-manifest.json',catalog,{flag:'wx'});
    }
    console.log('Verified retained _astro inventory',selected,active,Object.keys(retained.assets).length);
  }
} finally {
  rmSync(scratch, {recursive:true, force:true});
}
