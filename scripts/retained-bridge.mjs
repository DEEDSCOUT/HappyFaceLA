// Temporary ADR 72 retention. Materialize only a pinned, reviewed Git tree.
// No historical scripts are imported by the current site or the Pages Functions.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {strict as assert} from 'node:assert';

export const prior = '6872e8f4f0aca7067a4b6c05d30afb72dbb3a166';
const previous = '6c5aac53556ba6b35e97ed3e165a29571f1f7e87';
export const frozen = JSON.parse(readFileSync(new URL('./retained-assets.json',import.meta.url)));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Keep the audited 19-file inventory immutable. A refresh can only add new
// content-addressed files. Preserve the one-to-one mapping for continuity tests.
const refresh = JSON.parse(readFileSync(new URL('./intake-assets.json',import.meta.url)));
assert.equal(sha(JSON.stringify(frozen.union)),'dff72eb7f2c2911f7b5735804f7c889129feb7ceeddd0012fc5ae1316b655281');
assert.equal(sha(JSON.stringify(refresh)),'e39fdf35fa4fcee2cba3e393827e64b7ceea97ce6891235579e8f09b409b6bdc');
export const current = refresh.source;
const union = {...frozen.union};
for (const [old, replacement] of Object.entries(refresh.moves)) {
  const {path,sha256} = replacement;
  assert((frozen.v1.includes(old)||frozen.v2.includes(old)) && !frozen.prior.includes(old));
  assert(/^\/_astro\/[\w.-]+\.(js|css)$/.test(path) && !Object.hasOwn(union,path));
  assert.equal(path.replace(/\.[\w-]+\.(js|css)$/,'.$1'),old.replace(/\.[\w-]+\.(js|css)$/,'.$1'));
  assert(/^[a-f0-9]{64}$/.test(sha256));
  union[path] = sha256;
}
function active(mode) { return frozen[mode].map(old=>refresh.moves[old]?.path ?? old).sort(); }
export const pins = {...frozen, v1:active('v1'), v2:active('v2'),union};
const root = process.cwd();
const git = args => execFileSync('git', args, {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const files = dir => readdirSync(dir,{recursive:true,withFileTypes:true}).filter(f=>f.isFile());

export function stage(env) {
  const flag = env.HFLA_INTAKE_V2_ENABLED;
  assert([undefined,'true','false'].includes(flag), 'Invalid runtime flag');
  assert([undefined,'0','1'].includes(env.HFLA_PRE_CARRIER), 'Invalid carrier flag');
  const shadow = env.CF_PAGES === '1' && [
    'event-platform/phase2c-retained-assets', 'event-platform/p66-stage-0', 'event-platform/p66-stage-1',
    'event-platform/phase2c-time-select'
  ].includes(env.CF_PAGES_BRANCH);
  if (shadow) {
    assert(!env.HFLA_CPF_PRODUCTION_GOOGLE && !env.HFLA_CPF_PREVIEW_ORIGIN &&
      flag === undefined && !env.HFLA_PRE_CARRIER, 'Unexpected Preview configuration');
    return env.CF_PAGES_BRANCH.endsWith('-0') ? 0 : env.CF_PAGES_BRANCH.endsWith('-1') ? 1 : 2;
  }
  if (env.HFLA_PRE_CARRIER === '1') {
    assert(flag !== 'true' && !env.HFLA_LOCAL_DEMO && !env.HFLA_VISUAL_PREVIEW, 'Conflicting pre-carrier mode');
    return 0;
  }
  return flag === 'true' ? 2 : 1;
}

function withSource(revision, visit) {
  // Do not rely on revision dist caches, an old Pages URL or an unpinned branch.
  // A shallow Pages checkout may not contain the immutable original commit.
  const scratch = mkdtempSync(join(root,'.astro','baseline-'));
  // Keep the shallow checkout (objects, metadata and templates) and the tar
  // outside the historical source tree scanned by the CSS compiler.
  const project = join(scratch,'source');
  mkdirSync(project);
  const tar = join(scratch,'source.tar');
  try {
    let repository = root;
    try { git(['cat-file','-e',revision+'^{commit}']); }
    catch {
      repository = join(scratch,'objects');
      git(['init','--bare','--quiet',repository]);
      git(['-C',repository,'fetch','--quiet','--no-tags','--depth=1','https://github.com/DEEDSCOUT/HappyFaceLA.git',revision]);
    }
    assert.equal(git(['-C',repository,'rev-parse',revision+'^{commit}']),revision);
    git(['-C',repository,'-c','core.autocrlf=false','archive','--format=tar','--output='+tar,revision]);
    execFileSync('tar',['-xf',tar,'-C',project]);
    assert(readFileSync(join(project,'package-lock.json')).equals(readFileSync('package-lock.json')), 'Historical dependencies drifted');
    const pass = ['PATH','SystemRoot','SYSTEMROOT','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','CI','COMSPEC','PATHEXT','HFLA_CPF_PRODUCTION_GOOGLE'];
    const env = Object.fromEntries(pass.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
    visit(project,env);
  } finally {
    rmSync(scratch,{recursive:true,force:true});
  }
}


function compile(project,env,v2) {
  execFileSync(process.execPath,[resolve('node_modules/astro/bin/astro.mjs'),'build','--silent'],
    {cwd:project,env:{...env,ASTRO_TELEMETRY_DISABLED:'1',HFLA_INTAKE_V2_ENABLED:String(v2)},stdio:'inherit'});
  return join(project,'dist');
}

export function legacyBuild(dest, previousUI = false) {
  withSource(prior,(project,env)=>{
    const output=compile(project,env,false);
    assert.deepEqual(readdirSync(join(output,'_astro')).map(x=>'/_astro/'+x).sort(),pins.prior);
    for (const name of pins.prior) assert.equal(sha(readFileSync(join(output,name))),pins.union[name],name);
    const expected = env.HFLA_CPF_PRODUCTION_GOOGLE ? pins.legacyHTMLProduction : pins.legacyHTML;
    const html = files(output).filter(f=>f.name.endsWith('.html'));
    assert.equal(html.length,33);
    for (const f of html) {
      const path = join(f.parentPath,f.name);
      const relative = resolve(path).slice(resolve(output).length+1).replaceAll('\\','/');
      assert.equal(sha(readFileSync(path)),expected[relative],'Prior HTML drift: '+relative);
    }
    if (dest === 'dist') {
      // Only the historical build supplies HTML, sitemap, redirects and media.
      // Do not reuse the previous dist directory across consecutive local builds.
      assert(!existsSync(dest) || readdirSync(dest).length === 0, 'Stage 0 requires a clean dist');
      cpSync(output,dest,{recursive:true});
    } else {
      cpSync(join(output,'_astro'),join(dest,'_astro'),{recursive:true});
    }
  });
  // Restore bytes referenced by open tabs on the release being replaced.
  // Rebuild them from its immutable Git tree, never from a cached dist.
  withSource(previous,(project,env)=>{
    for(const mode of ['v1','v2']){
      if(previousUI && mode==='v2') env.PUBLIC_TURNSTILE_SITE_KEY=process.env.PUBLIC_TURNSTILE_SITE_KEY;
      const output=compile(project,env,mode==='v2');
      assert.deepEqual(readdirSync(join(output,'_astro')).map(x=>'/_astro/'+x).sort(),frozen[mode]);
      for(const name of frozen[mode]){
        const bytes=readFileSync(join(output,name));
        assert.equal(sha(bytes),frozen.union[name],'Predecessor asset drift: '+name);
        const target=join(dest,name);
        if(!existsSync(target))writeFileSync(target,bytes,{flag:'wx'});
        assert.equal(sha(readFileSync(target)),frozen.union[name]);
      }
      // Rollback restores only the earlier pages. The dual reader and both
      // immutable asset sets stay active. Never swap in an old Worker or D1.
      if(previousUI && mode==='v2'){
        const documents=dir=>files(dir).filter(f=>f.name.endsWith('.html'))
          .map(f=>resolve(f.parentPath,f.name).slice(resolve(dir).length+1)).sort();
        const names=documents(output);
        assert.equal(names.length,32);
        assert.deepEqual(names,documents('dist'));
        for(const name of names){
          const html=readFileSync(join(output,name));
          if(name.replaceAll('\\','/')==='plan-my-party/index.html'){
            const text=html.toString('utf8');
            assert.equal(text.split('data-sitekey="'+env.PUBLIC_TURNSTILE_SITE_KEY+'"').length,3);
            assert(text.includes('data-intake-v2') && !text.includes('data-auto-coverage'));
          }
          writeFileSync(join('dist',name),html);
        }
      }
    }
  });
  return previousUI ? {sourceRevision:previous,graph:[...frozen.v2]} : null;
}

// Retain all historical files and only the exact reviewed additions.
// Only the active stage contributes HTML, redirects, sitemap and form behavior.
export function retain(legacy, graphs, paired, activeStage) {
  assert.deepEqual(graphs.v1,pins.v1);
  assert.deepEqual(graphs.v2,pins.v2);
  assert.deepEqual([...paired.keys()].sort(),[...new Set([...pins.v1,...pins.v2])].sort());
  const assets = {};
  for (const [path, digest] of Object.entries(pins.union)) {
    const bytes = paired.get(path) ?? readFileSync(join(legacy,path));
    assert.equal(sha(bytes),digest,'Asset drift: '+path);
    const output = 'dist'+path;
    if (!existsSync(output)) writeFileSync(output,bytes,{flag:'wx'});
    assert.equal(sha(readFileSync(output)),digest,'Asset collision: '+path);
    assets[path] = digest;
  }
  assert.deepEqual(readdirSync('dist/_astro').map(p=>'/_astro/'+p).sort(),Object.keys(assets).sort());
  return {stage:activeStage,sourceRevision:activeStage===0 ? prior : current, assets,
    graphs:{v1:[...new Set([...graphs.v1,...pins.prior])].sort(),v2:graphs.v2},legacy:pins.prior};
}
