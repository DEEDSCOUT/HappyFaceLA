type Answer = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
type Change = { label:string; value:string };

// A browser or password manager can change a disabled control without an
// input event. Compare actual answers at each boundary, never just a dirty bit.
function value(field:Answer) {
  return field instanceof HTMLInputElement && ['radio','checkbox'].includes(field.type)
    ? (field.checked ? field.value : '') : field.value;
}

function fields(form:HTMLFormElement) {
  return [...form.querySelectorAll<Answer>('input[name],textarea[name],select[name]')]
    .filter(el=>!el.closest('[data-challenge]') && el.name!=='cf-turnstile-response');
}

function edit(field:Answer): Change {
  const label=field.labels?.[0]?.firstChild?.textContent?.trim() ||
    field.labels?.[0]?.textContent?.trim().replace(/\s+/g,' ') || field.name;
  if(field instanceof HTMLInputElement && ['radio','checkbox'].includes(field.type))
    return {label,value:field.checked?'Selected':'Deselected'};
  return {label:field.name==='specialRequests'?'Notes or question':label,
    value:field instanceof HTMLSelectElement ? field.selectedOptions[0]?.text || '' : field.value};
}

export function submissionGuard(form:HTMLFormElement) {
  const inner=form.querySelector<HTMLElement>('[data-inner]')!;
  const status=document.createElement('p');
  // The announcement must be outside the busy region and available before it changes.
  status.setAttribute('role','status');
  inner.after(status);

  return function lock() {
    const before=new Map(fields(form).map(el=>[el,value(el)]));
    const controls=[...form.querySelectorAll<Answer|HTMLButtonElement>('input,textarea,select,button')]
      .filter(el=>!el.disabled && !el.closest('[data-challenge]'));
    for(const control of controls)control.disabled=true;
    inner.setAttribute('aria-busy','true');
    status.textContent='Sending your request…';
    return {
      changes():Change[] {
        const current=fields(form);
        const changed=current.filter(el=>before.get(el)!==value(el)).map(edit);
        for(const el of before.keys())if(!form.contains(el))changed.push({label:el.name,value:'Removed'});
        return changed;
      },
      release() {
        for(const control of controls)control.disabled=false;
        inner.removeAttribute('aria-busy');
        status.textContent='';
      },
    };
  };
}

// Only the unsent differences survive the receipt. Keep them inside the
// masked form, outside its live region and out of storage and navigation.
export function showUnsent(receipt:HTMLElement, changes:Change[]) {
  if(!changes.length)return;
  receipt.append(' Changes made after you pressed Send were not included. Please contact us with these corrections.');
  const section=document.createElement('section');
  const title=document.createElement('h2');
  title.textContent='Unsent changes';
  section.append(title);
  for(const change of changes) {
    const label=document.createElement('label');
    const text=document.createElement('textarea');
    text.readOnly=true;
    text.rows=2;
    text.value=change.value || 'Cleared';
    label.append(change.label,text);
    section.append(label);
  }
  receipt.after(section);
}

// Leave href, modified clicks, deep links and other destinations alone.
// Return to the active intake on this page without serializing any answers.
export function keepCurrentForm(form:HTMLFormElement) {
  const selector='form[data-intake-v2]';
  if(document.querySelector(selector)!==form || !['/contact/','/plan-my-party/'].includes(location.pathname))return;
  let active=form;
  document.addEventListener('focusin',event=>{
    const current=event.target instanceof Element && event.target.closest<HTMLFormElement>(selector);
    if(current)active=current;
  });
  document.addEventListener('click',event=>{
    if(event.defaultPrevented || event.button!==0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)return;
    const link=event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]');
    if(!link || link.getAttribute('href')!==location.pathname || link.hasAttribute('download') ||
       (link.target && link.target!=='_self') || !link.closest('body > header nav, footer, nav[aria-label="Breadcrumb"]'))return;
    const target=active.getClientRects().length ? active : form;
    if(!target.getClientRects().length)return;
    event.preventDefault();
    const receipt=target.querySelector<HTMLElement>('[data-success]:not([hidden])');
    const focus=receipt || target;
    focus.tabIndex=-1;
    focus.focus({preventScroll:true});
    focus.scrollIntoView({block:receipt?'center':'start',behavior:'instant'});
  });
}
