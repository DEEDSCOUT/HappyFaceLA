// @ts-check
// Inline first-party consent runs before application scripts. No destination is bundled.
(() => {
  "use strict";
  const w = window, d = document;
  const day = 86400000, ttl = 30 * day, choiceTTL = 180 * day;
  /** @type {(keyof HflaConsent)[]} */
  const options = ["ad_storage","analytics_storage","ad_user_data","ad_personalization"];
  const pref = "hfla_measurement_preference_v4", touches = "hfla_evidence_v4";
  const protectedCapture = /** @type {HTMLScriptElement|null} */(d.currentScript)?.dataset.captureProfile==="2";
  /** @type {("sessionStorage"|"localStorage")[]} */
  const areas = ["sessionStorage","localStorage"];
  /** @param {unknown} value @returns {Record<string,unknown>} */
  function fields(value) {
    return value && typeof value==="object" && !Array.isArray(value)
      ? /** @type {Record<string,unknown>} */ (value) : {};
  }
  /** @param {string} key @param {typeof areas[number]} [area] @returns {unknown} */
  function read(key,area="localStorage") {
    try {
      const value=w[area].getItem(key);
      return value===null || (key===touches && value.length>65536) ? null : JSON.parse(value);
    } catch { return null; }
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
  const grantedAll = Object.freeze(permitted(Object.fromEntries(options.map(k=>[k,"granted"]))));
  const mode = /** @type {HTMLScriptElement|null} */(d.currentScript)?.dataset.cpfMode;
  // A browser preference does not establish the jurisdiction or rule out a
  // Sec-GPC header. Both production profiles wait for the same origin.
  let policyReady=mode!=="production", california=false, gpcLatched=false;
  let failedPreference=false;
  /** @param {unknown} at @param {number} age @returns {at is number} */
  const usable = (at,age) => typeof at==="number" && Number.isSafeInteger(at) && at<=Date.now() && Date.now()-at<age;
  const gpc=()=>gpcLatched || /** @type {Navigator & {globalPrivacyControl?:boolean}} */(w.navigator)?.globalPrivacyControl===true;
  // Local only. An opaque generation distinguishes a rapid re-grant even if
  // a previous tab does not understand the numeric period and removes it.
  function generation(){
    try { return crypto.randomUUID(); } catch { return undefined; }
  }
  function savedChoice() {
    if(failedPreference)return null;
    const {at,consent,period=0,generation,defaultCalifornia}=fields(read(pref)), raw=fields(consent);
    if(defaultCalifornia===true && !california)return null;
    if(!usable(at,Number.MAX_SAFE_INTEGER) || typeof period!=="number" || !Number.isSafeInteger(period) || period<0 ||
        options.some(k=>raw[k]!=="denied" && raw[k]!=="granted"))return null;
    // Grants expire. A refusal survives expiry, including a denied purpose
    // inside a partial grant. Never treat it as a fresh default on a later visit.
    if(!usable(at,choiceTTL)){
      return options.some(k=>raw[k]==="denied") ? {at,period,consent:denied,generation:undefined} : null;
    }
    if(gpc() && options.some(k=>raw[k]==="granted"))return null;
    const bound=protectedCapture && typeof generation==="string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(generation);
    return {at,consent:permitted(raw),period,generation:bound?generation:undefined,
      ...(defaultCalifornia===true ? {defaultCalifornia:true} : {})};
  }
  /** @param {ReturnType<typeof savedChoice>} a @param {ReturnType<typeof savedChoice>} b */
  function sameChoice(a,b){
    return !!a && !!b && a.at===b.at && a.period===b.period && a.generation===b.generation &&
      options.every(k=>a.consent[k]===b.consent[k]);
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
  const campaignId = /** @type {HTMLScriptElement|null} */(d.currentScript)?.dataset.campaignId;
  const trusted = mode==="capture" ? /^https:\/\/[0-9a-f]{8}\.hfla-staging-preview\.pages\.dev$/.test(initial.origin)
    : ["https://happyfacesla.com","https://www.happyfacesla.com"].includes(initial.origin);
  /** @param {URL} url */
  const bounded=url=>url.href.length<=16384 && url.searchParams.size<=128;
  let cleanLocation=bounded(initial);
  const allowedPage=()=>cleanLocation && trusted && !initial.username && !initial.password && !sensitive &&
    w.location.origin===initial.origin && !restricted(w.location.pathname);
  // A delayed load must pass the same route check as a synchronous signal.
  let adapter = mode==="capture" || mode==="production" ? createGoogleAdapter(optionalAllowed,stop,campaign) : undefined;
  // Aliases can disqualify a visit. Only original canonical keys supply values.
  // A bare suffix like "braid" or "clid" can be a functional filter.
  // Recognize named markers and explicit vendor click-ID declarations.
  const clickName=/^(?:gclid|gbraid|wbraid|dclid|fbclid|ttclid|twclid|rdtclid|yclid|googleclid|aclid|srsltid|sccid|epik|lifatid|fbc|rdtcid|[a-z0-9]*(?:clkid|clickid))\d*$/;
  /** @param {string} key */
  function classifyKey(key) {
    let name=key.normalize("NFKC");
    for(let pass=0;pass<2 && name.includes("%");pass++){
      try { name=decodeURIComponent(name).normalize("NFKC"); } catch { break; }
    }
    // Malformed names veto attribution but their values are not click IDs.
    const invalid=/[%&;=?#\u0000-\u001f\u007f\ufffd\ud800-\udfff]/u.test(name);
    const parts=name.normalize("NFKD").replace(/\p{M}/gu,"")
      .replace(/([a-z0-9])([A-Z])/g,"$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g,"$1_$2")
      .toLowerCase().split(/[^a-z0-9]+/).filter(p=>p && !/^\d+$/.test(p))
      .flatMap(word=>{
        const joined=/^((?:first|submit|latest)?utm(?:sourceplatform|source|medium|platform))(.+)$/.exec(word);
        return joined && clickName.test(joined[2]) ? [joined[1],joined[2]] : [word];
      });
    /** @type {Set<keyof typeof paidChannels>} */
    const labels=new Set();
    let clickAt=Infinity, channelAt=Infinity;
    // Match contiguous path components, including intermediate selectors in
    // filters[utm][source][network]. Prefer the full source_platform name.
    // Bounded lookahead covers the longest known name split into letters.
    for(let start=0;start<parts.length;start++){
      let word="";
      /** @type {keyof typeof paidChannels | undefined} */
      let label;
      for(let i=start;i<parts.length && i<start+24;i++){
        word+=parts[i];
        const field=word.replace(/^(?:first|submit|latest)/,"");
        if(clickName.test(field))clickAt=Math.min(clickAt,i);
        if(/^utmsource\d*$/.test(field))label="utm_source";
        if(/^utmmedium\d*$/.test(field))label="utm_medium";
        if(/^(?:(?:utm)?sourceplatform|utmplatform)\d*$/.test(field))label="utm_source_platform";
        if(label)channelAt=Math.min(channelAt,i);
        if(word.length>24)break;
      }
      if(label)labels.add(label);
    }
    // All selectors can veto credit. Only the first declaration determines
    // the value's role: utm[source][gclid]=reddit is not a click ID echo.
    const marker=clickAt<Infinity;
    return {marker,identifier:clickAt<channelAt,labels,invalid,marked:invalid || marker || labels.size>0};
  }
  const paidChannels={
    utm_source:/^google$/i,
    utm_medium:/^(cpc|paid|paid_search|ppc|sem)$/i,
    utm_source_platform:/^google(?:[ _-]?ads)?$/i,
  };
  // Remove identifiers from links/referrers before allowing a remote library.
  // Keep functional planner parameters, including service selection.
  const sanitized = new URL(initial);
  /** @type {string[]} */
  const entryKeys=[];
  /** @type {string[]} */
  const entryClicks=[];
  // Never add a prior ID to a new touch. Keep these spellings in this document
  // solely to block echoes while the original storage row is being replaced.
  /** @type {Set<string>} */
  const priorClicks=new Set();
  // A source-first selector can be an ordinary campaign label even though
  // its nested click marker still requires protection in the visible URL.
  /** @type {Set<string>} */
  const priorMarkers=new Set();
  let withheld=false;
  for (const [key,value] of initial.searchParams) {
    if(!cleanLocation)break;
    const {marked,marker}=classifyKey(key);
    if(marker && value)entryClicks.push(value);
    const tracking=marked || /^(?:utm_|gad_)/i.test(key);
    if(tracking)entryKeys.push(key);
    if (tracking || /^(?:email|phone|name|child|dob|payment|session_id|client_secret)/i.test(key)
      || /(?:^|_)(?:name|email|phone|address|dob|secret|token)(?:_|$)/i.test(key))
      sanitized.searchParams.delete(key);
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
  // Check family and token validity independently of storage permission.
  // Consent can remove a field, but cannot make a competing visit valid.
  /** @param {unknown} value @returns {value is string} */
  function validClick(value){
    return typeof value==="string" && /^[a-z0-9._~-]{8,256}$/i.test(value) && !personal.test(value) &&
      !/^(?:redacted|google_marker|undefined|not_provided|placeholder|unknown)$/i.test(value);
  }
  // A source-first selector can contain plain language. Use the receiver's
  // stronger token check before suppressing copies of such a value.
  /** @param {string} value */
  function mixedIdentifier(value){
    for(let pass=0;pass<=3;pass++){
      value=value.normalize("NFKC").replace(/\+/g," ").trim();
      if(/^[a-z0-9._~-]{8,256}$/i.test(value) && /[a-z]/i.test(value) &&
          !/^[A-Z]?[a-z]+(?:[._~-][A-Z]?[a-z]+)*(?:[._~-]?\d{1,4})?$/.test(value)){
        const label=value.replace(/[._~-]?(?:19|20)\d{2}$/,"");
        return !/^[A-Z]+(?:[._~-][A-Z]+)*$/.test(label) &&
          /\d|[a-z][A-Z][a-z][A-Z]|[a-z][A-Z]{2,}[a-z]|^[A-Z]{4,}[._~-][A-Z][a-z]/.test(label);
      }
      if(pass===3 || !value.includes("%"))break;
      try { value=decodeURIComponent(value); } catch { break; }
    }
    return false;
  }
  // Inspect every marker before dropping individual fields. A duplicate or
  // filtered source must never turn a conflicting visit into a Google click.
  // Safe generic UTMs remain usable even if no click can be retained.
  /** @param {Iterable<[string,unknown]>} entries */
  function visitParams(entries) {
    const seen=new Set(), duplicates=new Set();
    /** @type {Record<string,string>} */
    const params={};
    /** @type {Record<string,string>} */
    const clicks={};
    const identifiers=new Set(priorClicks);
    let conflicting=false, marked=false, hasMarker=false, invalidMarker=false, aggregateKeys=0;
    for(const [key,value] of entries){
      const {labels,marker,identifier,invalid}=classifyKey(key);
      if(seen.has(key))duplicates.add(key);
      seen.add(key);
      // The stored contract is a flat string map. A nested object could
      // conceal a competing declaration that filtering would otherwise lose.
      if(invalid || (value!==null && typeof value==="object")){
        marked=true;
        conflicting=true;
        invalidMarker=true;
      }
      if(marker){
        marked=true;
        hasMarker=true;
        if(typeof value==="string" && value && (identifier || mixedIdentifier(value))){
          for(const form of spellings(value,true)??[])identifiers.add(form);
        }
        if(click.test(key) && !duplicates.has(key) && validClick(value))clicks[key]=value;
        else {
          conflicting=true;
          // A compound selector vetoes its own channel. Keep its independent
          // siblings available for review without granting paid credit.
          if(!labels.size)invalidMarker=true;
        }
      }
      for(const label of labels){
        marked=true;
        if(key!==label)duplicates.add(label);
        if(duplicates.has(label) || typeof value!=="string" || !paidChannels[label].test(value))conflicting=true;
      }
      if(!validParam(key,value) || (gad.test(key) && ++aggregateKeys>16))continue;
      params[key]=value;
    }
    for(const key of duplicates)delete params[key];
    if(conflictingClicks(clicks))invalidMarker=true;
    // The receiver trims both channel fields before testing for paid UTMs.
    // A padded spelling can veto attribution but cannot validate a marker.
    const source=params.utm_source?.trim(), medium=params.utm_medium?.trim();
    const paidPair=!!source && !!medium && paidChannels.utm_source.test(source) && paidChannels.utm_medium.test(medium);
    const paddedPair=paidPair && (source!==params.utm_source || medium!==params.utm_medium);
    const conflict=invalidMarker || (conflicting && (hasMarker || paidPair));
    const privateValues=[...identifiers];
    for(const [key,value] of Object.entries(params)){
      if(utm.test(key) ? privateValues.some(id=>value.toLowerCase().includes(id)) : conflicting || invalidMarker)
        delete params[key];
    }
    // Once the IDs are gone, a surviving Google/CPC pair would otherwise
    // become a new paid attribution on reload or in an older receiver.
    if(invalidMarker || paddedPair){
      for(const [key,pattern] of Object.entries(paidChannels)){
        if(pattern.test(params[key]?.trim()))delete params[key];
      }
    }
    return {params,marked,conflict};
  }
  // Only consented, age-bounded, single-touch fields may cross pages. Do not
  // merge unrelated campaign values or append identifiers to planner links.
  /** @param {unknown} input */
  const cleanTouch = input => {
    const raw=fields(input);
    if(!usable(raw.at,ttl))return {touch:null};
    const {params,conflict}=visitParams(Object.entries(fields(raw.params)));
    return {touch:Object.keys(params).length?{at:raw.at,params}:null,conflictAt:conflict?raw.at:undefined};
  };
  /** @typedef {Omit<HflaAttribution,"consent"> & {firstPath?:string, latestPath?:string, conflictAt?:number, auto?:string, unverified?:boolean}} TouchPair */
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
  function isolatedClick(p) {
    return mode==="production" && Object.keys(p).length===1 && validClick(p.gclid);
  }
  /** @param {Record<string,string>} p */
  function recognizedVisit(p) {
    const ids=Object.keys(p).filter(key=>click.test(key));
    // A GCLID and GBRAID may arrive together on the same Google visit.
    // Never splice two visits, accept another braid combination or infer UTMs.
    const supported=ids.length===1 ||
      (ids.length===2 && ids.includes("gclid") && ids.includes("gbraid"));
    return !!campaignId && p.gad_campaignid===campaignId && p.gad_source==="1" && supported &&
      ids.every(k=>/^[A-Za-z0-9_-]{8,256}$/.test(p[k])) &&
      Object.keys(p).length===ids.length+2;
  }
  const documentPath = /** @type {HTMLScriptElement|null} */(d.currentScript)?.dataset.pagePath;
  // The two representations of one saved visit must agree. Click values
  // are case sensitive. Only channel names can use different casing.
  /** @param {Record<string,string>} first @param {Record<string,string>} latest */
  function disagree(first,latest){
    const keys=["gclid","gbraid","wbraid"];
    return keys.some(k=>first[k]!==latest[k]) || (keys.some(k=>first[k] || latest[k]) &&
      Object.keys(paidChannels).some(k=>first[k]?.toLowerCase()!==latest[k]?.toLowerCase()));
  }
  /** @type {TouchPair|null} */
  let memory=null;
  let failedCapture=false;
  // Keep the withdrawal key known to both generations. Only the protected
  // program can read the nested pair. Older writers drop it on serialization.
  // Even an empty direct visit has a record. A missing row is unverifiable.
  function protectedPair(){
    if(failedCapture || !selected?.generation || !sameChoice(selected,savedChoice()))return null;
    const raw=fields(read(touches)), pair=fields(raw.pair);
    return raw.version===2 && raw.generation===selected.generation && raw.at===selected.at &&
      raw.period===selected.period && Object.hasOwn(pair,"first") && Object.hasOwn(pair,"latest") ? pair : null;
  }
  /** @returns {TouchPair} */
  const readTouches=()=>{
    if(!analytics() && !ads())return {first:null,latest:null};
    const raw=protectedCapture ? protectedPair() : fields(memory??read(touches));
    if(!raw)return {first:null,latest:null,unverified:true};
    const {touch:first,conflictAt:prior}=cleanTouch(raw.first);
    const {touch:latest,conflictAt:detected}=cleanTouch(raw.latest);
    // Recheck old records before replacing them. Remember only when a
    // conflict occurred, even if there were no safe labels left to store.
    const conflictAt=detected ?? (usable(raw.conflictAt,ttl)?raw.conflictAt:undefined);
    if(!latest)return {first:null,latest:null,conflictAt};
    if((first && first.at>latest.at) || (first?.at===latest.at && disagree(first.params,latest.params)) ||
        (prior===latest.at && !first))return {first:null,latest:null,conflictAt:latest.at};
    return {first:first||latest,latest,conflictAt,auto:protectedCapture && typeof raw.auto==="string"?raw.auto:undefined,
      firstPath:publicPath(first?raw.firstPath:raw.latestPath),
      latestPath:publicPath(raw.latestPath)};
  };
  // The loader can read the address independently of its command queue.
  // Inspect each decoding layer without rewriting functional fields or anchors.
  // A literal percent in a label (e.g. a discount) needs no further decoding.
  /** @param {string} text @param {boolean} [redaction] */
  function spellings(text,redaction=false){
    /** @type {Set<string>} */
    const forms=new Set();
    for(let pass=0;pass<=3;pass++){
      // Composition may hide the last letter of a raw identifier when
      // a following combining mark becomes part of the same character.
      for(const spelling of [text,text.normalize("NFKD"),text.normalize("NFKC")]){
        const literal=spelling.toLowerCase();
        // Preserve literal plus and form-decoded space at every layer,
        // both for stored values and for an address a loader could read.
        for(const form of [literal,literal.replace(/\+/g," ")]){
          forms.add(form);
          if(form.trim())forms.add(form.trim());
        }
      }
      text=text.normalize("NFKC");
      // URLSearchParams may already have replaced invalid UTF-8 during
      // cleanup. An apparently well-formed escaped replacement is ambiguous.
      if(/[\u0000-\u001f\u007f\ufffd]|%(?![0-9a-f]{2}|[?#&;]|$)/i.test(text))break;
      if(!/%[0-9a-f]{2}/i.test(text))return [...forms];
      if(pass===3)break;
      try { text=decodeURIComponent(text); } catch { break; }
    }
    // An unsafe address always blocks loading. Its observable spellings
    // can still veto storage of a matching label, never supply evidence.
    return redaction?[...forms]:null;
  }
  // Check the unfiltered record before replacement, and recheck before a
  // deferred dispatch even if another tab's storage event is still pending.
  function rememberStoredClicks(){
    try {
      const stored=w.localStorage.getItem(touches);
      if(stored===null)return true;
      if(stored.length>65536)return false;
      // A legacy or expired marker can still veto an address echo. It is
      // never used here to supply a campaign, click or consent.
      const record=fields(JSON.parse(stored));
      const raw=protectedCapture && record.version===2 ? fields(record.pair) : record;
      if(!Object.hasOwn(raw,"first") && !Object.hasOwn(raw,"latest"))return false;
      let safe=true;
      for(const touch of [raw.first,raw.latest]){
        if(touch==null)continue;
        const params=fields(touch).params;
        if(!params || typeof params!=="object" || Array.isArray(params))return false;
        const entries=Object.entries(params);
        if(entries.length>128)return false;
        for(const [key,value] of entries){
          if(typeof value!=="string")return false;
          const {marker,identifier}=classifyKey(key);
          if(!marker || !value)continue;
          const forms=spellings(value);
          if(!forms)safe=false;
          const privateToken=identifier || mixedIdentifier(value);
          for(const form of forms??spellings(value,true)??[]){
            priorMarkers.add(form);
            if(privateToken)priorClicks.add(form);
          }
          if(priorMarkers.size>256)return false;
        }
      }
      return safe;
    } catch { return false; }
  }
  /** @param {URL} url */
  function clearAddress(url){
    if(!bounded(url) || url.username || url.password)return false;
    const visible=spellings(url.pathname+url.search+url.hash);
    if(!visible)return false;
    const markers=new Set(priorMarkers);
    for(const id of entryClicks){
      const forms=spellings(id);
      if(!forms)return false;
      for(const form of forms)markers.add(form);
    }
    for(const form of visible){
      for(const field of form.matchAll(/[?#&;]([^?#&;=]+)=/g)){
        if(classifyKey(field[1]).marker)return false;
      }
      for(const value of markers)if(form.includes(value))return false;
    }
    return true;
  }
  // Run before presenting the choice, while the original marker still
  // exists in this document. A reload must not make an unsafe entry eligible.
  function inspectEntry(cleanup=false){
    try {
      // Only plain records can carry an additional field. Leave other
      // application-owned state intact and ineligible on every reload.
      const state=w.history?.state;
      const proto=state==null ? null : Object.getPrototypeOf(state);
      const plain=state==null || (typeof state==="object" && Object.prototype.toString.call(state)==="[object Object]" &&
        (proto===null || Object.getPrototypeOf(proto)===null));
      const marked=state!=null && Object.hasOwn(state,"hflaWithheld");
      const current=cleanup || !d.defaultView ? sanitized : new URL(w.location.href);
      if(!plain || marked || !spellings(initial.search+initial.hash) || !clearAddress(current) ||
         (d.referrer && !clearAddress(new URL(d.referrer))))withheld=true;

      // Mark and clean in a single replacement. A refused write cannot
      // discard the only evidence before the visitor has made a choice.
      const mark=withheld && plain && !marked && !!d.defaultView;
      const rewrite=cleanup && initial.href!==sanitized.href;
      if(mark || (rewrite && (w.history || d.defaultView))){
        const next=mark ? {...state,hflaWithheld:true} : state;
        if(rewrite){
          // URL.hash is empty for both an absent and a bare trailing '#'.
          const hash=sanitized.hash || (sanitized.href.endsWith("#") ? "#" : "");
          w.history.replaceState(next,"",sanitized.pathname+sanitized.search+hash);
        } else w.history.replaceState(next,"");
        if(d.defaultView && (w.location.href!==current.href || (mark && w.history.state?.hflaWithheld!==true))){
          withheld=true;
          cleanLocation=false;
        }
      }
    } catch {
      withheld=true;
      if(cleanup)cleanLocation=false;
    }
    return !withheld;
  }
  function optionalAllowed(){
    if(gpc()){respectGpc();return false;}
    if(!policyReady || !allowedPage() || !analytics())return false;
    if(protectedCapture && !protectedPair())return false;
    if(!rememberStoredClicks())withheld=true;
    return inspectEntry();
  }
  // Resolve once at tag initialization, after the durable choice and landing
  // capture. Never fill missing labels from a different click or an older visit.
  function campaign(){
    if(!analytics() || !ads() || gpc() || !allowedPage())return {};
    const {first,latest,conflictAt,auto}=readTouches();
    if(!latest||!usable(latest.at,sessionAge)||conflictingClicks(latest.params))return {};
    if(conflictAt!==undefined && (!latest.params.utm_source || paidChannels.utm_source.test(latest.params.utm_source.trim()) ||
       paidChannels.utm_source_platform.test(latest.params.utm_source_platform?.trim())))return {};
    // This is a campaign label, never an individual click match or an Ads
    // receipt. Never invent UTMs in the first-party lead or copy click values.
    const expected=protectedCapture?auto:latest.at;
    if (expected!==undefined && read(autoEntry,"sessionStorage")===expected){
      if(recognizedVisit(latest.params))
        return {utm_source:"google",utm_medium:"cpc",utm_campaign:"hfla_search_birthday_party_la"};
      if(isolatedClick(latest.params))return {utm_source:"google",utm_medium:"cpc"};
    }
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
    if(protectedCapture){
      if(!selected || !sameChoice(selected,savedChoice()))return;
      if(!selected.generation || pair.unverified || (!ads()&&!analytics())){
        remove(touches);
        remove(autoEntry,"sessionStorage");
      } else {
        failedCapture=!write(touches,{version:2,generation:selected.generation,at:selected.at,period:selected.period,pair});
        // A denied write and a denied removal must not restore an older
        // record in this document, even under the same consent choice.
        if(failedCapture)remove(touches);
      }
      return;
    }
    memory=pair;
    if(pair.latest || pair.conflictAt!==undefined)write(touches,pair);
    else remove(touches);
  };
  // The entry URL is considered once. A later grant cannot resurrect data
  // discarded by an earlier refusal. Do not collect arbitrary query values.
  let captured=false;
  /** @param {boolean} [freshGrant] */
  function capture(freshGrant=false) {
    if(!cleanLocation){
      captured=true;
      remove(autoEntry,"sessionStorage");
      persist({first:null,latest:null,unverified:protectedCapture});
      return;
    }
    if(allowedPage() && analytics() && !gpc() && !rememberStoredClicks())withheld=true;
    let previous=freshGrant ? {first:null,latest:null} : readTouches();
    const at=Date.now();
    /** @type {number|undefined} */
    let conflictAt;
    /** @type {Record<string,string>} */
    let values={};
    if(!captured && allowedPage()){
      const {params,marked,conflict}=visitParams(initial.searchParams);
      values=params;
      if(conflict && (analytics()||ads()))conflictAt=at;
      // No safe new touch means there is no latest click to carry forward.
      if(marked && !Object.keys(values).length)previous={first:null,latest:null,conflictAt};
    }
    const {touch:next}=cleanTouch({at,params:values});
    // A fresh protected landing can start a capture under an existing
    // preference. Preserve its timestamp, permission bits and expiry.
    if(protectedCapture && selected && !selected.generation && (next || conflictAt!==undefined) &&
       sameChoice(selected,savedChoice())){
      const bound={...selected,generation:generation()};
      if(bound.generation && write(pref,bound) && sameChoice(bound,savedChoice()))selected=bound;
    }
    let auto;
    if (!captured && allowedPage() && analytics() && ads() && !gpc()) {
      const keys=entryKeys;
      if (keys.length) {
        remove(autoEntry,"sessionStorage");
        // A duplicate, competing source or filtered label makes inference unsafe.
        if(next && (recognizedVisit(next.params) || isolatedClick(next.params)) &&
            keys.length===Object.keys(next.params).length &&
            new Set(keys).size===keys.length && keys.every(k=>Object.hasOwn(next.params,k))){
          if(protectedCapture)auto=generation();
          if(!protectedCapture || auto)write(autoEntry,auto??next.at,"sessionStorage");
        }
      }
    }
    captured=true;
    // A rejected click can leave a channel label behind. If the clock has
    // not advanced, pairing that label with a fresh click would make them
    // look like conflicting copies of one visit. Keep the fresh path with
    // its click. Two real clicks still go through the disagreement check.
    if(next && conflictAt===undefined && previous.conflictAt===at && previous.first?.at===at &&
        !Object.keys(previous.first.params).some(k=>click.test(k)) && Object.keys(next.params).some(k=>click.test(k))){
      previous={first:null,latest:null};
    }
    const path=publicPath(documentPath);
    persist(next?{first:previous.first||next,latest:next,conflictAt,auto,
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
    priorClicks.clear();
    priorMarkers.clear();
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
  let renewable=false, requireSnapshot=false;
  // Bind each pending submission to the exact in-memory grant and marker.
  // This metadata is never serialized, and no old click or lead ID is retained.
  /** @type {WeakMap<object,{choice:NonNullable<ReturnType<typeof savedChoice>>,evidence:'google_marker'|'unknown',verified:boolean,conflict:boolean,missing?:boolean}>} */
  const submissions=new WeakMap();
  /** @type {number | undefined} */
  let expiryTimer;
  const emitted=new Set();
  // In-page observations only. A dispatch is a queue acknowledgement, never
  // proof of delivery. Do not persist, log or transmit these counters.
  const observed=new Set();
  const emptyCounts=()=>({acceptance:0,eligibility:0,permit:0,claim:0,dispatch:0});
  let counts=emptyCounts();
  let missingProtectedEvidence=0;
  // Ephemeral diagnostic log. Keep only sanitized categories in this document.
  /** @type {Readonly<HflaStep>[]} */
  const recentErrors=[];
  function plannerDiagnostics(){
    checkChoice();
    return Object.freeze(analytics() && allowedPage() && !gpc() ? recentErrors.slice() : []);
  }
  function diagnostics(){
    checkChoice();
    return Object.freeze(analytics()&&ads()&&allowedPage()&&!gpc()
      ? {...counts,...(missingProtectedEvidence ? {missing_protected_evidence:missingProtectedEvidence} : {})}
      : emptyCounts());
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
  let gpcDismissed=false;
  function respectGpc(){
    // Latch a positive signal for this document, including during a delayed
    // load, a cross-tab change, or the conversion acknowledgement.
    const firstSignal=!gpcLatched;
    gpcLatched=true;
    const saved=savedChoice();
    if(saved && sameChoice(saved,selected)){
      if(firstSignal)syncControls();
      return;
    }
    const refusal=saved ?? {at:Date.now(),consent:denied,period:(selected?.period??0)+1,generation:undefined};
    if(!saved && !write(pref,refusal))remove(pref);
    applyChoice(refusal);
  }
  function checkChoice(){
    if(gpc()){respectGpc();return;}
    if(!policyReady)return;
    if(!allowedPage())stop();
    if(!selected && !protectedCapture)return;
    // A storage event may still be queued in another tab.
    const current=savedChoice();
    if((current || selected) && !sameChoice(current,selected))applyChoice(current);
  }
  function scheduleExpiry(){
    w.clearTimeout(expiryTimer);
    if(!selected || !options.some(k=>consent[k]==="granted"))return;
    // Reschedule in bounded increments so long TTLs do not overflow browser timers.
    expiryTimer=w.setTimeout(()=>{
      checkChoice();
      if(selected)scheduleExpiry();
    }, Math.min(day, Math.max(1,selected.at+choiceTTL-Date.now())));
  }
  function configure(){
    if(!policyReady || !selected || closed || busy || !analytics())return;
    if(!optionalAllowed()){stop();return;}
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
      const enhancedConversions=protectedCapture && mode==="production" && ads();
      const policy=Object.freeze({defaults:denied,consent:Object.freeze({...consent}),
        ...(selected.period ? {period:selected.period} : {}),
        expiresAt:selected.at+choiceTTL,redactAdsData:true,urlPassthrough:false,
        automaticPageViews:false,signals:false,enhancedConversions,
        personalization:enhancedConversions && consent.ad_personalization==="granted"});
      if(active?.configure(policy)!==true){stop();return;}
    } catch { closed=true;stop();return; }
    finally { busy=false; }
    if(starting&&!requireSnapshot)emit({name:"page_view"});
  }
  /** @param {ReturnType<typeof savedChoice>} choice @param {boolean} [explicit] @param {boolean} [initialChoice] */
  function applyChoice(choice,explicit=false,initialChoice=false){
    const next=choice?.consent??denied;
    const same=sameChoice(selected,choice);
    if(same && !(explicit && renewable)){syncControls();return;}
    const reduction=options.some(k=>consent[k]==="granted"&&next[k]==="denied");
    // A delayed storage notification can hide a complete withdrawal followed
    // by a grant in another tab. Do not drain the old document's queue.
    const replaced=!explicit && selected && choice && !same;
    consent=next;
    selected=choice;
    if(reduction || replaced || (!analytics()&&!ads())){
      if(reduction || replaced){
        requireSnapshot=true;
        if(transport && transport===adapter)renewable=true;
      }
      stop();
      if(!replaced || reduction)erase();
      // Do not overwrite a newer tab's permitted landing with this tab's
      // stale in-memory copy. A local revocation always starts empty.
      memory=replaced && !reduction ? null : {first:null,latest:null};
      emitted.clear();
      observed.clear();
      counts=emptyCounts();
      missingProtectedEvidence=0;
      recentErrors.length=0;
    }
    // Only the choice observed at boot or a local action may consider this
    // document's landing. An unselected tab may have slept through a refusal.
    if(choice && (analytics() || ads()) && !replaced && (!protectedCapture || explicit || initialChoice))
      capture(protectedCapture && explicit && !same);
    else captured=true;
    cleanEntry();
    scheduleExpiry();
    // A load error, an invalid host or a storage notification cannot restart
    // a closed adapter. Only a fresh, local, durable choice can do that.
    if(renewable && explicit && analytics() && allowedPage() && !gpc() && savedChoice()){
      renewable=false;
      try {
        adapter=adapter?.renew();
        closed=!adapter;
      } catch { closed=true; }
    }
    configure();
    syncControls();
  }
  /** @param {unknown} input */
  function update(input){
    checkChoice();
    if(gpc())gpcDismissed=true;
    if(gpc() || !policyReady)input=denied;
    // A small counter distinguishes rapid permission changes even if browser
    // clock precision maps them to the same instant. Existing v4 starts at 0.
    const next=permitted(input);
    const granted=next.analytics_storage==="granted" || (next.ad_storage==="granted" && next.ad_user_data==="granted");
    const choice=selected && (!protectedCapture || !granted || selected.generation) &&
      options.every(k=>consent[k]===next[k]) ? {...selected,defaultCalifornia:undefined} :
      {at:Date.now(),consent:next,period:selected ? selected.period+1 : 0,
        generation:protectedCapture && granted ? generation() : undefined};
    // A blocked removal must not let a stale grant return after a failed
    // preference write, including when the policy arrives after a refusal.
    failedPreference=!write(pref,choice);
    if(failedPreference){
      remove(pref);
      applyChoice(null);
      // No durable choice means no tracking. Don't cover the planner indefinitely.
      const panel=d.getElementById("hfla-choice");
      if(panel)panel.hidden=true;
      d.getElementById("hfla-manage")?.setAttribute?.("aria-expanded","false");
      return;
    }
    applyChoice(choice,true);
    d.getElementById("hfla-manage")?.focus?.({preventScroll:true});
  }
  /** @param {'interaction'} [purpose] */
  function snapshot(purpose){
    checkChoice();
    if(!policyReady || !allowedPage())return {consent:{...denied},first:null,latest:null};
    // An interaction can outlive a submission. Keep no attribution in
    // the planner's pending eligibility or page-exit state.
    const interaction=purpose==="interaction";
    /** @type {TouchPair} */
    const pair=interaction ? {first:null,latest:null} : readTouches();
    if(!interaction && !protectedCapture && (ads()||analytics()))persist(pair);
    const result={consent:{...consent},first:pair.first,latest:pair.latest,
      ...(pair.conflictAt!==undefined ? {attributionConflict:true} : {})};
    // Prevent a caller from changing the evidence on a recognized snapshot.
    if(protectedCapture){
      for(const touch of [result.first,result.latest])if(touch){
        Object.freeze(touch.params);
        Object.freeze(touch);
      }
      Object.freeze(result.consent);
      Object.freeze(result);
    }
    if(selected && (analytics()||ads()) && !gpc())
      submissions.set(result,{choice:selected,evidence:clickEvidence(pair),
        verified:protectedCapture && !interaction && !pair.unverified,conflict:pair.conflictAt!==undefined});
    return result;
  }
  /** @param {unknown} snapshot */
  function currentSubmission(snapshot){
    checkChoice();
    return policyReady && !!selected && (analytics()||ads()) && allowedPage() && !gpc() &&
      !!snapshot && typeof snapshot==="object" && submissions.get(snapshot)?.choice===selected;
  }
  /** @param {unknown} snapshot */
  function protectedSubmission(snapshot){
    if(!protectedCapture || !snapshot || typeof snapshot!=="object" || !currentSubmission(snapshot))return false;
    const record=submissions.get(snapshot);
    if(record?.verified && protectedPair())return true;
    // Count a missing protected record once per snapshot, never per retry.
    // A verified direct visit with two null touches remains valid.
    if(record && !record.missing && analytics() && ads()){
      record.missing=true;
      missingProtectedEvidence++;
    }
    return false;
  }
  function landingPaths(){
    checkChoice();
    if(!allowedPage()||!analytics())return {};
    const pair=readTouches();
    return {...(pair.firstPath && {first_landing_page:pair.firstPath}),
      ...(pair.latestPath && {landing_page:pair.latestPath,submit_landing_page:pair.latestPath})};
  }
  /** @param {Record<string,string>} params */
  function conflictingClicks(params){
    // Match attribution-store's quarantine. A same-visit GCLID + GBRAID
    // remains supported, but WBRAID must be the only Google click field.
    return !!((params.wbraid && (params.gclid||params.gbraid)) || (params.gclid && params.gclid===params.gbraid));
  }
  /** @param {TouchPair|undefined} pair @returns {'unknown'|'google_marker'} */
  function clickEvidence(pair){
    const params=pair?.latest?.params;
    if(!ads() || pair?.conflictAt!==undefined || !params || conflictingClicks(params))return 'unknown';
    return params?.gclid||params?.gbraid||params?.wbraid ? 'google_marker' : 'unknown';
  }
  /** @param {HflaSignal} signal @param {HflaAdsMatch} [hashes] */
  function emit(signal,hashes){
    checkChoice();
    if(!analytics() || !transport || closed || busy || !allowedPage())return false;
    if(("lead_id" in signal || ("click_evidence" in signal && signal.click_evidence==="google_marker")) && !ads())return false;
    busy=true;
    try {
      if(transport.send(Object.freeze(signal),hashes)===true)return true;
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
  /** @param {Record<string,unknown>} res */
  function acceptedLead(res){
    const id=res.lead_id;
    return res.ok===true && res.persisted===true && res.received===true && res.duplicate===false &&
      leadId(id) && res.leadId===id && res.website_lead_id===id ? id : undefined;
  }
  /** @param {Record<string,unknown>} res */
  function validPermit(res){
    return res.conversion_eligible===true && typeof res.conversion_permit==="string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(res.conversion_permit);
  }
  /** @param {unknown} snapshot @param {unknown} result */
  function canMatch(snapshot,result){
    const res=fields(result);
    return mode==="production" && protectedSubmission(snapshot) && analytics() && ads() &&
      !!transport && !closed && !busy && !!acceptedLead(res) && validPermit(res) &&
      !!snapshot && typeof snapshot==="object" && !submissions.get(snapshot)?.conflict;
  }
  /** @param {string} name @param {Record<string,unknown>} res @param {unknown} snapshot
   * @param {Promise<HflaAdsMatch|undefined>} [match] */
  async function conversion(name,res,snapshot,match){
    checkChoice();
    if((requireSnapshot || snapshot!==undefined) && !currentSubmission(snapshot))return false;
    const submitted=snapshot && typeof snapshot==="object" ? submissions.get(snapshot) : undefined;
    if(protectedCapture && (!protectedSubmission(snapshot) || submitted?.conflict))return false;
    const id=acceptedLead(res), permit=res.conversion_permit;
    if(!isConversion(name)||!analytics()||!ads()||!selected||!allowedPage()||gpc()||!id)return false;
    const eligible=res.conversion_eligible===true;
    const issued=validPermit(res);
    if(!observed.has(id)){
      observed.add(id);
      counts.acceptance++;
      if(eligible)counts.eligibility++;
      if(issued)counts.permit++;
    }
    if(!issued||!transport||closed||busy)return false;
    const evidence=submitted?.evidence??clickEvidence(readTouches());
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
        headers:{"content-type":protectedCapture?"application/json; hfla-capture=2":"application/json"},
        body:JSON.stringify({lead_id:id,conversion_permit:permit})
      });
      if(reply.status!==200||reply.redirected)return false;
      const ack=fields(await reply.json());
      if(ack.ok!==true||ack.accepted!==true||ack.lead_id!==id||ack.conversion_stage!=="web-lead-received")return false;
      checkChoice();
      if(attempt.signal.aborted||active!==transport||choice!==selected ||
        (protectedCapture && !protectedSubmission(snapshot)))return false;
      counts.claim++;
      // Only a confirmed one-time claim may release optional matching data.
      // Withdrawal during the digest invalidates the entire pending dispatch.
      let hashes;
      if(match && canMatch(snapshot,res)){
        try { hashes=await match; } catch { /* Still allow ordinary measurement. */ }
        if(!canMatch(snapshot,res) || attempt.signal.aborted || active!==transport || choice!==selected)return false;
      }
      const dispatched=emit({name,lead_id:id,event_id:id,transaction_id:id,click_evidence:evidence},hashes);
      if(dispatched)counts.dispatch++;
      return dispatched;
    } finally {
      w.clearTimeout(timeout);
      inFlight.delete(attempt);
    }
  }
  /** @param {string} route @param {unknown} result @param {string} name @param {unknown} [snapshot]
   * @param {Promise<HflaAdsMatch|undefined>} [match] */
  async function finish(route,result,name,snapshot,match){
    try {
      const res=fields(result);
      return await conversion(name,res,snapshot,match);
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
    if(gpc()){
      const notice=d.getElementById("hfla-gpc");
      if(notice)notice.hidden=false;
    }
    panel.querySelectorAll?.("input,[data-save],[data-accept]").forEach(el=>{
      if(gpc() || !policyReady)el.setAttribute("disabled","");
      else el.removeAttribute("disabled");
    });
    panel.hidden=gpc() ? gpcDismissed : !!selected;
    d.getElementById("hfla-manage")?.setAttribute?.("aria-expanded",String(!panel.hidden));
  }
  function controls(){
    const panel=d.getElementById("hfla-choice");
    if(!panel||!trusted)return;
    syncControls();
    const open=d.querySelector("#hfla-manage");
    open?.addEventListener("click",()=>{
      syncControls();
      panel.hidden=false;
      open.setAttribute("aria-expanded","true");
      d.getElementById("hfla-title")?.focus();
    });
    panel.querySelector("[data-reject]")?.addEventListener("click",()=>update(denied));
    panel.querySelector("[data-accept]")?.addEventListener("click",()=>update(grantedAll));
    panel.querySelector("[data-save]")?.addEventListener("click",()=>update(Object.fromEntries(options.map(k=>[k,checkbox(panel,k)?.checked?"granted":"denied"]))));
    d.addEventListener("click",e=>{
      const name=e.target instanceof Element && e.target.closest("[data-track-event]")?.getAttribute("data-track-event");
      if(name)event(name);
    });
  }
  d.addEventListener("visibilitychange",checkChoice);
  function refreshChoice(){
    if(gpc())respectGpc();
    else if(policyReady)applyChoice(savedChoice());
    else captured=true; // Never attribute across a change while waiting for policy.
  }
  w.addEventListener("storage",e=>{
    if(e.key===pref||e.key===null)refreshChoice();
    if(e.key===touches){
      memory=null;
      if(gpc() && e.newValue!==null)erase();
    }
  });
  w.addEventListener("pageshow",e=>{
    if(e.persisted){
      memory=null;
      refreshChoice();
    }
  });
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
      || ![4,5,8].includes(steps) || !Number.isInteger(step) || step<1 || step>steps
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
    return emit({name,...safe,click_evidence:clickEvidence(ads()?readTouches():undefined)});
  }
  w.hflaMeasure=Object.freeze({event,finish,canMatch,snapshot,currentSubmission,protectedSubmission,landingPaths,planner,diagnostics,plannerDiagnostics});
  // Eligible landings are captured before URL cleanup, and cleanup must finish
  // before any third-party loader. A pending policy grants no storage access.
  let cleaned=false;
  function cleanEntry(){
    if(cleaned || sensitive)return;
    cleaned=true;
    if(w.location.href!==initial.href){
      // A delayed policy must never navigate back over an application change.
      if(w.location.pathname!==initial.pathname || w.location.search!==initial.search){
        cleanLocation=false;
        return;
      }
      sanitized.hash=w.location.hash;
    }
    inspectEntry(true);
  }
  function initialize(){
    const saved=savedChoice();
    if(allowedPage()){
      const canRead=saved && (saved.consent.analytics_storage==="granted" ||
        (saved.consent.ad_storage==="granted" && saved.consent.ad_user_data==="granted"));
      if(canRead){
        if(!rememberStoredClicks())withheld=true;
      } else {
        // Without permission only check for orphaned evidence. Never restore it.
        try { if(w.localStorage.getItem(touches)!==null)withheld=true; }
        catch { withheld=true; }
      }
    }
    if(gpc()){
      cleanEntry();
      respectGpc();
    } else if(saved){
      applyChoice(saved,false,true);
    } else {
      erase();
      // Only a fresh CA visit can originate this default. A malformed, expired
      // or otherwise unverifiable preference is not a new visitor.
      let fresh=false;
      try { fresh=w.localStorage.getItem(pref)===null; } catch { /* Fail closed. */ }
      if(california && fresh && !captured && allowedPage()){
        const choice={at:Date.now(),consent:grantedAll,period:0,defaultCalifornia:true,
          generation:protectedCapture ? generation() : undefined};
        if((!protectedCapture || choice.generation) && write(pref,choice) && sameChoice(choice,savedChoice())){
          applyChoice(choice,true,true);
          return;
        }
      }
      cleanEntry();
      remove(pref);
      syncControls();
    }
  }
  function requestPolicy(){
    let settled=false;
    const timeout=w.setTimeout(()=>resolvePolicy(null),4000);
    /** @param {unknown} input */
    function resolvePolicy(input){
      const policy=fields(input);
      if(settled){
        // A late grant can never open the gate, but always honor a late GPC.
        if(policy.gpc===true)respectGpc();
        return;
      }
      settled=true;
      w.clearTimeout(timeout);
      if(policy.gpc===true)gpcLatched=true;
      if(!gpc() && (typeof policy.california!=="boolean" || policy.gpc!==false)){
        cleanEntry();
        syncControls();
        return;
      }
      california=policy.california===true;
      policyReady=true;
      initialize();
    }
    try {
      w.fetch("/api/measurement-policy",{
        method:"GET",mode:"same-origin",credentials:"omit",redirect:"error",cache:"no-store",referrerPolicy:"no-referrer"
      }).then(reply=>{
        if(reply.status!==200 || reply.redirected)return resolvePolicy(null);
        return reply.json().then(resolvePolicy);
      }).catch(()=>resolvePolicy(null));
    } catch { resolvePolicy(null); }
  }
  // Fragment navigation may create a new history entry without the previous
  // entry's state. Recheck before a reload can lose the private comparison.
  w.addEventListener("hashchange",()=>{
    if(!allowedPage())return;
    if((analytics() || ads()) && !gpc() && !rememberStoredClicks())withheld=true;
    if(!inspectEntry())stop();
  });
  if(policyReady || gpc())initialize();
  else if(allowedPage())requestPolicy();
  else cleanEntry();
  d.addEventListener("DOMContentLoaded",()=>{
    controls();
    checkChoice();
    if(!transport)configure();
  },{once:true});
})();
