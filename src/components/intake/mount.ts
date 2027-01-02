import { correction, eventControl, type Control } from './correction.ts';
import { validIntakeEmail, validIntakePhone } from '../../lib/forms/contact-syntax.ts';
import { CAPACITY_POLICY } from '../../lib/booking/capacity-policy.ts';
import { draft } from './draft.ts';
import { attachEventDate, normalizeEventDate } from './event-date.ts';
import { coverage, durationText, summary } from './view.ts';
import {
  parseEventV2, offeredCoverage, quoteChoices, fullServiceCount, parseEventServices, parseEventLocation,
  parseEventAttendance, parseEventWindow, type EventV2,
} from '../../lib/forms/event-v2.ts';
import { submitWithTimeout } from '../../lib/forms/client.ts';
import { AttemptChanged, recoverableAttempt } from './recovery.ts';
import { submissionGuard, keepCurrentForm, showUnsent } from './submission.ts';
import { validReceipt } from '../../lib/forms/receipt.ts';
import { createWidget } from '../../lib/forms/widget-v2.ts';
import { submitOutcomeMeasurementBrowserRoute, type OutcomeMeasurementBrowserRouteId } from '../../lib/outcome-measurement/browser-route.ts';
import { plannerFunnel } from '../../utils/plannerFunnel.ts';
import { currentMeasurement, measurementSnapshot } from '../../utils/submissionMeasurement.ts';

function normalizedEmail(input: unknown) {
  const email = typeof input === 'string' ? input.trim().toLowerCase() : '';
  if (!validIntakeEmail(email)) return;
  const [local, domain] = email.split('@');
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return email;
  const name = local.replace(/\./g, '');
  if (name) return name + '@' + domain;
}

function normalizedPhone(input: unknown) {
  const phone = typeof input === 'string' ? input.trim() : '';
  if (!validIntakePhone(phone)) return;
  const digits = phone.replace(/\D/g, '');
  // Use a US country code only for a complete domestic number. Omit
  // ambiguous local numbers, extensions and incomplete country codes.
  if (phone.startsWith('+')) {
    if (/^(?:1\d{10}|[2-9]\d{10,14})$/.test(digits)) return '+' + digits;
  } else if (/^1?\d{10}$/.test(digits)) {
    return digits.length === 10 ? '+1' + digits : '+' + digits;
  }
}

function digest(input?: string) {
  if (!input) return;
  const bytes = new TextEncoder().encode(input);
  try {
    return crypto.subtle.digest('SHA-256', bytes)
      .then(buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join(''))
      .catch(() => undefined);
  } finally {
    // Web Crypto copies its input synchronously.
    bytes.fill(0);
  }
}

// Start both digests before reset using the submitted values, never live DOM
// fields. Only the digest promise crosses into the one-use receipt handoff.
function prepareAdsMatch(snapshot: unknown, result: unknown, email: unknown, phone: unknown) {
  try {
    if (!currentMeasurement(snapshot)?.canMatch(snapshot, result)) return;
    // Google Ads web matching accepts a phone only alongside another key.
    const address = normalizedEmail(email);
    if (!address) return;
    return Promise.all([digest(address), digest(normalizedPhone(phone))])
      .then(([mail, mobile]) => mail ? Object.freeze({
        sha256_email_address: mail,
        ...(mobile && { sha256_phone_number: mobile }),
      }) : undefined)
      .catch(() => undefined);
  } catch {
    // Optional matching cannot delay receipt feedback or block ordinary measurement.
    return;
  }
}

export function mountIntake(form:HTMLFormElement) {
  if (form.dataset.mounted) return;
  form.dataset.mounted='true';
  const q=<T extends HTMLElement=HTMLElement>(selector:string)=>form.querySelector<T>(selector)!;
  const field=(name:string)=>q<HTMLInputElement>('[name="'+name+'"]');
  const planner=form.hasAttribute('data-planner');
  const autoCoverage=form.hasAttribute('data-auto-coverage');
  const route=form.dataset.route as OutcomeMeasurementBrowserRouteId;
  const demo=form.hasAttribute('data-demo');
  const state=planner?draft(form):null;
  const funnel=planner?plannerFunnel(form,5):null;
  const attempt=recoverableAttempt();
  const widget=createWidget(form);
  const panels=[...form.querySelectorAll<HTMLElement>('[data-panel]')];
  const submit=q<HTMLButtonElement>('[data-send]');
  const lock=submissionGuard(form);
  keepCurrentForm(form);
  const feedback=correction(form);
  const place=q('[data-location]');
  const date=field('eventDate');
  const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'}).format(new Date());
  date.min=today();
  attachEventDate(date,today);
  let step:number=state?.step??1, choices:string[]=state?.choices??[], busy=false, finished=false;
  let submission:HflaAttribution|undefined;
  const canReport=()=>!busy||!!currentMeasurement(submission);
  let missingLocation=planner && step>=3;
  const val=(name:string)=>String((form.elements.namedItem(name) as HTMLInputElement|RadioNodeList|null)?.value??'').trim();
  const isQuestion=()=>val('inquiryType')==='general';
  function read():EventV2 {
    const services=Array.from(form.querySelectorAll<HTMLInputElement>('input[name=services]:checked'),input=>input.value);
    // The two Plan My Party forms estimate the selected combination per child.
    const multi=!autoCoverage && fullServiceCount(services)>1;
    const unsure=field('timeUnsure').checked;
    const full=val('locationMode')==='full_address';
    return {
      eventType:val('eventType'),services,eventDate:normalizeEventDate(val('eventDate')),timeUnsure:unsure,
      startTime:unsure?'':val('startTime'),endTime:unsure?'':val('endTime'),
      locationMode:full?'full_address':'zip_only',city:val('city'),zip:val('zip'),venueName:val('venueName'),
      street:full?val('street'):'',state:full?val('state'):'',
      countMode:val('countMode') as EventV2['countMode'],
      children:val('countMode')==='unsure'||!val('children')?null:Number(val('children')),
      allServices:multi?val('allServices') as EventV2['allServices']:'yes',
      staffingModel:multi&&val('allServices')==='yes'&&val('staffingModel')==='dedicated_stations'?'dedicated_stations':'multi_skill',
    };
  }
  function fail(reason:HflaPlannerError,message:string,key?:Control,rejected=false) {
    const control=key && form.querySelector<HTMLElement>('[name="'+key+'"]');
    const panel=Number(control?.closest<HTMLElement>('[data-panel]')?.dataset.panel);
    // A deadline can expire while reviewing, or a draft may require reentry.
    if(planner && panel && panel!==step)show(panel,false);
    const category=feedback.display(message,key);
    if(canReport())funnel?.error(step,reason,key?category:reason==='turnstile'?'security':'request',
      rejected?'rejected':widget.state());
    return false;
  }
  function validate(n:number) {
    const e=read();
    try {
      if(n===1)parseEventServices(e);
      if(n===2) {
        if(!e.eventDate && date.type==='text')return fail('validation','Use MM/DD/YYYY or choose a valid date from the calendar.','eventDate');
        parseEventWindow(e);
        if(e.eventDate<today())return fail('past_date','Please choose today or a future date.','eventDate');
        parseEventLocation(e);
      }
      if(n===3)parseEventAttendance(e);
      if(n===4)quoteChoices(offeredCoverage(e,autoCoverage),choices);
    } catch (err) {
      return fail('validation',err instanceof Error && !err.message.includes(' at ')?err.message:'Please check the details on this step.',eventControl(n,e));
    }
    if(n!==5)return true;
    if(!val('firstName'))return fail('validation','Enter your first name.','firstName');
    if(!val('lastName'))return fail('validation','Enter your last name.','lastName');
    if(!validIntakeEmail(val('email')) || !field('email').validity.valid)
      return fail('validation','Enter your full email address, including the domain.','email');
    const method=val('preferredContactMethod');
    if(method!=='text' && method!=='email')
      return fail('validation','Choose Text or Email so we can reach you.','preferredContactMethod');
    const phone=val('phone');
    if(method==='text' && !phone)return fail('validation','Enter a phone number so we can text you.','phone');
    if(phone && !validIntakePhone(phone))
      return fail('validation','Please check the phone number, including the area code.','phone');
    if(isQuestion()&&!val('specialRequests'))return fail('validation','Enter your question.','specialRequests');
    if(!field('consent').checked)return fail('consent','Please agree to be contacted so we can respond.','consent');
    const invalid=form.querySelector<HTMLInputElement>('input:invalid, select:invalid, textarea:invalid');
    if(invalid)return fail('validation','Please review the highlighted field.',invalid.name as Control);
    return true;
  }
  function present() {
    const e=read(),full=e.locationMode==='full_address', several=fullServiceCount(e.services)>1;
    const general=isQuestion(),phone=val('preferredContactMethod')==='text';
    q('[data-quote]').hidden=general;
    for(const f of form.querySelectorAll<HTMLInputElement>('[data-quote] input,[data-quote] select')) f.disabled=general;
    q('[data-street]').hidden=q('[data-state]').hidden=!full;
    field('street').disabled=field('state').disabled=general||!full;
    field('street').required=field('state').required=!general&&full;
    field('endTime').disabled=field('startTime').disabled=general||e.timeUnsure;
    q('[data-duration]').textContent=durationText(e,!autoCoverage);
    const count=field('children');
    const unknown=e.countMode==='unsure';
    if(unknown)count.value='';
    count.disabled=general||unknown;
    count.required=!count.disabled;
    q('[data-count]').hidden=unknown;
    if(!autoCoverage) {
      const staffing=several && e.allServices==='yes';
      q('[data-mix]').hidden=!several;
      q('[data-staffing]').hidden=!staffing;
      // Native posts need one canonical value per group even when that question is hidden.
      if(!several)q<HTMLInputElement>('[name=allServices][value=yes]').checked=true;
      if(!staffing||!val('staffingModel'))q<HTMLInputElement>('[name=staffingModel][value=multi_skill]').checked=true;
      field('allServices').required=several;
      field('staffingModel').required=staffing;
    }
    field('phone').required=phone;
    q('[data-phone]').textContent=phone?'Phone number':'Phone number (optional)';
    field('specialRequests').required=general;
    q('[data-notes]').textContent=general?'Your question':'Anything else? (optional)';
    q('[data-disclaimer]').hidden=general;
    if(!demo) submit.textContent=general?'Send my question':'Request my custom quote';
    if(!planner) {
      let complete=false;
      if(!general)try {
        parseEventV2(e); complete=true;
      } catch { /* Cards appear after all inputs validate. */ }
      panels[3].hidden=!complete;
      if(complete)cards(e);
    }
  }
  function checkedChoices() {
    return Array.from(form.querySelectorAll<HTMLInputElement>('[name=coverageChoice]:checked'),control=>control.value);
  }
  function cards(e:EventV2) {
    coverage(panels[3],e,choices,missingLocation,autoCoverage);
    choices=checkedChoices();
  }
  function show(n:number,focus=true) {
    step=n;feedback.clear();
    q('[data-stage]').textContent='Step '+n+' of 5';
    const tabs=form.querySelectorAll<HTMLElement>('ol li');
    tabs.forEach((tab,i)=>{
      tab.toggleAttribute('data-done',i+1<n);
      if(i+1===n)tab.setAttribute('aria-current','step');else tab.removeAttribute('aria-current');
    });
    q('[data-stage-title]').textContent=tabs[n-1].textContent;
    panels.forEach((p,i)=>p.hidden=n!==i+1);
    q('[data-back]').hidden=n===1;
    q('[data-next]').hidden=n===5;submit.hidden=n!==5;
    if(n===2) q('[data-location-slot]').append(place);
    const e=read();
    if(n===4)cards(e);
    if(n===5) {
      const label=q<HTMLSelectElement>('[name=eventType]').selectedOptions[0]?.textContent||'Event';
      summary(q('[data-summary]'),e,choices,label,missingLocation);
      if(missingLocation)q('[data-reentry]').append(place);
      if(!demo)widget.show();
    }
    if(focus){
      form.style.minHeight='';
      panels[n-1].querySelector('h2')?.focus({preventScroll:true});
      form.scrollIntoView({block:'start',behavior:'instant'});
    }
    state?.save(step,e,choices);
    funnel?.step(n,canReport());
  }
  function forward() {
    if(busy||step>=5||!validate(step))return;
    if(step===2)missingLocation=false;
    show(step+1);
  }
  if(planner) {
    q('[data-next]').addEventListener('click',forward);
    q('[data-back]').addEventListener('click',()=>{if(!busy&&step>1)show(step-1)});
    q('[data-summary]').addEventListener('click',ev=>{
      const n=Number((ev.target as HTMLElement).closest('button')?.dataset.edit);
      if(n>=1&&n<=4&&!busy)show(n);
    });
  }else{
    let started=false;
    for(const name of ['input','click']) form.addEventListener(name,e=>{
      if(!started&&e.isTrusted&&!isQuestion()){
        started=true;
        window.hflaMeasure?.event(route==='HIRE_FACE_PAINTER'?'hire_face_painter_form_start':route==='PACKAGES'?'packages_form_start':'quote_form_start');
      }
    });
  }
  // Text fields can dispatch change on blur between pointer-down and click.
  // Rebuilding the same cards then removes the very option the customer tapped.
  const processedInput=new WeakMap<EventTarget,string>();
  const capacityFields=new Set(['services','startTime','endTime','timeUnsure','countMode','children','inquiryType']);
  const changed=(event:Event)=>{
    if(busy||finished)return;
    const el=event.target as HTMLInputElement;
    if(!el.name||el.name==='cf-turnstile-response')return;
    const value=el.type==='checkbox'||el.type==='radio'?String(el.checked):el.value;
    if(event.type==='input')processedInput.set(el,value);
    else {
      const alreadyHandled=processedInput.get(el)===value;
      processedInput.delete(el);
      if(alreadyHandled)return;
    }
    feedback.clear();
    if(el.name==='coverageChoice'){choices=checkedChoices();state?.save(step,read(),choices);return}
    if(el.name==='services'&&el.checked){
      for(const opt of form.querySelectorAll<HTMLInputElement>('input[name=services]')){
        if(el!==opt&&(el.value==='not-sure'||opt.value==='not-sure'))opt.checked=false;
      }
    }
    if(capacityFields.has(el.name) ||
       (!autoCoverage && el.closest('[data-panel="1"],[data-panel="2"],[data-panel="3"]'))){
      choices=[];q('[data-options]').replaceChildren();
    }
    if(el.name==='locationMode'&&el.value==='zip_only')field('street').value='';
    if(el.name==='services'){
      for(const radio of form.querySelectorAll<HTMLInputElement>('[data-mix] input'))radio.checked=radio.defaultChecked;
    }
    if(!el.closest('[data-panel="5"]') || ['preferredContactMethod','locationMode'].includes(el.name))present();
    state?.save(step,read(),choices);
  };
  form.addEventListener('input',changed);
  form.addEventListener('change',changed);
  form.addEventListener('reset',ev=>{if(busy&&!finished)ev.preventDefault()});
  form.addEventListener('submit',async ev=>{
    ev.preventDefault();
    if(busy||finished||val('honeypot'))return;
    if(planner&&step<5){forward();return}
    // Recheck prior stages after Back, restored drafts and midnight rollover.
    if(!isQuestion())for(let i=1;i<5;i++){if(!validate(i))return}
    if(!validate(5))return;
    const general=isQuestion();
    const token=widget.token();
    if(!token&&!demo) {
      fail('turnstile','Please complete the security check before sending. If unavailable, try again or use the contact options.');
      widget.show();return;
    }
    const done=(message:string,guard?:ReturnType<typeof lock>)=>{
      const unsent=guard?.changes()??[];
      finished=true;feedback.clear();state?.clear();attempt.complete();
      form.reset();q('[data-inner]').hidden=true;
      const ok=q('[data-success]');ok.hidden=false;ok.textContent=message;
      showUnsent(ok,unsent);
      const details=form.closest('details');
      if(details)details.open=true;
      // Collapsing the form can leave focus on a receipt above the viewport,
      // especially on WebKit. Reveal it once, without a resize/scroll handler.
      ok.focus({preventScroll:true});
      ok.scrollIntoView({block:'center',behavior:'instant'});
    };
    if(demo){done('Preview complete. Your selections passed local validation. No request was sent.');return}
    busy=true;
    const guard=lock();
    let cancelled=false,versionDialog=false;
    feedback.clear();
    submission=general?undefined:measurementSnapshot();
    try{
      const payload:Record<string,unknown>={
        intakeVersion:'2',inquiryType:general?'general':'quote',source_page:location.pathname,
        firstName:val('firstName'),lastName:val('lastName'),email:val('email'),phone:val('phone'),
        preferredContactMethod:val('preferredContactMethod'),specialRequests:val('specialRequests'),consent:true,honeypot:'',
        ...(autoCoverage && !general ? {quotePolicy: CAPACITY_POLICY.version} : {}),
        ...(!general?{...parseEventV2(read()),
          ...(choices.length>1?{coverageChoices:choices}:{coverageChoice:choices[0]}),
          gallerySlugs:state?.gallerySlugs||[]}:{}),
      };
      const unchanged=()=>guard.changes().length===0;
      const key=await attempt.key(payload,unchanged);
      if(!key){
        cancelled=true;
        return;
      }
      if(!unchanged())throw new AttemptChanged();
      payload.quoteRequestIdempotencyKey=key;
      payload['cf-turnstile-response']=token;
      if(!general)try{
        const measurement=currentMeasurement(submission);
        if(measurement)Object.assign(payload,measurement.landingPaths(),{wave4:submission});
      }catch{/* An unavailable measurement layer must not block intake. */}
      const { response, versionChanged } = await submitOutcomeMeasurementBrowserRoute({routeId:route,basePayload:payload,fetchImpl:submitWithTimeout});
      if (versionChanged) {versionDialog=true;return}
      const result=await response.json().catch(()=>null);
      if(response.status===200&&!response.redirected&&validReceipt(result)) {
        const match=general?undefined:prepareAdsMatch(payload.wave4,result,payload.email,payload.phone);
        done(general?'Your question was received. Thank you!':'Your request was received. We’ll confirm availability in your custom quote. Your date is not reserved yet.',guard);
        if(!general)try {
          const measurement=currentMeasurement(payload.wave4);
          funnel?.complete(result,!!measurement);
          if(measurement){
            const event=planner?'hfla_quote_submit':route==='HIRE_FACE_PAINTER'?'hire_face_painter_form_submit':'generate_lead';
            void measurement.finish(route,result,event,payload.wave4,match).catch(()=>false);
          }
        } catch { /* The receipt remains authoritative. */ }
        return;
      }
      if(response.status===409){
        const unverified=result?.error==='check_request';
        attempt.conflict(unverified);
        fail('validation',unverified
          ? 'We couldn’t confirm this request here. Retry from the original tab or contact us to check before sending again. Only start a separate request for a different inquiry.'
          : 'These details don’t match the earlier request. Check the original answers or contact us. Only start a new request for a separate inquiry.');
        return;
      }
      const reason=response.headers.get('cf-mitigated')==='challenge'?'edge_challenge':
        response.status===429?'rate_limit':(result?.error==='verification_required'||result?.error==='verification_unavailable')?'turnstile':
        response.status===400||response.status===422?'validation':response.ok?'invalid_receipt':'server';
      fail(reason,reason==='turnstile'?'Please repeat the security check and try again.':
        reason==='validation'?'Check the event details and contact fields, then try again.':'We couldn’t confirm receipt. Please retry or contact us.',
        undefined,reason==='turnstile'||reason==='edge_challenge');
    }catch(err){
      if(err instanceof AttemptChanged){
        fail('validation',guard.changes().length
          ? 'Your answers changed before sending. Nothing was sent this time. Review your answers and try again.'
          : 'The earlier request changed or expired. Nothing was sent this time. Review your answers and try again.');
        return;
      }
      if(!finished)fail(err instanceof DOMException&&['TimeoutError','AbortError'].includes(err.name)?'timeout':'network',
        'Connection interrupted. Your answers are still here. Please try again.');
    }finally{
      submission=undefined;busy=false;guard.release();
      if(!finished){
        widget.reset();
        if(!versionDialog){
          const details=form.closest('details');
          if(details)details.open=true;
          const target=cancelled?submit:q('[data-error]');
          if(!cancelled)target.tabIndex=-1;
          target.focus({preventScroll:true});
          target.scrollIntoView({block:'center',behavior:'instant'});
        }
      }
    }
  });
  form.noValidate=true;
  present();
  if(planner){
    if(step>1)try {
      parseEventServices(read());
      if(step>2) {
        parseEventWindow(read());
        if(read().eventDate<today())step=2;
      }
      if(step>3)parseEventAttendance(read());
      if(step===5) {
        // Revisit the menu instead of silently discarding stale alternatives.
        try {choices=quoteChoices(offeredCoverage(read(),autoCoverage),choices)}
        catch {step=4;choices=[]}
      }
    }catch{step=1;choices=[];missingLocation=false}
    if(step<3)missingLocation=false;
    show(step,false);
    // Preserve the initial footprint through hydration. Clear on explicit step navigation.
    form.style.visibility='';
  }else if(!demo){
    const details=form.closest('details');
    if(details)details.addEventListener('toggle',()=>{if(details.open)widget.show()});
    if(!details||details.open)widget.show();
  }
  if(demo)q('[data-challenge]').textContent='Local walkthrough only. No verification token or delivery is required.';
}
