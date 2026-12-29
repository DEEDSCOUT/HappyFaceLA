import type { EventV2 } from '../../lib/forms/event-v2.ts';
import { SERVICE_CHOICES } from '../../lib/booking/capacity-policy.ts';
type Catalog=Record<string,[string,string]>;
const slot='hflaPlannerV2';
export function draft(form:HTMLFormElement) {
  const catalog=JSON.parse(form.dataset.lookbook||'{}') as Catalog;
  const known=(value:unknown):value is string=>typeof value==='string' && Object.hasOwn(catalog,value);
  const tags=(raw:unknown)=>Array.isArray(raw) ? Array.from(new Set(raw.filter(known))).slice(0,6):[];
  const params=new URLSearchParams(location.search);
  const fresh=performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming|undefined;
  const prefill=['service','public_look_slug','design_style','inspirations','inspiration_board'].some(k=>params.has(k));
  function stored(key:string) {
    try {return JSON.parse(sessionStorage.getItem(key)||'null')}catch{return null}
  }
  const data=stored(slot);
  const saved=(!prefill || fresh?.type==='reload' || fresh?.type==='back_forward') &&
    data && Date.now()>=data.at && Date.now()-data.at<1800000 && Number.isInteger(data.step) && data.step>=1 && data.step<=5 ? data : null;
  const board=stored('hflaLookbookBoard');
  const boardSlugs=Array.isArray(board)&&params.get('inspiration_board')==='1' ? board.map(row=>row?.publicLookSlug||row?.slug):[];
  const gallerySlugs=tags(saved?saved.gallerySlugs:[params.get('public_look_slug'),...(params.get('inspirations')||'').split(','),...boardSlugs]);
  const freshServices=[params.get('service'),...gallerySlugs.map(k=>catalog[k][0])];
  const services=SERVICE_CHOICES.filter(k=>Array.isArray(saved?.services)?saved.services.includes(k):freshServices.includes(k));
  for(const field of form.querySelectorAll<HTMLInputElement>('input[name="services"]'))field.checked=services.some(k=>k===field.value);
  if (saved) {
    for (const name of ['eventType','eventDate','startTime','endTime','children']) {
      const field=form.querySelector<HTMLInputElement|HTMLSelectElement>('[name="'+name+'"]')!;
      field.value=typeof saved[name]==='string'||typeof saved[name]==='number'?String(saved[name]):'';
    }
    for(const radio of form.querySelectorAll<HTMLInputElement>('[name=locationMode],[name=countMode],[name=allServices],[name=staffingModel]')){
      radio.checked=radio.value===saved[radio.name];
    }
    form.querySelector<HTMLInputElement>('[name=timeUnsure]')!.checked=saved.timeUnsure===true;
  }
  const banner=form.querySelector<HTMLElement>('[data-inspiration]')!;
  if(gallerySlugs.length || prefill && services.length) {
    banner.hidden=false;
    banner.textContent=gallerySlugs.length?'Gallery inspiration · '+gallerySlugs.map(s=>catalog[s][1]).join(' • '):'From your gallery selection · You can change the services below.';
  }
  // Revisit coverage when a pre-update draft was based on different participation or stations.
  const changedPlan=saved && form.hasAttribute('data-auto-coverage') &&
    (saved.allServices!=='yes'||saved.staffingModel!=='multi_skill');
  // Old drafts contain a scalar. Keep only menu IDs and never echo arbitrary storage.
  const raw:unknown[]=Array.isArray(saved?.choice)?saved.choice:[saved?.choice];
  const choices=['recommended','limited','flexible','manual'].filter(id=>raw.includes(id));
  const stale=changedPlan || choices.length!==raw.length;
  return {
    gallerySlugs,
    step: saved && stale?Math.min(saved.step,4):saved?.step??1, choices: stale?[]:choices,
    // Explicit non-contact field list. Never persist free text, city, ZIP, place,
    // street, challenges, contact information, questions or form serialization.
    save(step:number,e:EventV2,choices:string[]) {
      const choice=choices.length===1?choices[0]:choices;
      const {eventType,eventDate,startTime,endTime,timeUnsure,locationMode,countMode,children,allServices,staffingModel,services}=e;
      try {sessionStorage.setItem(slot,JSON.stringify({at:Date.now(),step,eventType,eventDate,startTime,endTime,timeUnsure,
        locationMode,countMode,children,allServices,staffingModel,services,gallerySlugs,choice}))}catch { /* form stays in memory */ }
    },
    clear(){try {sessionStorage.removeItem(slot)}catch{ /* no draft */ }},
  };
}
