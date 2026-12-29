import { isIsoDate } from '../../lib/booking/availability-validation.ts';

// Parse calendar components explicitly. Never convert the customer's date through local time.
export function normalizeEventDate(value: string): string {
  const raw = value.trim();
  if (isIsoDate(raw)) return raw.startsWith('0000-') ? '' : raw;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw) ?? /^(\d{2})(\d{2})(\d{4})$/.exec(raw);
  if (!match) return '';
  const [, month, day, year] = match;
  const iso = [year, month.padStart(2,'0'), day.padStart(2,'0')].join('-');
  return year !== '0000' && isIsoDate(iso) ? iso : '';
}

const display = (iso: string) => iso.slice(5,7) + '/' + iso.slice(8) + '/' + iso.slice(0,4);
const utc = (iso: string) => new Date(iso + 'T00:00:00Z');
const key = (date: Date) => date.toISOString().slice(0,10);

export function attachEventDate(input: HTMLInputElement, today: () => string) {
  // Some WebKit builds expose showPicker but silently downgrade the field to text.
  if (input.type === 'date') return;
  const wrap = input.closest<HTMLElement>('.iv-date')!;
  const toggle = wrap.querySelector<HTMLButtonElement>('[data-calendar-toggle]')!;
  const panel = wrap.querySelector<HTMLElement>('[data-calendar]')!;
  const days = wrap.querySelector<HTMLElement>('[data-days]')!;
  const prev = wrap.querySelector<HTMLButtonElement>('[data-prev-month]')!;
  const next = wrap.querySelector<HTMLButtonElement>('[data-next-month]')!;
  const title = wrap.querySelector<HTMLElement>('[data-month]')!;
  const monthName = new Intl.DateTimeFormat('en-US', {month:'long',year:'numeric',timeZone:'UTC'});
  const dayName = new Intl.DateTimeFormat('en-US', {dateStyle:'full',timeZone:'UTC'});
  let active = today();
  input.type = 'text';
  input.placeholder = 'MM/DD/YYYY';
  const initial = normalizeEventDate(input.value);
  if (initial) input.value = display(initial);
  toggle.hidden = false;
  const close = () => {
    panel.hidden = true;
    toggle.setAttribute('aria-expanded','false');
  };
  const paint = (target: string, focus = false) => {
    const min = today();
    active = target < min ? min : target;
    const selected = normalizeEventDate(input.value);
    const cursor = utc(active);
    cursor.setUTCDate(1);
    title.textContent = monthName.format(cursor);
    const month = cursor.getUTCMonth();
    prev.disabled = active.slice(0,7) === min.slice(0,7);
    next.disabled = active.startsWith('9999-12-');
    const content = document.createDocumentFragment();
    for (let i = 0; i < cursor.getUTCDay(); i++) content.append(document.createElement('span'));
    while (cursor.getUTCMonth() === month) {
      const iso = key(cursor);
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.date = iso;
      button.textContent = String(cursor.getUTCDate());
      button.setAttribute('aria-label',dayName.format(cursor));
      button.setAttribute('aria-pressed',String(iso === selected));
      if (iso === min) button.setAttribute('aria-current','date');
      button.disabled = iso < min;
      button.tabIndex = iso === active ? 0 : -1;
      content.append(button);
      cursor.setUTCDate(cursor.getUTCDate()+1);
    }
    days.replaceChildren(content);
    if (focus) days.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus();
  };
  const open = (focus = false) => {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded','true');
    paint(normalizeEventDate(input.value) || today(),focus);
  };
  const moveMonth = (delta: number, focus = false) => {
    const cursor = utc(active);
    cursor.setUTCMonth(cursor.getUTCMonth()+delta,1);
    if (cursor.getUTCFullYear() <= 9999) paint(key(cursor),focus);
  };
  input.addEventListener('click',()=>open());
  input.addEventListener('input',close);
  input.addEventListener('keydown',e=>{
    if (e.key === 'ArrowDown') { e.preventDefault(); open(true); }
  });
  toggle.addEventListener('click',()=>panel.hidden ? open(true) : close());
  function stepMonth(button:HTMLButtonElement,delta:number) {
    moveMonth(delta);
    // WebKit need not focus a tapped button. Replacing the day grid can otherwise
    // strand keyboard users on the document body, outside the Escape handler.
    if(!wrap.contains(document.activeElement)) {
      const target=button.disabled ? days.querySelector<HTMLButtonElement>('[tabindex="0"]') : button;
      target?.focus({preventScroll:true});
    }
  }
  prev.addEventListener('click',()=>stepMonth(prev,-1));
  next.addEventListener('click',()=>stepMonth(next,1));
  days.addEventListener('keydown',e=>{
    const offset: Record<string,number> = {ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7};
    if (e.key === 'PageUp' || e.key === 'PageDown') {
      e.preventDefault();
      moveMonth(e.key === 'PageUp' ? -1 : 1,true);
    } else if (Object.hasOwn(offset,e.key)) {
      e.preventDefault();
      const cursor = utc(active);
      cursor.setUTCDate(cursor.getUTCDate()+offset[e.key]);
      if (cursor.getUTCFullYear() <= 9999) paint(key(cursor),true);
    }
  });
  days.addEventListener('click',e=>{
    const iso = (e.target as HTMLElement).closest('button')?.dataset.date;
    if (!iso || !isIsoDate(iso) || iso < today()) return;
    input.value = display(iso);
    close();
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new Event('change',{bubbles:true}));
    toggle.focus({preventScroll:true});
  });
  wrap.addEventListener('keydown',e=>{
    if (e.key === 'Escape' && !panel.hidden) {
      e.preventDefault();
      close();
      input.focus({preventScroll:true});
    }
  });
  const dismiss = (e: Event) => {
    if (!panel.hidden && !e.composedPath().includes(wrap)) close();
  };
  document.addEventListener('click',dismiss);
  document.addEventListener('focusin',dismiss);
  input.form?.addEventListener('formdata',e=>{
    if (e.formData.has(input.name)) e.formData.set(input.name,normalizeEventDate(input.value));
  });
}
