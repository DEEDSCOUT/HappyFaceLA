import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
const runtime=readFileSync(new URL('../src/measurement/consent.js',import.meta.url),'utf8');
const day=86400000;
const personal='synthetic@example.test';
const keys=['ad_storage','analytics_storage','ad_user_data','ad_personalization'];
const flags=(state='denied')=>Object.fromEntries(keys.map(k=>[k,state]));
const asJson=x=>JSON.parse(JSON.stringify(x));
function store(){
  const rows=new Map();
  return {rows,getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k)};
}
const origin='https://happyfacesla.com';
const granted=id=>({ok:true,accepted:true,lead_id:id,conversion_stage:'web-lead-received'});
const localApproval=async (_path,init)=>Response.json(granted(JSON.parse(init.body).lead_id));
function site(adapter=host=>host,receiver=localApproval){
  const localStorage=store(),sessionStorage=store(),scripts=[],calls=[],timers=new Map();
  let time=Date.now()-200, timerId=0;
  function open(path,beforeReady=()=>{}){
    const handlers={},controls={},listener={};
    const control=key=>controls[key]??={addEventListener:(type,fn)=>handlers[key+type]=fn,focus(){}};
    const panel={hidden:true,querySelector:control};
    const location=new URL(path,origin);
    let changed=location.href;
    const queue=[];
    const window={crypto,location,localStorage,sessionStorage,fetch:receiver,history:{replaceState(a,b,c){changed=c}},
      addEventListener:(e,f)=>listener[e]=f,
      setTimeout:(fn,delay)=>{timers.set(++timerId,{fn,at:time+delay});return timerId;},
      clearTimeout:id=>timers.delete(id)};
    // In-memory host only. No vendor scripts or outbound requests.
    const host=adapter({
      version:1,
      configure(policy){queue.push({type:'configure',policy});return true;},
      send(signal){queue.push({type:'send',signal});return true;},
      stop(){queue.push({type:'stop'});}
    });
    if(host)Object.defineProperty(window,'hflaMeasurementTransport',{value:Object.freeze(host)});
    const document={cookie:'',getElementById:k=>k==='hfla-choice'?panel:null,
      createElement:()=>({}),querySelector:control,addEventListener:(e,f)=>listener[e]=f,
      head:{appendChild:s=>scripts.push(s)}};
    runInNewContext(runtime,{window,document,URL,AbortController,Date:class extends Date{static now(){return time}}});
    beforeReady(window);
    listener.DOMContentLoaded();
    calls.push(queue);
    return {m:window.hflaMeasure,queue,window,listener,url:changed,panel,document,
      accept:()=>handlers['[data-accept]click']?.(), reject:()=>handlers['[data-reject]click'](),
      set:fields=>{for(const k of keys)control('[name="'+k+'"]').checked=fields.includes(k);handlers['[data-save]click']()}};
  }
  const history=()=>calls.flat();
  return {open,localStorage,sessionStorage,scripts,history,configured:()=>history().filter(x=>x.type==='configure').length,
    advance:t=>{time+=t},tick:()=>{for(const [id,{at,fn}] of [...timers])if(at<=time){timers.delete(id);fn();}},
    calls:()=>history().filter(x=>x.type==='send').map(x=>x.signal)};
}
export { day, personal, keys, flags, asJson, origin, granted, site };
