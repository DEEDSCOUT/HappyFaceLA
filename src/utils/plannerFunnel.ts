// No customer input, URLs, lead identifiers or arbitrary strings cross this boundary.
// The analytics destination supplies the session, traffic source and device joins.
type Reply = {ok?:boolean; received?:boolean; persisted?:boolean; duplicate?:boolean;
  website_lead_id?:string; leadId?:string; lead_id?:string};
type Stage = HflaDiagnostic;
export function plannerFunnel(root: HTMLElement, length: 4|5|8) {
  let step = 1, started = false, ended = false, exited = false;
  const measurement = () => window.hflaMeasure;
  const context = ():HflaStep => ({
    planner_steps:length, planner_step:step,
    viewport_group: matchMedia('(max-width: 767px)').matches ? 'mobile' : 'desktop'
  });
  const emit = (name:Stage, error_reason?:HflaPlannerError) => {
    if (!started || ended) return;
    const detail = context();
    try {
      measurement()?.planner(name, error_reason ? {...detail,error_reason} : detail);
    } catch { /* Measurement failures must never block a quote. */ }
  };
  function begin(e:Event) {
    if (started || ended || !e.isTrusted || !(e.target instanceof Element)) return;
    if (!e.target.closest('button, input:not([type="hidden"]), label, textarea, select')) return;
    started=true;
    try {
      measurement()?.event('hfla_quote_start');
    } catch { /* Continue locally even with storage restricted. */ }
    emit('hfla_planner_step');
  }
  for(const type of ['input','click','change']) root.addEventListener(type,begin,true);
  window.addEventListener('pagehide',()=>{
    if (!exited) {emit('hfla_planner_exit');exited=true;}
  });
  window.addEventListener('pageshow',()=>{exited=false;});
  // The visual viewport can shrink independently from CSS height on touch keyboards.
  function keepInView(){
    const active = document.activeElement, viewport = window.visualViewport;
    if (!viewport || !active || !root.contains(active) || !active.matches('input, textarea, select')) return;
    const rect = active.getBoundingClientRect();
    if (rect.bottom>viewport.offsetTop+viewport.height-16 || rect.top<viewport.offsetTop+112) {
      active.scrollIntoView({block:'center',behavior:'instant'});
    }
  }
  window.visualViewport?.addEventListener('resize',keepInView);
  root.addEventListener('focusin',()=>requestAnimationFrame(keepInView));
  return {
    step(n:number){
      if(!Number.isInteger(n)||n<1||n>length||n===step) return;
      step=n; emit('hfla_planner_step');
    },
    error(n:number,reason:HflaPlannerError){if (n===step) emit('hfla_planner_error',reason);},
    complete(result:unknown) {
      const r=result as Reply;
      if (ended || r?.ok!==true || r.received!==true || r.persisted!==true || !r.leadId) return;
      if (r.duplicate===false && r.leadId===r.lead_id && r.leadId===r.website_lead_id) {
        emit('hfla_planner_accepted');
      }
      ended=true;
    }
  };
}
