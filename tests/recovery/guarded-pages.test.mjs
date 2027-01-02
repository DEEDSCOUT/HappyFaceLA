// Offline contract for two independently rebuilt Pages production trees.
// Run at the repository root. Set HFLA_ACTIVE_BUILD_ROOT and HFLA_RECOVERY_BUILD_ROOT
// to their clean, local checkout roots, each with dist and .astro build outputs.
// No builds, network requests or filesystem writes. These tests cannot prove
// that an old writer has drained, a deployment is eligible, or an operator has access.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, readdirSync, realpathSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {policyForHtml} from '../../scripts/compile-csp.mjs';
import {probeContact} from '../../scripts/verify-contact-monitors.mjs';

const sha=(bytes,format='hex')=>createHash('sha256').update(bytes).digest(format);
const git=(root,...args)=>execFileSync('git',[
  '--no-optional-locks','--no-lazy-fetch','--no-replace-objects',...args,
],{cwd:root,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],
  env:{...process.env,GIT_ALLOW_PROTOCOL:'file',GIT_TERMINAL_PROMPT:'0'}}).trim();
export const files=dir=>readdirSync(dir,{recursive:true,withFileTypes:true}).flatMap(entry=>{
  assert(entry.isFile()||entry.isDirectory(),'link or special file in package');
  if(!entry.isFile())return [];
  return [join(entry.parentPath,entry.name).slice(dir.length+1).replaceAll('\\','/')];
}).sort();
function checkout(variable) {
  const path=process.env[variable];
  assert(path && !/^(?:[\\/]{2}|[a-z]+:\/{2})/i.test(path),'supply local checkout '+variable);
  const root=realpathSync(path);
  assert.equal(resolve(git(root,'rev-parse','--show-toplevel')),root);
  assert(!git(root,'status','--porcelain','--untracked-files=no'),'tracked checkout drift');
  const revision=git(root,'rev-parse','HEAD'),dist=join(root,'dist');
  assert.equal(realpathSync(dist),dist);
  const read=name=>readFileSync(join(dist,name));
  const inventory=files(dist);
  const assets=Object.fromEntries(inventory.filter(n=>n.startsWith('_astro/')).map(n=>[n,sha(read(n))]));
  const documents=inventory.filter(n=>n.endsWith('.html'));
  return {root,revision,read,inventory,assets,documents,build:JSON.parse(read('build-manifest.json'))};
}

const current=checkout('HFLA_ACTIVE_BUILD_ROOT'),fallback=checkout('HFLA_RECOVERY_BUILD_ROOT');
export const hosts={current,fallback};
// Historical replay belongs only to this exact pair. A new build cannot
// select the historical API inventory with an environment override.
const originalPair=current.revision==='f033d3bf4291ef9f347f119dbafe3f67d21272d1' &&
  fallback.revision==='267869d293fbaf58639c707ca9f02dd2f0aec109';
const middleware='_middleware.ts';
export function apiProfile(paths,protectedBuild) {
  assert.equal(typeof protectedBuild,'boolean');
  const api=paths.filter(path=>path!==middleware);
  assert.equal(api.length,13);
  assert.equal(sha(JSON.stringify(api),'base64'),'o64tC2N0GCJHNLmuqdMQfNYT8dNEVCy9/p42n0h0zCQ=');
  if(!protectedBuild){
    assert.deepEqual(paths,api);
    return;
  }
  assert.equal(paths.length,14,'expected 13 original routes plus the capture middleware');
  assert.deepEqual(paths,[...api,middleware].sort());
  assert.equal(sha(JSON.stringify(paths),'base64'),'5nzRt9wWTxeFBRJuQpjB+mp6aSghTR50TnoLDvvEf6o=');
}
export function verifyMiddlewarePair() {
  const path='functions/api/'+middleware;
  const copies=Object.values(hosts).map(({root})=>{
    const file=join(root,path);
    assert(existsSync(file),'required capture middleware is missing');
    assert(lstatSync(file).isFile()&&realpathSync(file)===file,'expected a regular file');
    const bytes=readFileSync(file);
    assert(bytes.toString().trim().length>0,'empty capture middleware');
    const blob=git(root,'rev-parse','HEAD:'+path);
    assert.equal(git(root,'hash-object','--no-filters','--',path),blob,'middleware differs from the reviewed commit');
    return bytes;
  });
  assert(copies[0].equals(copies[1]),'capture middleware drift between deployments');
}
const ledger=readFileSync(new URL('./guarded-assets.sha256',import.meta.url),'utf8').replaceAll('\r\n','\n');
const floor=Object.fromEntries(ledger.trimEnd().split('\n').map(line=>{
  const [,digest,path]=line.match(/^sha256-([A-Za-z0-9+/]{43}=)  (_astro\/[\w.-]+\.(?:js|css|webp|png))$/);
  const bytes=Buffer.from(digest,'base64');
  assert.equal(bytes.length,32);
  assert.equal(bytes.toString('base64'),digest);
  return [path,bytes.toString('hex')];
}));
const planner='plan-my-party/index.html';
const script=html=>{
  const matches=Array.from(html.matchAll(/<script\b[^>]+src="\/(_astro\/IntakeV2\.[\w.-]+\.js)"/g),m=>m[1]);
  assert.equal(matches.length,1);
  return matches[0];
};

test('lock 55 reviewed files independently of the current build and its manifests',()=>{
  assert.equal(sha(ledger,'base64'),'hYDgMU6YtosLFd7YpV0pkJfdMuL4Qg5DWnTbe5PrTfU=');
  const original=Object.entries(floor).map(([path,hex])=>hex+'  '+path+'\n').join('');
  assert.equal(sha(original,'base64'),'1ZFkPSqXgYipIFDi/R+ktQLwPN7g2XYAurJ5QOAQck0=');
  const keys=Object.keys(floor).sort();
  assert.equal(keys.length,55);
  const record='{'+keys.map(k=>JSON.stringify(k)+': '+JSON.stringify(floor[k])).join(', ')+'}';
  assert.equal(sha(record,'base64'),'1u9ryqcd0qGuMihdEp+uDOQAOoAqA4zBbRUP3HiWLwQ=');
});

test('preserve the protected active receivers and all supporting logic in recovery',()=>{
  assert.notEqual(current.root,fallback.root);
  if(!originalPair)verifyMiddlewarePair();
  for(const path of ['functions','src/lib','src/measurement','migrations','src/components/intake/mount.ts',
    'src/components/intake/recovery.ts','package-lock.json','public/_redirects','public/_headers']){
    const id=git(current.root,'rev-parse','HEAD:'+path);
    assert.equal(git(fallback.root,'rev-parse','HEAD:'+path),id,'receiver or shared source drift: '+path);
  }
  for(const host of Object.values(hosts)) {
    apiProfile(files(join(host.root,'functions','api')),!originalPair);
    assert.equal(git(host.root,'rev-parse','HEAD:scripts/compile-csp.mjs'),originalPair
      ? '1dc19c1e79194a6de85cf8fd26be67ed9ecef7ce'
      : '5f97ca02ab089f7ec422fe329653a4999476e466');
    assert.equal(git(host.root,'rev-parse','HEAD:public/_redirects'),'26bfb2815e8db0c23388c2cbbaa7bac102d3e0dd');
    assert.equal(git(host.root,'rev-parse','HEAD:public/_headers'),'4625c3d759a840cf6b363a72f263f572d273d5d2');
    assert(!git(host.root,'ls-files','--others','--exclude-standard','--','functions'),'untracked handler');
    const intake=readFileSync(join(host.root,'src/lib/quote-request/intake.ts'),'utf8');
    assert(intake.includes('check_request')&&intake.includes('request_fingerprint'),'retry guard missing');
    assert(!host.inventory.some(p=>/^_(?:worker\.js|routes\.json)(?:\/|$)/.test(p)),'unexpected routing override');
  }
});

test('the two interfaces remain distinct, guarded, five-step and compatible with both contact monitors',async()=>{
  for (const [name,host] of Object.entries(hosts)) {
    const plan=host.read(planner).toString(),contact=host.read('contact/index.html').toString();
    assert(plan.includes('data-stage>Step 1 of 5<')&&plan.includes('data-auto-coverage="true"'));
    assert(plan.includes('data-route="PLAN_MY_PARTY"')&&plan.includes('action="/api/quote-request"'));
    const panels=Array.from(plan.matchAll(/data-panel="(\d)"/g),m=>m[1]);
    assert.deepEqual(panels,['1','2','3','4','5','1','2','3','4','5']);
    assert(!plan.includes('data-demo')&&!contact.includes('data-demo'));
    assert(contact.includes('data-calendar-toggle'));
    assert.equal(contact.includes('data-intake-page'),name==='current');
    assert.deepEqual(await probeContact(contact),{worker:true,appsScript:true});
    const bundle=host.read(script(plan)).toString();
    assert(bundle.includes('hfla-intake-recovery')&&bundle.includes('hfla_intake_retry_v1:'),'unguarded UI client');
  }
  assert(!current.read(planner).equals(fallback.read(planner)));
});

test('both builds preserve all 32 document policies, source identity, inline programs and redirects',()=>{
  assert.deepEqual(current.documents,fallback.documents);
  assert.equal(current.documents.length,32);
  assert.equal(sha(JSON.stringify(current.documents)),'b64ec07d2a0d4e15f76dac3e13a596683b193ed759f51df7968d5c93b198f5d7');
  assert(current.read('_redirects').equals(fallback.read('_redirects')));
  assert.equal(sha(current.read('_redirects')),'6f8082c8c1c3e2e31673a70117542a288bd39580ceb3d362a6b5b2c5191bd41f');
  const normalized=host=>host.read('_headers').toString().replaceAll(host.revision,'<release>');
  assert(normalized(current)===normalized(fallback),'security headers differ');
  for(const host of Object.values(hosts)){
    assert.equal(host.build.gitCommit,host.revision);
    assert.equal(host.build.homepageHtmlSha256,sha(host.read('index.html')));
    const lines=host.read('_headers').toString().split(/\r?\n/);
    let programs=0;
    for(const file of host.documents){
      const html=host.read(file).toString();
      const route='/'+file.replace(/index\.html$/,'');
      for(const key of route==='/404.html'?['/404.html','/404']:[route]){
        const start=lines.indexOf(key);
        assert(start>=0&&start===lines.lastIndexOf(key),'missing or repeated path '+key);
        assert(lines[start+1]==='  Content-Security-Policy: '+policyForHtml(html),'CSP drift on '+key);
        assert(lines[start+2]==='  X-HFLA-Release: '+host.revision,'wrong document identity on '+key);
      }
      const program=body=>Array.from(body.matchAll(/<script[^>]+data-cpf-mode="([^"]+)"[^>]*>([\s\S]*?)<\/script>/g),
        m=>[m[1],sha(m[2])]);
      const inline=program(html);
      assert.equal(inline.length,file==='booking-confirmed/index.html'?0:1);
      if(inline.length)assert.equal(inline[0][0],'production');
      assert.deepEqual(inline,program(current.read(file).toString()));
      programs+=inline.length;
    }
    assert.equal(programs,31);
  }
});

for(const [name,host] of Object.entries(hosts)){
  test(name+' physically contains every retained byte without overlays or CDN caching',()=>{
    const absent=Object.keys(floor).filter(key=>host.assets[key]!==floor[key]);
    assert.equal(absent.length,0,name+' missing or changed retained assets: '+absent.length);
  });

  test(name+' includes its own complete, private Pages release catalog and the served interface graph',()=>{
    const module=join(host.root,'.astro','release-manifest.mjs');
    assert(existsSync(module),name+' lacks a bundled release catalog for the manifest Function');
    assert(lstatSync(module).isFile()&&realpathSync(module)===module);
    // Inspect the literal emitted by build-paired. Never execute generated code.
    const encoded=readFileSync(module,'utf8').trim().match(/^export default ("(?:[^"\\]|\\.)*");$/);
    assert(encoded,'unexpected catalog module');
    const body=JSON.parse(encoded[1]),catalog=JSON.parse(body);
    assert.equal(catalog.revision,host.revision);
    assert.equal(catalog.sourceRevision,host.revision);
    assert.equal(catalog.mode,'v2');
    assert.equal(catalog.stage,2);
    const local=host.inventory.includes('release-manifest.json');
    if(local)assert.equal(host.read('release-manifest.json').toString(),body);
    if(host.build.gitBranch==='main')assert(!local,'Pages must serve its private catalog through a Function');
    assert.deepEqual(catalog.assets,Object.fromEntries(Object.entries(host.assets).map(([k,v])=>['/'+k,v])));
    assert(catalog.graphs.v2.includes('/'+script(host.read(planner).toString())));
    for(const graph of [catalog.graphs.v1,catalog.graphs.v2]){
      assert(graph.length>0);
      assert.deepEqual(graph,[...new Set(graph)].sort());
      for(const path of graph)assert(Object.hasOwn(catalog.assets,path),'catalog graph references absent file');
    }
  });
}

test('the complete asset inventory is identical on both deployment targets, including new compilations',()=>{
  const paths=[...new Set([...Object.keys(current.assets),...Object.keys(fallback.assets)])];
  const divergent=paths.filter(k=>current.assets[k]!==fallback.assets[k]);
  assert.equal(divergent.length,0,'different or missing cross-host files: '+divergent.length);
});

test('both deployment targets resolve every script, image and stylesheet referenced by either HTML set',()=>{
  const missing=new Set();
  for(const source of Object.values(hosts))for(const file of source.documents){
    for(const [,name] of source.read(file).toString().matchAll(/\/(_astro\/[\w.-]+\.(?:js|css|webp|png))/g)){
      for(const host of Object.values(hosts))if(host.assets[name]!==source.assets[name]||!host.assets[name])missing.add(name);
    }
  }
  assert.equal(missing.size,0,'unresolved cross-version references: '+missing.size);
});
