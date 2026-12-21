import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {realpathSync,mkdtempSync,rmSync} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

test('C10.2 three processes preserve the four tables across lost ACK, dark, related retry',()=>{
  const tmp=realpathSync(tmpdir());
  const dir=realpathSync(mkdtempSync(join(tmp,'c102-restart-')));
  const safe=()=>dirname(dir)===tmp && /^c102-restart-[a-zA-Z0-9]{6}$/.test(basename(dir))&&realpathSync(dir)===dir;
  const file=fileURLToPath(new URL('restart.mjs',import.meta.url));
  const ts=String(Math.floor(Date.now()/1000)-2);
  try {
    assert.ok(safe());
    let pinned;
    for(const stage of ['commit','dark','retry']){
      const r=spawnSync(process.execPath,[file,stage,dir,ts],{windowsHide:true,encoding:'utf8',timeout:45000});
      assert.equal(r.status,0,stage);
      const {status,stamp}=JSON.parse(r.stdout.trim());
      assert.equal(status,stage==='retry'?200:503);
      if(!pinned)pinned=stamp;
      assert.ok(stamp===pinned&&stamp.length===64);
    }
  }finally{if(safe())rmSync(dir,{recursive:true,force:false,maxRetries:3,retryDelay:150})}
});
