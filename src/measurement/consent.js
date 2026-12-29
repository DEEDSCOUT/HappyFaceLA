// @ts-check
// Inline first-party consent runs before application scripts. No destination is bundled.
(() => {
  "use strict";
  const w = window, d = document;
  const day = 86400000, ttl = 30 * day, choiceTTL = 180 * day;
  /** @type {(keyof HflaConsent)[]} */
  const options = ["ad_storage","analytics_storage","ad_user_data","ad_personalization"];
  const pref = "hfla_measurement_preference_v4", touches = "hfla_evidence_v4";
  /** @type {("sessionStorage"|"localStorage")[]} */
  const areas = ["sessionStorage","localStorage"];
  /** @param {unknown} value @returns {Record<string,unknown>} */
  function fields(value) {
    return value && typeof value==="object" && !Array.isArray(value)
      ? /** @type {Record<string,unknown>} */ (value) : {};
  }
  /** @param {string} key @param {typeof areas[number]} [area] @returns {unknown} */
  function read(key,area="localStorage") {
    try { return JSON.parse(w[area].getItem(key) ?? "null"); } catch { return null; }
  }
  /** @param {string} key @param {unknown} value @param {typeof areas[number]} [area] */
  function write(key,value,area="localStorage") {
    try { w[area].setItem(key,JSON.stringify(value)); return true; } catch { return false; }
  }
  /** @param {string} key @param {typeof areas[number]} [area] */
  function remove(key,area="localStorage") {
    try { w[area].removeItem(key); } catch { /* Storage unavailable. */ }
  }
  /** @param {unknown} input @returns {HflaConsent} */
  function permitted(input) {
    const raw = fields(input);
    /** @param {keyof HflaConsent} key */
    const state = key => raw[key]==="granted" ? "granted" : "denied";
    return {ad_storage:state("ad_storage"),analytics_storage:state("analytics_storage"),
      ad_user_data:state("ad_user_data"),ad_personalization:state("ad_personalization")};
  }
  const denied = Object.freeze(permitted(null));
  /** @param {unknown} at @param {number} age @returns {at is number} */
  const usable = (at,age) => typeof at==="number" && Number.isSafeInteger(at) && at<=Date.now() && Date.now()-at<age;
  const gpc=()=>/** @type {Navigator & {globalPrivacyControl?:boolean}} */(w.navigator)?.globalPrivacyControl===true;
  function savedChoice() {
    const {at,consent}=fields(read(pref)), raw=fields(consent);
    if(!usable(at,choiceTTL) || options.some(k=>raw[k]!=="denied" && raw[k]!=="granted"))return null;
    if(gpc() && options.some(k=>raw[k]==="granted"))return null;
    return {at,consent:permitted(raw)};
  }
  /** @type {ReturnType<typeof savedChoice>} */
  let selected=null;
  let consent=denied;
  const analytics = () => consent.analytics_storage==="granted";
  const ads = () => consent.ad_storage==="granted" && consent.ad_user_data==="granted";
  const initial = new URL(w.location.href);
  /** @param {string} path */
  const restricted = path => /(?:booking-confirmed|checkout|payment|receipt|\/api(?:\/|$)|%)/i.test(path);
  const sensitive = restricted(initial.pathname);
  const mode = /** @type {HTMLScriptElement|null} */(d.currentScript)?.dataset.cpfMode;
  const trusted = mode==="capture" ? /^https:\/\/[0-9a-f]{8}\.hfla-staging-preview\.pages\.dev$/.test(initial.origin)
    : ["https://happyfacesla.com","https://www.happyfacesla.com"].includes(initial.origin);
  const allowedPage=()=>trusted && !sensitive && w.location.origin===initial.origin && !restricted(w.location.pathname);
  // A delayed load must pass the same route check as a synchronous signal.
  const adapter = mode==="capture" || mode==="production" ? createGoogleAdapter(allowedPage,stop,campaign) : undefined;
  // Remove identifiers from links/referrers before allowing a remote library.
  // Keep functional planner parameters, including service selection.
  const sanitized = new URL(initial);
  for (const key of [...sanitized.searchParams.keys()]) {
    if (/^(?:utm_|gad_|gclid$|[gw]braid$|fbclid$|msclkid$|email|phone|name|child|dob|payment|session_id|client_secret)/i.test(key)
      || /(?:^|_)(?:name|email|phone|address|dob|secret|token)(?:_|$)/i.test(key))
      sanitized.searchParams.delete(key);
  }
  if (!sensitive && initial.href!==sanitized.href) {
    try { w.history.replaceState(w.history.state,"",sanitized.pathname+sanitized.search+sanitized.hash); }
    catch { /* Never fall back to forwarding the original URL. */ }
  }
  /** @type {Set<HflaAction>} */
  const events = new Set(["hfla_quote_start","quote_form_start","hire_face_painter_form_start",
    "packages_form_start","phone_click","sms_click","instagram_click","package_click",
    "hfla_gallery_to_wizard","hfla_gallery_view","hfla_gallery_filter","hfla_gallery_inspiration_select",
    "hfla_gallery_image_open","pricing_view","testimonial_form_submit"]);
  /** @type {Set<HflaConversion>} */
  const accepted = new Set(["hfla_quote_submit","generate_lead","hire_face_painter_form_submit"]);
  const utm = /^utm_(source|medium|campaign|term|content|id|source_platform|creative_format|marketing_tactic)$/;
  const gad = /^gad_[a-z][a-z0-9_]{0,39}$/;
  const click = /^(gclid|gbraid|wbraid)$/;
  const personal = /(?:^|[._~ -])(?:e?mail|phone|mobile|address|name|child|dob|card|payment|secret|password|token|stripe)(?:$|[._~ -])/i;
  /** @param {string} key @param {unknown} val @returns {val is string} */
  const validParam = (key,val) => {
    if(typeof val!=="string" || personal.test(val) || personal.test(key))return false;
    if(utm.test(key))return analytics() && /^[a-z0-9][a-z0-9._~ -]{0,255}$/i.test(val) && !/(?:\d[ .-]*){10,}/.test(val);
    return ads() && (click.test(key)||gad.test(key)) && /^[a-z0-9._~-]{1,256}$/i.test(val);
  };
  // Only consented, age-bounded, single-touch fields may cross pages. Do not
  // merge unrelated campaign values or append identifiers to planner links.
  /** @param {unknown} input */
  const cleanTouch = input => {
    const raw=fields(input);
    if(!usable(raw.at,ttl))return null;
    /** @type {Record<string,string>} */
    const params={};let aggregateKeys=0;
    for(const [k,v] of Object.entries(fields(raw.params))){
      if(!validParam(k,v) || (gad.test(k) && ++aggregateKeys>16))continue;
      params[k]=v;
    }
    return Object.keys(params).length?{at:raw.at,params}:null;
  };
  /** @typedef {Omit<HflaAttribution,"consent"> & {firstPath?:string, latestPath?:string}} TouchPair */
  // Store paths with the touch they belong to, separately from campaign values.
  // The template supplies public paths. Never store the raw URL, query or fragment.
  /** @param {unknown} path */
  function publicPath(path) {
    return analytics() && typeof path === "string" && path.length<=180 && !restricted(path)
      && /^\/(?:[a-z0-9-]+\/)*$/.test(path) && !/\d{10}/.test(path) ? path : undefined;
  }
  // Session scope for the aggregate campaign label. No click ID is copied here.
  const autoEntry = "hfla_auto_entry_v1";
  const sessionAge = 30*60*1000;
  /** @param {Record<string,string>} p */
  function recognizedVisit(p) {
    const ids=Object.keys(p).filter(key=>click.test(key));
    // A GCLID and GBRAID may arrive together on the same Google visit.
    // Never splice two visits, accept another braid combination or infer UTMs.
    const supported=ids.length===1 ||
      (ids.length===2 && ids.includes("gclid") && ids.includes("gbraid"));
    return p.gad_campaignid==="23901051766" && p.gad_source==="1" && supported &&
      ids.every(k=>/^[A-Za-z0-9_-]{8,256}$/.test(p[k])) &&
      Object.keys(p).length===ids.length+2;
  }
  const documentPath = /** @type {HTMLScriptElement|null} */(d.currentScript)?.dataset.pagePath;
  /** @type {TouchPair|null} */
  let memory=null;
  const readTouches=()=>{
    const raw=fields(analytics()||ads()?memory??read(touches):null);
    const first=cleanTouch(raw?.first),latest=cleanTouch(raw?.latest);
    if(!latest || (first && first.at>latest.at))return {first:null,latest:null};
    return {first:first||latest,latest,firstPath:publicPath(first?raw.firstPath:raw.latestPath),
      latestPath:publicPath(raw.latestPath)};
  };
  // Resolve once at tag initialization, after the durable choice and landing
  // capture. Never fill missing labels from a different click or an older visit.
  function campaign(){
    if(!analytics() || !ads() || gpc() || !allowedPage())return {};
    const {first,latest}=readTouches();
    if(!latest||!usable(latest.at,sessionAge))return {};
    // This is a campaign label, never an individual click match or an Ads
    // receipt. Never invent UTMs in the first-party lead or copy click values.
    if (recognizedVisit(latest.params) && read(autoEntry,"sessionStorage")===latest.at)
      return {utm_source:"google",utm_medium:"cpc",utm_campaign:"hfla_search_birthday_party_la"};
    const ids=[first,latest].flatMap(t=>Object.entries(t?.params??{}))
      .filter(([k])=>click.test(k)||gad.test(k));
    // Only short campaign labels reach the destination. Exclude private numbers,
    // embedded identifiers, URLs and free-form creative text.
    const creative=/^(?:ad|ads|adgroup|banner|brand|button|campaign|carousel|content|control|copy|creative|cta|desktop|display|footer|group|headline|hero|image|landing|link|logo|mobile|organic|paid|photo|promo|quote|search|social|test|text|top|variant|video|balloon|birthday|face|glitter|hfla|kids|la|painter|painting|party|[a-z]?)\d*$/i;
    return Object.fromEntries(Object.entries(latest?.params??{}).filter(([key,value])=>
      utm.test(key) && /^[a-z0-9][a-z0-9._ -]{0,99}$/i.test(value) &&
      !ids.some(([k,id])=>click.test(k) || id.length>=8
        ? value.toLowerCase().includes(id.toLowerCase()) : value.toLowerCase()===id.toLowerCase()) &&
      !/(?:\d[ ._-]*){10,}|\d{3}-\d{2}-\d{4}|(?:\d{1,3}\.){3}\d{1,3}/.test(value) &&
      (key!=='utm_content'||value.split(/[ ._-]+/).every(part=>creative.test(part)))));
  }
  /** @param {TouchPair} pair */
  const persist = pair => {
    memory=pair;
    if(pair.latest)write(touches,pair);
    else remove(touches);
  };
  // The entry URL is considered once. A later grant cannot resurrect data
  // discarded by an earlier refusal. Do not collect arbitrary query values.
  let captured=false;
  function capture() {
    const previous=readTouches();
    /** @type {Record<string,string>} */
    const values={};
    if(!captured && allowedPage()){
      for(const [k,v] of initial.searchParams){
        if(initial.searchParams.getAll(k).length===1&&validParam(k,v))values[k]=v;
      }
    }
    const next=cleanTouch({at:Date.now(),params:values});
    if (!captured && allowedPage() && analytics() && ads() && !gpc()) {
      const keys=[...initial.searchParams.keys()].filter(k=>/^(?:utm_|gad_|gclid$|[gw]braid$|fbclid$|msclkid$)/i.test(k));
      if (keys.length) {
        remove(autoEntry,"sessionStorage");
        // A duplicate, competing source or filtered label makes inference unsafe.
        if(next && recognizedVisit(next.params) && keys.length===Object.keys(next.params).length &&
            new Set(keys).size===keys.length && keys.every(k=>Object.hasOwn(next.params,k)))
          write(autoEntry,next.at,"sessionStorage");
      }
    }
    captured=true;
    const path=publicPath(documentPath);
    persist(next?{first:previous.first||next,latest:next,
      firstPath:previous.first ? previous.firstPath : path,latestPath:path}:previous);
  }
  function clearCookies() {
    // Remove only known first-party measurement cookies, never operational data.
    try {
      for(const c of d.cookie.split(";")){
        const name=c.split("=")[0].trim();
        if(!/^(?:_ga(?:_[a-z0-9_-]+)?|_gid|_gcl_[a-z0-9_]+|_clck|_clsk)$/i.test(name))continue;
        for(const domain of ["","; Domain="+w.location.hostname,"; Domain=happyfacesla.com"]){
          d.cookie=name+"=; Max-Age=0; Path=/; SameSite=Lax"+domain;
        }
      }
    }catch{}
  }
  function erase(){
    memory=null;
    remove(autoEntry,"sessionStorage");
    for(const area of areas){
      for(const k of [touches,"hfla_attribution","hfla_google_click_touch_v1","hflaWizardQuoteStartedV1","hfla_emitted_v4"])remove(k,area);
    }
    clearCookies();
  }
  // The host provides an inert adapter. Do not look it up before an eligible grant.
  /** @type {HflaMeasurementTransport | undefined} */
  let transport;
  let closed=false, busy=false;
  /** @type {number | undefined} */
  let expiryTimer;
  const emitted=new Set();
  // In-page observations only. A dispatch is a queue acknowledgement, never
  // proof of delivery. Do not persist, log or transmit these counters.
  const observed=new Set();
  const emptyCounts=()=>({acceptance:0,eligibility:0,permit:0,claim:0,dispatch:0});
  let counts=emptyCounts();
  // Ephemeral diagnostic log. Keep only sanitized categories in this document.
  /** @type {Readonly<HflaStep>[]} */
  const recentErrors=[];
  function plannerDiagnostics(){
    checkChoice();
    return Object.freeze(analytics() && allowedPage() && !gpc() ? recentErrors.slice() : []);
  }
  function diagnostics(){
    checkChoice();
    return Object.freeze(analytics()&&ads()&&allowedPage()&&!gpc()?{...counts}:emptyCounts());
  }
  /** @type {Set<AbortController>} */
  const inFlight=new Set();

  function stop(){
    const active=transport;
    transport=undefined;
    for(const attempt of inFlight)attempt.abort();
    inFlight.clear();
    if(!active)return;
    closed=true;
    try { active.stop(); } catch { /* Stay closed even if the host fails. */ }
  }
  function checkChoice(){
    if(!allowedPage())stop();
    if(!selected)return;
    // A storage event may still be queued in another tab.
    const current=savedChoice();
    if(!current || current.at!==selected.at || options.some(k=>consent[k]!==current.consent[k])){
      applyChoice(current);
    }
  }
  function scheduleExpiry(){
    w.clearTimeout(expiryTimer);
    if(!selected)return;
    // Reschedule in bounded increments so long TTLs do not overflow browser timers.
    expiryTimer=w.setTimeout(()=>{
      checkChoice();
      if(selected)scheduleExpiry();
    }, Math.min(day, Math.max(1,selected.at+choiceTTL-Date.now())));
  }
  function configure(){
    if(!selected || closed || busy || !analytics())return;
    if(!allowedPage()){stop();return;}
    const starting=!transport;
    busy=true;
    try {
      if(starting){
        const slot=mode==="capture"||mode==="production"
          ? {value:adapter,configurable:false,writable:false}
          : Object.getOwnPropertyDescriptor(w,"hflaMeasurementTransport");
        if(!slot)return; // A host may still install its inert bridge before DOM ready.
        if(slot.configurable || slot.writable || !("value" in slot)){closed=true;return;}
        const host=slot.value;
        if(!Object.isFrozen(host) || host?.version!==1 || typeof host.configure!=="function" ||
           typeof host.send!=="function" || typeof host.stop!=="function"){
          closed=true;
          return;
        }
        transport=host;
      }
      const active=transport;
      const policy=Object.freeze({defaults:denied,consent:Object.freeze({...consent}),
        expiresAt:selected.at+choiceTTL,redactAdsData:true,urlPassthrough:false,
        automaticPageViews:false,signals:false,personalization:false,enhancedConversions:false});
      if(active?.configure(policy)!==true){stop();return;}
    } catch { closed=true;stop();return; }
    finally { busy=false; }
    if(starting)emit({name:"page_view"});
  }
  /** @param {ReturnType<typeof savedChoice>} choice */
  function applyChoice(choice){
    const next=choice?.consent??denied;
    const reduction=options.some(k=>consent[k]==="granted"&&next[k]==="denied");
    consent=next;
    selected=choice;
    if(reduction || (!analytics()&&!ads())){
      stop();
      erase();
      emitted.clear();
      observed.clear();
      counts=emptyCounts();
      recentErrors.length=0;
    }
    if(choice)capture();
    else captured=true;
    scheduleExpiry();
    configure();
    syncControls();
  }
  /** @param {unknown} input */
  function update(input){
    if(gpc())input=denied;
    const choice={at:Date.now(),consent:permitted(input)};
    if(!write(pref,choice)){
      remove(pref);
      applyChoice(null);
      // No durable choice means no tracking. Don't cover the planner indefinitely.
      const panel=d.getElementById("hfla-choice");
      if(panel)panel.hidden=true;
      d.getElementById("hfla-manage")?.setAttribute?.("aria-expanded","false");
      return;
    }
    applyChoice(choice);
    d.getElementById("hfla-manage")?.focus?.({preventScroll:true});
  }
  function snapshot(){
    checkChoice();
    if(!allowedPage())return {consent:{...denied},first:null,latest:null};
    const pair=readTouches();
    if(ads()||analytics())persist(pair);
    return {consent:{...consent},first:pair.first,latest:pair.latest};
  }
  function landingPaths(){
    checkChoice();
    if(!allowedPage()||!analytics())return {};
    const pair=readTouches();
    return {...(pair.firstPath && {first_landing_page:pair.firstPath}),
      ...(pair.latestPath && {landing_page:pair.latestPath,submit_landing_page:pair.latestPath})};
  }
  function clickEvidence(){
    const params=ads()?readTouches().latest?.params:null;
    return params?.gclid||params?.gbraid||params?.wbraid ? 'google_marker' : 'unknown';
  }
  /** @param {HflaSignal} signal */
  function emit(signal){
    checkChoice();
    if(!analytics() || !transport || closed || busy || !allowedPage())return false;
    if(("lead_id" in signal || ("click_evidence" in signal && signal.click_evidence==="google_marker")) && !ads())return false;
    busy=true;
    try {
      if(transport.send(Object.freeze(signal))===true)return true;
    } catch { /* Never retry a handoff with an uncertain result. */ }
    finally { busy=false; }
    stop();
    return false;
  }
  /** @param {string} name @returns {name is HflaAction} */
  const isAction = name => /** @type {ReadonlySet<string>} */(events).has(name);
  /** @param {string} name @returns {name is HflaConversion} */
  const isConversion = name => /** @type {ReadonlySet<string>} */(accepted).has(name);
  /** @param {string} name */
  function event(name){
    return isAction(name) && emit({name});
  }
  /** @param {unknown} id @returns {id is string} */
  const leadId = id => typeof id==="string" && /^(?:lead_[0-9a-f]{28}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.test(id);
  /** @param {string} name @param {Record<string,unknown>} res */
  async function conversion(name,res){
    checkChoice();
    const id=res.lead_id, permit=res.conversion_permit;
    if(!isConversion(name)||!analytics()||!ads()||!selected||!allowedPage()||gpc()||
        res.ok!==true||res.persisted!==true||res.received!==true||
        res.duplicate!==false||
        !leadId(id)||res.leadId!==id||res.website_lead_id!==id)return false;
    const eligible=res.conversion_eligible===true;
    const issued=eligible&&typeof permit==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(permit);
    if(!observed.has(id)){
      observed.add(id);
      counts.acceptance++;
      if(eligible)counts.eligibility++;
      if(issued)counts.permit++;
    }
    if(!issued||!transport||closed||busy)return false;
    const list=read("hfla_emitted_v4");
    const recent=Array.isArray(list)?list.map(fields).filter(r=>usable(r.at,ttl)&&leadId(r.id)):[];
    if(emitted.has(id)||recent.some(r=>r.id===id))return false;
    // A loading or failed tag must not reserve the lead or consume the server permit.
    if(mode==="production" && adapter?.canHandoff()!==true){
      const choice=selected;
      if(!await adapter?.waitForLoad())return false;
      checkChoice();
      if(choice!==selected || adapter!==transport || !adapter.canHandoff() || emitted.has(id))return false;
    }
    // Local reservations are an optimization. Only the first committed server
    // transition may release a host signal, even if another tab lost its state.
    emitted.add(id);
    if(!write("hfla_emitted_v4",[...recent.slice(-99).map(({at,id})=>({at,id})),{at:Date.now(),id}]))return false;
    const choice=selected, active=transport, attempt=new AbortController();
    inFlight.add(attempt);
    const timeout=w.setTimeout(()=>attempt.abort(),8000);
    try {
      const reply=await w.fetch("/api/conversion-handoff",{
        method:"POST",mode:"same-origin",credentials:"omit",redirect:"error",
        // Preserve the same-origin header on WebKit without sending a path or query.
        cache:"no-store",referrerPolicy:"strict-origin",signal:attempt.signal,
        headers:{"content-type":"application/json"},
        body:JSON.stringify({lead_id:id,conversion_permit:permit})
      });
      if(reply.status!==200||reply.redirected)return false;
      const ack=fields(await reply.json());
      if(ack.ok!==true||ack.accepted!==true||ack.lead_id!==id||ack.conversion_stage!=="web-lead-received")return false;
      checkChoice();
      if(attempt.signal.aborted||active!==transport||choice!==selected)return false;
      counts.claim++;
      const dispatched=emit({name,lead_id:id,event_id:id,transaction_id:id,click_evidence:clickEvidence()});
      if(dispatched)counts.dispatch++;
      return dispatched;
    } finally {
      w.clearTimeout(timeout);
      inFlight.delete(attempt);
    }
  }
  /** @param {string} route @param {unknown} result @param {string} name */
  async function finish(route,result,name){
    try {
      const res=fields(result);
      return await conversion(name,res);
    } catch { return false; }
  }
  /** @param {HTMLElement} panel @param {keyof HflaConsent} key */
  const checkbox=(panel,key)=>/** @type {HTMLInputElement|null} */(panel.querySelector('[name="'+key+'"]'));
  function syncControls(){
    const panel=d.getElementById("hfla-choice");
    if(!panel)return;
    for(const key of options){
      const input=checkbox(panel,key);
      if(input)input.checked=consent[key]==="granted";
    }
    panel.hidden=!!selected;
    d.getElementById("hfla-manage")?.setAttribute?.("aria-expanded",String(!panel.hidden));
  }
  function controls(){
    const panel=d.getElementById("hfla-choice");
    if(!panel||!trusted)return;
    if(gpc()){
      const notice=d.getElementById("hfla-gpc");
      if(notice)notice.hidden=false;
      panel.querySelectorAll("input,[data-save],[data-accept]").forEach(el=>el.setAttribute("disabled",""));
    }
    syncControls();
    const open=d.querySelector("#hfla-manage");
    open?.addEventListener("click",()=>{
      syncControls();
      panel.hidden=false;
      open.setAttribute("aria-expanded","true");
      d.getElementById("hfla-title")?.focus();
    });
    panel.querySelector("[data-reject]")?.addEventListener("click",()=>update(denied));
    panel.querySelector("[data-accept]")?.addEventListener("click",()=>update(Object.fromEntries(options.map(k=>[k,"granted"]))));
    panel.querySelector("[data-save]")?.addEventListener("click",()=>update(Object.fromEntries(options.map(k=>[k,checkbox(panel,k)?.checked?"granted":"denied"]))));
    d.addEventListener("click",e=>{
      const name=e.target instanceof Element && e.target.closest("[data-track-event]")?.getAttribute("data-track-event");
      if(name)event(name);
    });
  }
  d.addEventListener("visibilitychange",checkChoice);
  w.addEventListener("storage",e=>{
    if(e.key===pref||e.key===null)applyChoice(savedChoice());
    if(e.key===touches)memory=null;
  });
  w.addEventListener("pageshow",e=>{if(e.persisted)applyChoice(savedChoice())});
  // Destroy unversioned attribution from the previous implementation.
  for(const area of areas)for(const k of ["hfla_attribution","hfla_google_click_touch_v1","hflaWizardQuoteStartedV1"])remove(k,area);
  const reasons = new Set(["validation","consent","past_date","turnstile","edge_challenge","rate_limit",
    "network","timeout","server","invalid_receipt","eligibility"]);
  const errorFields=new Set(["event","service","date","start","end","address","city","region","postal",
    "venue","count","participation","staffing","coverage","given","family","mail","method","mobile",
    "notes","permission","security","request","other"]);
  const verificationStates=new Set(["idle","loading","ready","expired","timed_out","failed","unsupported","unavailable","rejected"]);
  /** @param {HflaDiagnostic} name @param {HflaStep} detail */
  function planner(name,detail) {
    const step=detail?.planner_step, steps=detail?.planner_steps, viewport=detail?.viewport_group;
    if(!['hfla_planner_step','hfla_planner_error','hfla_planner_exit','hfla_planner_accepted'].includes(name)
      || ![4,8].includes(steps) || !Number.isInteger(step) || step<1 || step>steps
      || !['mobile','desktop'].includes(viewport))return false;
    checkChoice();
    if(!analytics()||!transport||sensitive)return false;
    const error_reason = detail.error_reason && reasons.has(detail.error_reason) ? detail.error_reason : 'validation';
    const safe=Object.freeze({planner_step:step,planner_steps:steps,viewport_group:viewport,
      ...(name==='hfla_planner_error' ? {step,error_reason,
        ...(detail.error_field && errorFields.has(detail.error_field) ? {error_field:detail.error_field} : {}),
        ...(detail.verification_state && verificationStates.has(detail.verification_state) ?
          {verification_state:detail.verification_state} : {})} : {}),
    });
    if(name==='hfla_planner_error'){
      if(recentErrors.length===16)recentErrors.shift();
      recentErrors.push(safe);
    }
    return emit({name,...safe,click_evidence:clickEvidence()});
  }
  w.hflaMeasure=Object.freeze({event,finish,snapshot,landingPaths,planner,diagnostics,plannerDiagnostics});
  const saved=savedChoice();
  if(saved)applyChoice(saved);else {erase();remove(pref);}
  d.addEventListener("DOMContentLoaded",()=>{
    controls();
    checkChoice();
    if(!transport)configure();
  },{once:true});
})();
