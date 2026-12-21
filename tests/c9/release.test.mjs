// Run after npm run build. Both the production Pages compiler and the
// private preview consume these exact output bytes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compileHeaders,policyForHtml} from '../../scripts/compile-csp.mjs';

const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const read=name=>readFileSync(join('dist',name),'utf8');

test('all canonical headers match this checkout and the per-document policy',()=>{
  assert.equal(JSON.parse(read('build-manifest.json')).gitCommit,sha);
  const headers=read('_headers').split(/\r?\n/);
  const paths=headers.filter(line=>line.startsWith('/'));
  assert.equal(paths.length,34);
  assert.equal(new Set(paths).size,34);
  for(const p of paths){
    const i=headers.indexOf(p);
    const file=p==='/404'||p==='/404.html'?'404.html':p.slice(1)+'index.html';
    assert.equal(headers[i+1],'  Content-Security-Policy: '+policyForHtml(read(file)));
    assert.equal(headers[i+2],'  X-HFLA-Release: '+sha);
  }
  assert.equal(headers.filter(s=>/^\s*x-hfla-release:/i.test(s)).length,34);
});

test('recompilation is stable and rejects missing, malformed or conflicting release headers',()=>{
  const dir=mkdtempSync(join(tmpdir(),'c91-header-'));
  try{
    const manifest=join(dir,'build-manifest.json'), headers=join(dir,'_headers');
    writeFileSync(join(dir,'index.html'),read('index.html'));
    assert.throws(()=>compileHeaders(dir),/ENOENT/);
    for(const gitCommit of ['',sha.slice(0,8),sha+'\r\nOther: bad',null]){
      writeFileSync(manifest,JSON.stringify({gitCommit}));
      assert.throws(()=>compileHeaders(dir),/release identity/);
    }
    writeFileSync(manifest,JSON.stringify({gitCommit:sha}));
    writeFileSync(headers,'/*\n  X-HFLA-Release: stale\n');
    assert.throws(()=>compileHeaders(dir),/release identity/);
    writeFileSync(headers,'');
    compileHeaders(dir);
    const prior=readFileSync(headers);
    compileHeaders(dir);
    assert.deepEqual(readFileSync(headers),prior);
  }finally{
    rmSync(dir,{recursive:true,force:true});
  }
});
