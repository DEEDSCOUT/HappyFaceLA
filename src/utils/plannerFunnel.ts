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
  const emit = (name:Stage, error_reason?:HflaPlannerError, error_field?:HflaErrorField, verification_state?:HflaVerification) => {
    if (!started || ended) return;
    const detail = context();
    try {
      measurement()?.planner(name, error_reason ? {...detail,error_reason,error_field,verification_state} : detail);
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
  // Safari fires resize while scrolling and collapsing its toolbar. Re-centering
  // a previously focused control on that signal pulls the visitor back up.
  // Only assist a newly focused text field, once, before the next interaction.
  let pendingFocus = 0;
  function cancelFocus() {
    if (pendingFocus) cancelAnimationFrame(pendingFocus);
    pendingFocus = 0;
  }
  root.addEventListener('focusin', e => {
    cancelFocus();
    const field = e.target;
    if (!(field instanceof HTMLElement) || !field.matches('input:not([type=radio],[type=checkbox]), textarea') ||
        field.hasAttribute('aria-invalid')) return;
    pendingFocus = requestAnimationFrame(() => {
      pendingFocus = 0;
      const view = window.visualViewport;
      if (!view || field !== document.activeElement) return;
      const rect = field.getBoundingClientRect();
      if (rect.top < view.offsetTop || rect.bottom > view.offsetTop + view.height)
        field.scrollIntoView({block:'nearest',behavior:'instant'});
    });
  });
  for (const type of ['touchmove','wheel','pointerdown','pagehide']) {
    window.addEventListener(type, cancelFocus, {passive:true});
  }
  return {
    step(n:number){
      if(!Number.isInteger(n)||n<1||n>length||n===step) return;
      step=n; emit('hfla_planner_step');
    },
    error(n:number,reason:HflaPlannerError,field?:HflaErrorField,state?:HflaVerification){
      if (n===step) emit('hfla_planner_error',reason,field,state);
    },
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
