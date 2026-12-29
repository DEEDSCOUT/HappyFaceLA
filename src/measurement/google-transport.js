// First-party adapter. Registration is inert. Only the final command sink differs in preview.
const createGoogleAdapter = (allowedPage, onStop, campaign) => {
  'use strict';
  // Snapshot the build-verified attributes once. The DOM dataset itself is mutable.
  const {measurement:id, cpfMode, script, queue:queueName} = document.currentScript?.dataset || {};
  if (id !== 'G-7NH6RY78TK') return;
  const stage = cpfMode === 'capture' && /^https:\/\/[0-9a-f]{8}\.hfla-staging-preview\.pages\.dev$/.test(location.origin);
  const live = cpfMode === 'production' &&
    ['https://happyfacesla.com','https://www.happyfacesla.com'].includes(location.origin);
  if (!stage && !live) return;
  const disabled = 'ga-disable-' + id;
  const denied = Object.freeze({analytics_storage:'denied',ad_storage:'denied',
    ad_user_data:'denied',ad_personalization:'denied'});
  // Build-controlled document path only. Never export a query, fragment or free-form URL.
  const path = document.currentScript?.dataset.pagePath;
  const page = typeof path === 'string' && /^\/(?:[a-z0-9-]+\/)*$/.test(path) &&
    !/(?:payment|checkout|receipt|booking-confirmed|\/api\/)/.test(path) ? path : '/';
  const safety = Object.freeze({
    send_page_view:false, allow_google_signals:false, allow_ad_personalization_signals:false,
    allow_enhanced_conversions:false, page_location:'https://happyfacesla.com'+page, page_referrer:'', page_title:''
  });
  let active = false, closed = false, ready = false, queue, loader, sink, timer, expiresAt = 0, granted;
  const pending = [];
  const waiters = new Set();
  function settle(value){
    for (const done of waiters) done(value);
  }
  function waitForLoad(){
    // No early reservation. Only an authenticated load can release a waiting quote.
    if (closed || !valid() || waiters.size >= 8) return Promise.resolve(false);
    if (ready) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = value => { waiters.delete(done); clearTimeout(limit); resolve(value); };
      const limit = setTimeout(() => done(false), 8000);
      waiters.add(done);
    });
  }
  const seen = new Set();
  function stop(){
    if (closed) return;
    closed = true;
    settle(false);
    ready = false;
    pending.length = 0;
    if (live) window[disabled] = true;
    clearTimeout(timer);
    loader?.remove();
    try { if (queue) queue.length = 0; } catch { /* The queue may have been frozen. */ }
    if (active) {
      try { sink('consent', 'update', denied); } catch { /* Document stays closed. */ }
    }
    active = false;
    seen.clear();
    onStop?.();
  }
  function valid(){
    if (!active || closed) return false;
    try {
      const saved = JSON.parse(localStorage.getItem('hfla_measurement_preference_v4'));
      const now = Date.now();
      return navigator.globalPrivacyControl !== true && (!allowedPage || allowedPage()) &&
        (!live || (!window[disabled] && Object.getOwnPropertyDescriptor(window,queueName)?.value === queue &&
          typeof queue.push === 'function' && Object.isExtensible(queue) && (!loader || loader.src === script))) &&
        Number.isSafeInteger(saved?.at) && saved.at <= now && now < expiresAt &&
        saved.at + 180 * 86400000 === expiresAt &&
        Object.keys(denied).every(k => saved.consent[k] === granted[k]);
    } catch { return false; }
  }
  function canHandoff(){
    if (!valid()) { stop(); return false; }
    return ready;
  }
  // The vendor batch can outlive the command queue. Check current first-party
  // consent at actual egress, including pagehide and cross-tab revocation.
  // Leave other destinations and every first-party request untouched.
  function guardCollectors(){
    const nativeFetch = window.fetch, nativeBeacon = navigator.sendBeacon;
    const permits = input => {
      let dest;
      try {
        dest = new URL(typeof input === 'object' && input?.url ? input.url : input, location.origin);
      } catch { return true; } // Native API handles malformed input.
      if (dest.origin === location.origin || !['/g/collect','/measurement/conversion'].includes(dest.pathname)) return true;
      if (!valid() || dest.searchParams.get('tid') !== id) return false;
      const adRequest = dest.pathname === '/measurement/conversion' || dest.hostname === 'stats.g.doubleclick.net';
      return !adRequest || (granted.ad_storage === 'granted' && granted.ad_user_data === 'granted');
    };
    if (typeof nativeFetch === 'function') {
      window.fetch = function(input, init){
        // Never forward a late batch or acknowledge it as accepted.
        if (!permits(input)) return Promise.resolve(new Response(null, {status:403}));
        return nativeFetch.call(window,input,init);
      };
    }
    if (typeof nativeBeacon === 'function') {
      navigator.sendBeacon = function(url, data){
        return permits(url) && nativeBeacon.call(navigator,url,data);
      };
    }
  }
  const command = (...args) => valid() && sink(...args) === true;
  // Fixed destination fields only. No click identifiers, passthrough URLs,
  // response fields or arbitrary query keys in the provider command stream.
  function config(){
    const fields = {...safety};
    const labels = campaign?.() ?? {};
    for (const [key,field] of Object.entries({
      utm_source:'campaign_source', utm_medium:'campaign_medium', utm_campaign:'campaign_name',
      utm_term:'campaign_term', utm_content:'campaign_content', utm_id:'campaign_id'
    })) {
      if (Object.hasOwn(labels,key)) fields[field] = labels[key];
    }
    return Object.freeze(fields);
  }
  function start(){
    if (!command('consent','update',granted) || !command('js',new Date()) ||
        !command('config',id,config())) return false;
    for (const args of pending) if (!command(...args)) return false;
    pending.length = 0;
    ready = valid();
    settle(ready);
    return ready;
  }
  function loaded(event){
    if (closed || ready) return;
    try {
      if (loader.isConnected === false || event?.isTrusted === false ||
          (typeof Event !== 'undefined' && (!(event instanceof Event) || !event.isTrusted ||
            event.type !== 'load' || event.target !== loader)) ||
          !start()) return stop();
      watch();
    } catch { stop(); }
  }
  function watch(){
    if (!valid()) return stop();
    clearTimeout(timer);
    timer = setTimeout(watch, Math.min(86400000, expiresAt - Date.now()));
  }
  function configure(policy){
    if (closed || navigator.globalPrivacyControl === true || policy.consent?.analytics_storage !== 'granted' ||
       !Object.keys(denied).every(k => policy.defaults[k] === 'denied') ||
       policy.automaticPageViews || policy.personalization || policy.signals || policy.enhancedConversions ||
       !policy.redactAdsData || policy.urlPassthrough) return false;
    const starting = !active;
    if (starting && stage) {
      const slot = Object.getOwnPropertyDescriptor(window, 'hflaGoogleCapture');
      if (!slot || slot.configurable || slot.writable || typeof slot.value !== 'function' ||
          !Object.isFrozen(slot.value)) return false;
      sink = slot.value;
    }
    if (starting && live) {
      if (!script || !queueName || queueName in window || window[disabled]) return false;
      queue = [];
      window[queueName] = queue;
      sink = function () { queue.push(arguments); return true; };
    }
    granted = policy.consent;
    expiresAt = policy.expiresAt;
    active = true;
    if (!valid()) { stop(); return false; }
    if (starting && (!command('consent','default',denied) ||
        !command('set','ads_data_redaction',true) || !command('set','url_passthrough',false))) return false;
    // Never expose a grant, initialization or event to a still-loading script.
    if (ready && !command('consent','update',granted)) return false;
    if (starting) {
      if (stage && !start()) return false;
      if (live) {
        guardCollectors();
        loader = document.createElement('script');
        loader.async = true;
        loader.referrerPolicy = 'no-referrer';
        loader.src = script;
        loader.onerror = stop;
        loader.onload = loaded;
        document.head.appendChild(loader);
      }
      window.addEventListener('pageshow',watch);
      window.addEventListener('storage',e=>{if (e.key === null || e.key === 'hfla_measurement_preference_v4') watch();});
      document.addEventListener('visibilitychange',watch);
    }
    watch();
    return valid();
  }
  function send(signal){
    if (!valid() || !Object.isFrozen(signal)) return false;
    const {name,lead_id,event_id,transaction_id} = signal;
    const params = {send_to:id};
    if (lead_id !== undefined) {
      if (!ready || granted.ad_storage !== 'granted' || granted.ad_user_data !== 'granted' ||
          seen.has(lead_id) || event_id !== lead_id || transaction_id !== lead_id) return false;
      seen.add(lead_id);
      Object.assign(params,{lead_id,event_id,transaction_id});
      if (signal.click_evidence) params.click_evidence = signal.click_evidence;
      return command('event','hfla_quote_submit',Object.freeze(params));
    }
    if ('planner_step' in signal) {
      const {planner_step,planner_steps,viewport_group,click_evidence} = signal;
      Object.assign(params,{planner_step,planner_steps,viewport_group,click_evidence});
      if (name === 'hfla_planner_error') {
        Object.assign(params,{step:planner_step,error_reason:signal.error_reason});
        if (signal.error_field) params.error_field=signal.error_field;
        if (signal.verification_state) params.verification_state=signal.verification_state;
      }
    }
    const args = ['event',name,Object.freeze(params)];
    if (ready) return command(...args);
    // Bound memory if a blocked script never returns either completion event.
    if (pending.length >= 64) return false;
    pending.push(args);
    return true;
  }
  return Object.freeze({version:1,configure,send,stop,canHandoff,waitForLoad});
};
