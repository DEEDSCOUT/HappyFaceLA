import {parseEventWindow, projectEventV2, fullServiceCount, type EventV2, type Projection} from '../../lib/forms/event-v2.ts';
import {eventDuration} from '../../lib/forms/event-window.ts';

export const serviceNames: Record<string,string> = {
  'face-painting':'Face painting','balloon-twisting':'Balloon twisting','glitter-tattoos':'Glitter tattoos',
  'face-gems':'Face gems','henna':'Henna','not-sure':'Help me choose',
};
function clock(t:string) {
  if (!t) return 'TBD';
  const h = Number(t.slice(0,2));
  return (h % 12 || 12) + t.slice(2) + (h>=12?' PM':' AM');
}
function plural(n:number,word:string,many=word+'s') {return n+' '+(n===1?word:many)}
function period(minutes:number) {
  const h = Math.floor(minutes/60), m=minutes%60;
  return [h?plural(h,'hr'):'',m?m+' min':''].filter(Boolean).join(' ');
}
function when(e:EventV2) {
  if (e.timeUnsure) return 'Timing to be confirmed';
  return clock(e.startTime)+' – '+clock(e.endTime)+' PT';
}
export function durationText(raw:unknown,offerExtension=true) {
  try {
    const duration=eventDuration(parseEventWindow(raw));
    const {requestedMinutes:m,bookingMinutes:b}=duration;
    if (!m) return 'We’ll help set the service window. No duration assumed.';
    const prefix=period(m)+' requested. ';
    if (!b) return prefix+'We’ll review this time window with you.';
    if (m<90) return prefix+'There’s a 90-minute minimum booking per artist. Your requested end time stays the same'+(offerExtension?' unless you choose an extension.':'.');
    if (b>m) return prefix+'Booking time is '+period(b)+' per artist in 30-minute increments. Your service end time stays the same.';
    return prefix+'Setup happens before the start and cleanup follows the end.';
  } catch {return 'Enter your start and end in Pacific time on the same day.'}
}
const heading=(id:string,p:Projection)=> id==='recommended' ? 'Recommended — Serve everyone'
  : id==='limited'?'One artist — Keep staffing simple'
  : id==='flexible' ? ((p.requestedMinutes??0)<90?'Use the full 90-minute minimum':'Flexible end — Fewer artists')
  : 'Let’s work out the details';
function optionLabel(op:Projection['options'][number],e:EventV2) {
  if(!op.artists||!op.minutes) return 'Custom staffing review';
  const stations=fullServiceCount(e.services);
  const suffix=e.staffingModel==='dedicated_stations' && stations>1?' · '+op.artists/stations+' per station':'';
  return plural(op.artists,'artist')+' × '+period(op.minutes)+' · until '+clock(op.endTime||'')+suffix;
}
function tag<K extends keyof HTMLElementTagNameMap>(name:K,value:string) {
  const el=document.createElement(name); el.textContent=value;return el;
}
// Use the service window, never the rounded booking minimum, to decide if more help is needed.
// Other intake routes still support explicit station preferences and the full set of options.
export function availableCoverage(e:EventV2,autoCoverage:boolean):Projection {
  const p=projectEventV2(e);
  const fits=autoCoverage && p.childrenPerArtist!==null && e.children!==null &&
    e.children<=p.childrenPerArtist && p.options.some(op=>op.id==='recommended' && op.artists===1);
  return fits ? {...p,options:p.options.filter(op=>op.id==='recommended')} : p;
}
export function coverage(panel:HTMLElement,e:EventV2,choice:string,missingLocation:boolean,autoCoverage:boolean) {
  const p=availableCoverage(e,autoCoverage);
  const title=panel.querySelector('[data-coverage-title]');
  if(title)title.textContent=autoCoverage && p.options.length===1 ? 'Your coverage' : 'Choose your coverage';
  const assumption=autoCoverage && !p.reviewReason && fullServiceCount(e.services)>1
    ? ' This estimate allows each child to try all selected activities with the same artist.' : '';
  const time = when(e);
  panel.querySelector('[data-request]')!.textContent = (e.children?plural(e.children,'child','children')+' · ':'')+
    time+'. '+durationText(e,!autoCoverage || p.options.some(op=>op.id==='flexible'))+assumption+(missingLocation?' Please re-enter your location at review.':'');
  const options=panel.querySelector('[data-options]')!;
  options.replaceChildren();
  for (const op of p.options) {
    const card = document.createElement('label');
    card.className='iv-card';
    const radio=document.createElement('input');
    radio.type='radio';radio.name='coverageChoice';radio.value=op.id;radio.required=true;
    radio.checked=choice===op.id || p.options.length===1;
    const body=tag('span',autoCoverage && op.id==='recommended' && op.artists===1
      ? 'One artist can cover your group' : heading(op.id,p));
    body.append(tag('strong',optionLabel(op,e)));
    let detail='We’ll plan the right team with you before confirming a schedule.';
    if(op.capacity && e.children) {
      detail = op.id==='limited'
        ? 'Room for about '+op.capacity+' of '+e.children+' children. Some children may miss out.'
        : 'Planned for '+plural(e.children,'child','children')+'.';
      if (op.id==='flexible') detail+=' Only choose this if you can extend past '+clock(e.endTime)+'.';
      else if(!(autoCoverage && p.options.length===1) && p.bookingMinutes && op.minutes && p.bookingMinutes>op.minutes) detail+=' Book '+period(p.bookingMinutes)+' per artist for this shorter service window.';
    } else if(p.reviewReason==='large_event') detail='We’ll plan stations and timing for your full group of '+e.children+'.';
    body.append(tag('small',detail));card.append(radio,body);options.append(card);
  }
}
export function summary(dl:HTMLElement,e:EventV2,choice:string,eventLabel:string,missingLocation:boolean) {
  dl.replaceChildren();
  const row=(i:number,title:string,text:string)=>{
    const wrap=tag('div',''), button=tag('button','Edit');
    button.type='button';button.dataset.edit=String(i);
    button.setAttribute('aria-label','Edit '+title.toLowerCase());
    wrap.append(tag('dt',title),tag('dd',text),button);dl.append(wrap);
  };
  row(1,'Event',eventLabel+' · '+e.services.map(k=>serviceNames[k]).join(', '));
  row(2,'Time',new Date(e.eventDate+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})+' · '+when(e));
  row(2,'Place',missingLocation?'Re-enter below for privacy':[e.venueName,e.street,e.city,e.state,e.zip].filter(Boolean).join(', '));
  row(3,'Guests',e.children?(e.countMode==='approximate'?'About ':'')+plural(e.children,'child','children'):'Count to be confirmed');
  const p=projectEventV2(e),op=p.options.find(o=>o.id===choice);
  if(op)row(4,'Coverage',heading(op.id,p)+' · '+optionLabel(op,e)+
    (op.id==='limited'?' · up to '+op.capacity+' children':'')+
    (p.bookingMinutes&&op.minutes&&op.minutes<p.bookingMinutes?' · '+period(p.bookingMinutes)+' minimum booking':''));
}
