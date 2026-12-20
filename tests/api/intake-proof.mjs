import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';

const url = 'https://happyfacesla.com/api/lead';
const run = randomBytes(12).toString('hex');
const key = randomBytes(32);
const now = Math.floor(Date.now()/1000);
const end = now + 240;
const digest = createHash('sha256').update('demo').digest('hex');
const secret = ['v1',run,end,digest,key.toString('hex')].join('.');
const send = (handler, host, route, mode, op = 'probe', when = now, mutate = a=>a) => {
  const sig = createHmac('sha256',key).update(['v1',op,when,end,run,'POST',url,op==='probe'?'-':digest].join('\n')).digest('hex');
  const env = new Proxy({HFLA_INTAKE_MAINTENANCE:mode,CANARY_BYPASS_SECRET:secret},{
    get(target,k) {assert.ok(k in target, 'unexpected dependency');return target[k];},
  });
  const request = new Request('https://'+host+route,{method:'POST',headers:{
    'X-HFLA-Canary-Run':run,'X-HFLA-Canary-Bypass':['v1',op,when,mutate(sig)].join('.'),
  }});
  return handler({request,env,waitUntil(){assert.fail('unexpected background work');}});
};

test('authenticated empty probe proves guard readiness without intake or storage', async () => {
  const apex='happyfacesla.com';
  for (const mode of ['pages-only','canary']) {
    const r = await send(lead,apex,'/api/lead',mode);
    assert.equal(r.status,204);
    assert.equal(await r.text(),'');
    assert.equal(r.headers.get('cache-control'),'no-store');
    for(const host of ['www.happyfacesla.com','happyfacesla.pages.dev','test.happyfacesla.pages.dev']) {
      assert.equal((await send(lead,host,'/api/lead',mode)).status,503);
    }
    assert.equal((await send(quote,apex,'/api/quote-request',mode)).status,503);
    for(const path of ['/api/lead/','/api/Lead','/api/lead?extra']) {
      assert.equal((await send(lead,apex,path,mode)).status,503);
    }
    for (const when of [now-50,now+60]) {
      assert.equal((await send(lead,apex,'/api/lead',mode,'probe',when)).status,503);
    }
    assert.equal((await send(lead,apex,'/api/lead',mode,'probe',now,s=>s+s)).status,503);
    assert.equal((await send(lead,apex,'/api/lead',mode,'probe',now,s=>(s[0]==='a'?'b':'a')+s.slice(1))).status,503);
  }
  for (const mode of [undefined,'0','1','invalid']) assert.equal((await send(lead,apex,'/api/lead',mode)).status,503);
  assert.equal((await send(lead,apex,'/api/lead','pages-only','submit')).status,503);
});
