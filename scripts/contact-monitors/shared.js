// BEGIN shared Contact check. Keep identical in Watch.gs (enforced by test-watch-v2.mjs).
function htmlResponse(status, type) {
  return status === 200 && typeof type === 'string' && !/[\r\n,]/.test(type) && type.split(';',1)[0].trim().toLowerCase() === 'text/html';
}

function contactReady(html) {
  // A deliberately restricted reader for the static Astro document. Only accept
  // the one complete Contact form. Text in comments or scripts is never markup.
  if (typeof html !== 'string' || !html || html.length > 512 * 1024) return false;
  const tag = /<(\/?)([A-Za-z][\w:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/y;
  const attr = /[ \t\r\n\f]+([^\s"'<>/=]+)(?:[ \t\r\n\f]*=[ \t\r\n\f]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;
  const voidTags = new Set('area br col embed hr img input link meta param source track wbr'.split(' '));
  const rawTags = new Set(['script','style','title','textarea','noscript']);
  const stack = [];
  const controls = [];
  // The native date field also works in the rollback build, without a calendar.
  // Accept all six hooks in order or none. Only the reviewed, inert button
  // bodies are consumed here. Other buttons still count as possible submits.
  const calendar = [
    ['data-calendar-toggle', 'button', {type:'button', hidden:'', 'aria-expanded':'false', 'aria-label':'Choose event date'},
      /\s*<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">\s*<rect x="3" y="5" width="18" height="16" rx="3"><\/rect>\s*<path d="M7 3v4m10-4v4M3 10h18M8 15h2m4 0h2"><\/path>\s*<\/svg>\s*<\/button>/y],
    ['data-calendar', 'div', {hidden:'', role:'group', 'aria-label':'Event date calendar'}],
    ['data-prev-month', 'button', {type:'button', 'aria-label':'Previous month'}, /\s*‹\s*<\/button>/y],
    ['data-month', 'strong', {'aria-live':'polite'}],
    ['data-next-month', 'button', {type:'button', 'aria-label':'Next month'}, /\s*›\s*<\/button>/y],
    ['data-days', 'div', {class:'iv-days'}]
  ];
  let calendarStep = 0;
  let form, inside = false, i = 0;
  while ((i = html.indexOf('<', i)) !== -1) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i+4);
      if (end < 0) return false;
      i = end+3;
      continue;
    }
    if (html.slice(i,i+15).toLowerCase() === '<!doctype html>') {
      i += 15;
      continue;
    }
    tag.lastIndex = i;
    const match = tag.exec(html);
    if (!match) return false;
    i = tag.lastIndex;
    const name = match[2].toLowerCase();
    const text = match[3].replace(/[ \r\n\t\f]+$/, '');
    if (match[1]) {
      if (text || stack.pop()?.name !== name) return false;
      if (name === 'form') inside = false;
      continue;
    }
    // Fail closed on any unsupported document context or alternate form owner.
    if (/^(base|template|iframe|object|xmp|plaintext|noembed|noframes|svg|math)$/.test(name)) return false;
    const a = Object.create(null);
    let p = 0;
    while (p < text.length) {
      attr.lastIndex = p;
      const field = attr.exec(text);
      if (!field) {
        if (/^\s*\/$/.test(text.slice(p)) && voidTags.has(name)) break;
        return false;
      }
      const key = field[1].toLowerCase();
      if (key in a || /^(form|formaction|formmethod|formtarget|formenctype|formnovalidate|inert)$/.test(key)) return false;
      a[key] = field[2] ?? field[3] ?? field[4] ?? '';
      p = attr.lastIndex;
    }
    if (a.name?.includes('&') || a.type?.includes('&')) return false;
    const parent = stack[stack.length-1];
    const inCalendar = !!parent?.calendar;
    const blocked = !!parent?.blocked || 'hidden' in a || 'disabled' in a || 'style' in a ||
      /(?:^|\s)(hidden|invisible|sr-only)(?:\s|$)/.test(a.class || '') ||
      ['aria-hidden','aria-disabled'].some(k=>k in a && a[k] !== 'false');
    const unavailable = blocked || inCalendar;
    if (inside && ('disabled' in a || Object.keys(a).some(k=>k.startsWith('on')))) return false;
    if (('data-send' in a || 'data-submit-button' in a) && (!inside || name !== 'button')) return false;
    if ('data-challenge' in a && (!inside || name !== 'div')) return false;
    if (name !== 'form' && ['data-intake-v2','data-route','data-quote-form','data-source-page'].some(k=>k in a)) return false;
    if (calendar.some(([key])=>key in a)) {
      if (!inside || form['data-intake-v2'] !== '' || parent?.blocked ||
          inCalendar !== (calendarStep >= 2) || calendarStep >= calendar.length) return false;
      const [key, element, attrs, body] = calendar[calendarStep++];
      if (name !== element || a[key] !== '' || Object.keys(a).length !== Object.keys(attrs).length+1 ||
          !Object.keys(attrs).every(k=>a[k] === attrs[k])) return false;
      if (body) {
        body.lastIndex = i;
        if (!body.test(html)) return false;
        i = body.lastIndex;
        continue;
      }
    }
    if (rawTags.has(name)) {
      if (inside && name === 'textarea') controls.push({name,a,unavailable});
      const close = new RegExp('</'+name+'\\s*>','ig');
      close.lastIndex = i;
      if (!close.exec(html)) return false;
      i = close.lastIndex;
      continue;
    }
    // Only the calendar controls may live under the initially hidden panel.
    if (!voidTags.has(name)) stack.push({name, blocked:blocked && !('data-calendar' in a),
      calendar:inCalendar || 'data-calendar' in a});
    if (name === 'form') {
      if (form || (a.method || '').toLowerCase() !== 'post' || a.action !== '/api/lead' ||
          'target' in a || 'enctype' in a || unavailable || 'novalidate' in a ||
          'data-demo' in a || 'data-planner' in a) return false;
      form = a;
      inside = true;
    } else if (inside) {
      if (name === 'input' || name === 'button' || name === 'select' || 'data-challenge' in a) controls.push({name,a,unavailable});
    }
  }
  if (stack.length || inside || !form || (calendarStep && calendarStep !== calendar.length)) return false;

  function one(select, check) {
    const matches = controls.filter(select);
    return matches.length === 1 && check(matches[0]);
  }
  const input = (key, check) => one(c=>c.a.name === key, c=>c.name === 'input' && !c.unavailable && check(c.a));
  const hidden = (key, value) => input(key, a=>a.type === 'hidden' && a.value === value);
  const submit = marker => one(c=>c.name === 'button' || /^(submit|image)$/i.test(c.a.type || ''),
    c=>c.name === 'button' && c.a.type === 'submit' && c.a[marker] === '' && !c.unavailable);
  const consent = key => input(key, a=>a.type === 'checkbox' && 'required' in a &&
    !('checked' in a || 'hidden' in a) && a.value === 'true');
  const required = (key,type='text') => input(key, a=>(a.type || 'text') === type && 'required' in a && !('readonly' in a));
  if (!hidden('source_page','/contact/') || !required('email','email')) return false;
  if (form['data-quote-form'] === '' && form['data-source-page'] === '/contact/') {
    return !('data-intake-v2' in form || 'data-route' in form) &&
      !controls.some(c=>['intakeVersion','inquiryType','consent'].includes(c.a.name) ||
        'data-challenge' in c.a || 'data-send' in c.a) &&
      required('first_name') && required('last_name') && required('phone','tel') &&
      consent('consent_to_contact') && submit('data-submit-button');
  }
  if ('data-quote-form' in form || 'data-source-page' in form ||
      form['data-intake-v2'] !== '' || form['data-route'] !== 'QUOTE_FORM' ||
      form['data-clarity-mask'] !== 'true' || form.autocomplete !== 'off' ||
      controls.some(c=>'data-submit-button' in c.a || c.a.name === 'consent_to_contact')) return false;
  const choices = controls.filter(c=>c.a.name === 'inquiryType');
  return required('firstName') && required('lastName') && required('zip') && required('eventDate','date') &&
    input('phone', a=>a.type === 'tel') && hidden('intakeVersion','2') && choices.length === 2 &&
    ['quote','general'].every(value=>choices.some(c=>c.name === 'input' && !c.unavailable && c.a.type === 'radio' &&
      c.a.value === value && ('checked' in c.a) === (value === 'quote'))) &&
    consent('consent') &&
    one(c=>'data-challenge' in c.a, c=>c.name === 'div' && !c.unavailable && c.a['data-challenge'] === '' &&
      !!(c.a['data-sitekey'] || '').trim()) && submit('data-send');
}
// END shared Contact check.
