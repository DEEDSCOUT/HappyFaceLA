import type { EventV2 } from '../../lib/forms/event-v2.ts';

// Only these category codes leave the form. Never include field values or
// server-provided messages in diagnostics.
const categories = {
  eventType:'event',services:'service',eventDate:'date',startTime:'start',endTime:'end',
  street:'address',city:'city',state:'region',zip:'postal',venueName:'venue',children:'count',
  countMode:'count',allServices:'participation',staffingModel:'staffing',coverageChoice:'coverage',
  firstName:'given',lastName:'family',email:'mail',preferredContactMethod:'method',
  phone:'mobile',specialRequests:'notes',consent:'permission',
} as const satisfies Record<string,HflaErrorField>;
export type Control = keyof typeof categories;
const invalidLine = /[<>\u0000-\u001f\u007f]/;

// Preserve parser precedence. Each selected control is relevant to the current mode.
export function eventControl(part:number,e:EventV2):Control {
  if (part===1) return e.eventType ? 'services' : 'eventType';
  if (part===2) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.eventDate) || e.eventDate.startsWith('0000')) return 'eventDate';
    if (!e.timeUnsure && !e.startTime) return 'startTime';
    if (!e.timeUnsure && (!e.endTime || e.endTime<=e.startTime)) return 'endTime';
    if (!/^\d{5}$/.test(e.zip) || e.zip==='00000') return 'zip';
    if (!e.city || invalidLine.test(e.city)) return 'city';
    if (e.locationMode==='full_address') {
      if (!e.street || invalidLine.test(e.street)) return 'street';
      if (!e.state || invalidLine.test(e.state)) return 'state';
    }
    return 'venueName';
  }
  if (part===3) {
    if (!e.countMode) return 'countMode';
    if (!e.allServices) return 'allServices';
    if (!e.staffingModel) return 'staffingModel';
    return 'children';
  }
  return 'coverageChoice';
}

let serial=0;
export function correction(form:HTMLFormElement) {
  const alert=form.querySelector<HTMLElement>('[data-error]')!;
  const home=form.querySelector<HTMLElement>('.iv-actions')!;
  alert.id='hfla-correction-'+(++serial);
  let active:HTMLElement | undefined;
  function clear() {
    if (active) {
      active.removeAttribute('aria-invalid');
      const remaining=active.getAttribute('aria-describedby')?.split(/\s+/).filter(id=>id!==alert.id).join(' ');
      if (remaining) active.setAttribute('aria-describedby',remaining);
      else active.removeAttribute('aria-describedby');
      active=undefined;
      home.before(alert);
    }
    if (alert.textContent) alert.textContent='';
  }
  function display(message:string,key?:Control):HflaErrorField {
    clear();
    const control=key && form.querySelector<HTMLElement>('[name="'+key+'"]:not(:disabled)');
    if (control && !control.closest('[hidden]')) {
      active=control;
      active.setAttribute('aria-invalid','true');
      active.setAttribute('aria-describedby',[active.getAttribute('aria-describedby'),alert.id].filter(Boolean).join(' '));
      const group=active.closest('[data-options], .iv-services');
      if(group) group.before(alert);
      else if(active.matches('[type=radio],[type=checkbox]')) active.closest('label')?.before(alert);
      else active.before(alert);
    }
    alert.textContent=message;
    if(active) active.focus({preventScroll:true});
    const target=active || alert;
    const rect=target.getBoundingClientRect();
    const viewport=window.visualViewport;
    const top=viewport?.offsetTop??0;
    if (rect.top < top+110 || alert.getBoundingClientRect().top < top+78 ||
        rect.bottom > top+(viewport?.height??innerHeight)-90)
      target.scrollIntoView({block:'center',behavior:'instant'});
    return key && Object.hasOwn(categories,key) ? categories[key] : 'other';
  }
  return {clear,display};
}
