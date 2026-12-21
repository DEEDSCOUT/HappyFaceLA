// Run from the offline test only, with a private temporary Miniflare directory.
import {realpathSync} from 'node:fs';
import {dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {payment,replica,snapshot,withProcessor} from './offline.mjs';
import {check} from './history.mjs';
const [stage,dir,stamp]=process.argv.slice(2);
check(['commit','dark','retry'].includes(stage)&&dirname(dir)===realpathSync(tmpdir())&&
  /^c102-restart-[a-zA-Z0-9]{6}$/.test(basename(dir))&&realpathSync(dir)===dir,'scope');
const stores=await replica(['RESTART'],dir,stage==='commit');
try {
  const db=stores.RESTART;
  const x=payment(db,'Restart',{ts:Number(stamp)});
  if(stage==='commit')await x.enroll();
  x.success();
  const before=await snapshot(db);
  const env=stage==='commit'?{PAYMENTS_D1:{prepare:q=>db.prepare(q),batch:async parts=>{
    await db.batch(parts);throw Error('lost-ack');
  }}}:stage==='dark'?{HFLA_STRIPE_WEBHOOK_MODE:'dark'}:{};
  const status=await withProcessor(x,()=>x.send(stage==='retry'?'checkout.session.completed':'payment_intent.succeeded',{env}));
  const after=await snapshot(db);
  check(status===(stage==='retry'?200:503)&&after.counts.join()==='1,1,1,1','result');
  if(stage==='dark')check(x.stats.calls===0,'unexpected-transport');
  if(stage!=='commit')check(before.fingerprint===after.fingerprint,'changed');
  process.stdout.write(JSON.stringify({status,stamp:after.fingerprint}));
}finally{await stores.close()}
