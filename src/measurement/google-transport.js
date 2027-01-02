// First-party adapter. Registration is inert. Only the final command sink differs in preview.
const createGoogleAdapter = (allowedPage, onStop, campaign) => {
  'use strict';
  // Snapshot the build-verified attributes once. The DOM dataset itself is mutable.
  const {measurement:id, cpfMode, script, queue:queueName, captureProfile} = document.currentScript?.dataset || {};
  if (id !== 'G-7NH6RY78TK') return;
  const stage = cpfMode === 'capture' && /^https:\/\/[0-9a-f]{8}\.hfla-staging-preview\.pages\.dev$/.test(location.origin);
  const origin = location.origin;
  const live = cpfMode === 'production' &&
    ['https://happyfacesla.com','https://www.happyfacesla.com'].includes(origin) &&
    !location.username && !location.password;
  const disabled = 'ga-disable-' + id;
  const denied = Object.freeze({analytics_storage:'denied',ad_storage:'denied',
    ad_user_data:'denied',ad_personalization:'denied'});
  // Build-controlled document path only. Never export a query, fragment or free-form URL.
  const path = document.currentScript?.dataset.pagePath;
  const page = typeof path === 'string' && /^\/(?:[a-z0-9-]+\/)*$/.test(path) &&
    !/(?:payment|checkout|receipt|booking-confirmed|\/api\/)/.test(path) ? path : '/';
  const safety = Object.freeze({
    send_page_view:false, allow_google_signals:false,
    page_location:'https://happyfacesla.com'+page, page_referrer:'', page_title:''
  });
  const settings = Object.freeze({allowedPage, onStop, campaign, id, script, queueName, cpfMode,
    stage, live, disabled, denied, safety, origin, v2:captureProfile === '2'});
  return createGooglePeriod(settings);
};

// A disabled document can still contain vendor callbacks and unsent batches.
// Never re-enable it or reuse its queue, loader, collector guards or listeners.
const createGooglePeriod = (settings, frame) => {
  'use strict';
  const {allowedPage, onStop, campaign, id, script, queueName, cpfMode, stage, live, disabled,
    denied, safety, origin, v2} = settings;
  // Reviewed secondary destination. Neither page data nor the receipt can
  // supply a destination ID, conversion label or additional event fields.
  const adsId = 'AW-18170675198';
  const sendTo = adsId + '/mVU0CNSwhewcEP7_udhD';
  const permitsAds = choice => choice?.analytics_storage === 'granted' &&
    choice.ad_storage === 'granted' && choice.ad_user_data === 'granted';
  const nativeAds = () => live && v2 && permitsAds(granted);
  let personalize = false, enhance = false;
  const destination = frame ? frame.contentWindow : window;
  const target = frame ? frame.contentDocument : document;
  const agent = frame ? destination.navigator : navigator;
  const LoadEvent = frame ? destination.Event : typeof Event === 'undefined' ? undefined : Event;
  const attached = () => !frame || (frame.isConnected && frame.contentDocument === target &&
    frame.contentWindow === destination && destination.origin === origin && destination.location.href === 'about:blank');
  let active = false, closed = false, ready = false, queue, loader, sink, timer, expiresAt = 0, granted, period;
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
    if (live) {
      try { destination[disabled] = true; } catch { /* The child may have detached. */ }
    }
    clearTimeout(timer);
    window.removeEventListener?.('pageshow',watch);
    window.removeEventListener?.('storage',storageChanged);
    document.removeEventListener?.('visibilitychange',watch);
    loader?.remove();
    try { if (queue) queue.length = 0; } catch { /* The queue may have been frozen. */ }
    if (active) {
      try { sink('consent', 'update', denied); } catch { /* Document stays closed. */ }
    }
    active = false;
    seen.clear();
    frame?.remove();
    onStop?.();
  }
  function storageChanged(event){
    if (event.key === null || event.key === 'hfla_measurement_preference_v4') watch();
  }
  function renew(){
    if (!closed || navigator.globalPrivacyControl === true || location.origin !== origin ||
        (allowedPage && !allowedPage())) return;
    if (stage) return createGooglePeriod(settings);
    if (!live || window[disabled] !== true) return;
    // A no-src frame inherits this page's policy. Only the pinned script is
    // loaded, without a Referer. Its disposal cannot navigate the visitor.
    const child = document.createElement('iframe');
    child.hidden = true;
    child.referrerPolicy = 'no-referrer';
    try {
      document.body.appendChild(child);
      if (child.contentDocument && child.contentWindow?.origin === origin &&
          child.contentWindow.location.href === 'about:blank') return createGooglePeriod(settings,child);
    } catch { /* Keep intake available without optional measurement. */ }
    child.remove();
  }
  function valid(){
    if (!active || closed) return false;
    try {
      const saved = JSON.parse(localStorage.getItem('hfla_measurement_preference_v4'));
      const now = Date.now();
      return location.origin === origin && attached() && (!allowedPage || allowedPage()) &&
        navigator.globalPrivacyControl !== true && agent.globalPrivacyControl !== true &&
        (!live || (!destination[disabled] && Object.getOwnPropertyDescriptor(destination,queueName)?.value === queue &&
          typeof queue.push === 'function' && Object.isExtensible(queue) && (!loader || loader.src === script))) &&
        Number.isSafeInteger(saved?.at) && saved.at <= now && now < expiresAt &&
        (saved.period === undefined ? 0 : saved.period) === period &&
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
  let guardedFetch, guardedBeacon;
  function guardCollectors(){
    const nativeFetch = destination.fetch, nativeBeacon = agent.sendBeacon;
    const permits = input => {
      let dest;
      try {
        dest = new URL(typeof input === 'object' && input?.url ? input.url : input, location.origin);
      } catch { return true; } // Native API handles malformed input.
      if (dest.origin === location.origin) return true;
      const gaPath = ['/g/collect','/measurement/conversion'].includes(dest.pathname);
      if (v2 && dest.hostname === 'www.googletagmanager.com') {
        if (!valid() || dest.protocol !== 'https:') return false;
        return dest.searchParams.getAll('id').every(target => target === id || (target === adsId && nativeAds()));
      }
      if (v2 && (['www.googleadservices.com','googleads.g.doubleclick.net','pagead2.googlesyndication.com',
          'ad.doubleclick.net'].includes(dest.hostname) || (dest.hostname === 'www.google.com' && !gaPath))) {
        if (!valid() || !nativeAds() || dest.protocol !== 'https:') return false;
        const conversion = /^\/pagead\/(?:1p-|viewthrough)?conversion\/([^/]+)/.exec(dest.pathname);
        return (!conversion || 'AW-' + conversion[1] === adsId) &&
          dest.searchParams.getAll('label').every(label => adsId + '/' + label === sendTo);
      }
      if (!gaPath) return true;
      if (!valid() || dest.searchParams.getAll('tid').length !== 1 || dest.searchParams.get('tid') !== id) return false;
      const adRequest = dest.pathname === '/measurement/conversion' || dest.hostname === 'stats.g.doubleclick.net';
      return !adRequest || permitsAds(granted);
    };
    if (typeof nativeFetch === 'function' && nativeFetch !== guardedFetch) {
      guardedFetch = destination.fetch = function(input, init){
        // Never forward a late batch or acknowledge it as accepted.
        if (!permits(input)) return Promise.resolve(new Response(null, {status:403}));
        return nativeFetch.call(destination,input,init);
      };
    }
    if (typeof nativeBeacon === 'function' && nativeBeacon !== guardedBeacon) {
      guardedBeacon = agent.sendBeacon = function(url, data){
        return permits(url) && nativeBeacon.call(agent,url,data);
      };
    }
  }
  // Block late batches even when a production document is replayed on another
  // origin, or the visitor has not granted consent in this document.
  if (cpfMode === 'production') guardCollectors();
  if (!stage && !live) return;
  const command = (...args) => valid() && sink(...args) === true;
  // Fixed destination fields only. No click identifiers, passthrough URLs,
  // response fields or arbitrary query keys in the provider command stream.
  function config(ads = false){
    const fields = {...safety, allow_ad_personalization_signals:personalize,
      allow_enhanced_conversions:ads && enhance};
    if (ads) return Object.freeze(fields);
    const labels = campaign?.() ?? {};
    for (const [key,field] of Object.entries({
      utm_source:'campaign_source', utm_medium:'campaign_medium', utm_campaign:'campaign_name',
      utm_term:'campaign_term', utm_content:'campaign_content', utm_id:'campaign_id'
    })) {
      if (Object.hasOwn(labels,key)) fields[field] = labels[key];
    }
    return Object.freeze(fields);
  }
  function destinations(){
    return command('config', id, config()) && (!nativeAds() || command('config', adsId, config(true)));
  }
  function start(){
    if (!command('consent','update',granted) || !command('js',new Date()) || !destinations()) return false;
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
          (LoadEvent && (!(event instanceof LoadEvent) || !event.isTrusted ||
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
    const eligible = live && v2 && permitsAds(policy.consent);
    if (closed || navigator.globalPrivacyControl === true || policy.consent?.analytics_storage !== 'granted' ||
       !Object.keys(denied).every(k => policy.defaults[k] === 'denied') ||
       policy.automaticPageViews || policy.signals ||
       (policy.personalization && (!eligible || policy.consent.ad_personalization !== 'granted')) ||
       (policy.enhancedConversions && !eligible) ||
       !policy.redactAdsData || policy.urlPassthrough) return false;
    const starting = !active;
    if (starting && stage) {
      const slot = Object.getOwnPropertyDescriptor(window, 'hflaGoogleCapture');
      if (!slot || slot.configurable || slot.writable || typeof slot.value !== 'function' ||
          !Object.isFrozen(slot.value)) return false;
      sink = slot.value;
    }
    if (starting && live) {
      if (!script || !queueName || !attached() || queueName in destination || destination[disabled]) return false;
      queue = [];
      destination[queueName] = queue;
      sink = function () { queue.push(arguments); return true; };
    }
    const changed = nativeAds() !== eligible || personalize !== (policy.personalization === true) ||
      enhance !== (policy.enhancedConversions === true);
    granted = policy.consent;
    personalize = policy.personalization === true;
    enhance = policy.enhancedConversions === true;
    period = policy.period ?? 0;
    expiresAt = policy.expiresAt;
    active = true;
    if (!valid()) { stop(); return false; }
    if (starting && (!command('consent','default',denied) ||
        !command('set','ads_data_redaction',true) || !command('set','url_passthrough',false))) return false;
    // Never expose a grant, initialization or event to a still-loading script.
    if (ready && (!command('consent','update',granted) || (changed && !destinations()))) return false;
    if (starting) {
      if (stage && !start()) return false;
      if (live) {
        guardCollectors();
        loader = target.createElement('script');
        loader.async = true;
        loader.referrerPolicy = 'no-referrer';
        loader.src = script;
        loader.onerror = stop;
        loader.onload = loaded;
        target.head.appendChild(loader);
      }
      window.addEventListener('pageshow',watch);
      window.addEventListener('storage',storageChanged);
      document.addEventListener('visibilitychange',watch);
    }
    watch();
    return valid();
  }
  function send(signal, match){
    if (!valid() || !Object.isFrozen(signal)) return false;
    const {name,lead_id,event_id,transaction_id} = signal;
    // A page view or action must never be promoted by a reserved key name.
    // Only the receipt path supplies all three matching identifiers.
    const quote = ['hfla_quote_submit','generate_lead','hire_face_painter_form_submit'].includes(name);
    if (quote !== (lead_id !== undefined) || /^(?:ads_conversion_|conversion$)/i.test(name)) return false;
    const params = {send_to:id};
    if (lead_id !== undefined) {
      if (!ready || !permitsAds(granted) ||
          seen.has(lead_id) || event_id !== lead_id || transaction_id !== lead_id) return false;
      seen.add(lead_id);
      Object.assign(params,{lead_id,event_id,transaction_id});
      if (signal.click_evidence) params.click_evidence = signal.click_evidence;
      if (!command('event','hfla_quote_submit',Object.freeze(params))) return false;
      if (!nativeAds()) return true;
      // Scope the digests to this one Ads conversion. Do not use a global
      // user_data setting, a GA4 parameter or an automatic form listener.
      const conversion = {send_to:sendTo, transaction_id};
      if (enhance && match) {
        const hashes = {};
        for (const key of ['sha256_email_address','sha256_phone_number']) {
          const value = Object.getOwnPropertyDescriptor(match,key)?.value;
          if (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) hashes[key] = value;
        }
        if (Object.hasOwn(hashes,'sha256_email_address')) conversion.user_data = Object.freeze(hashes);
      }
      return command('event','conversion',Object.freeze(conversion));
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
  return Object.freeze({version:1,configure,send,stop,canHandoff,waitForLoad,renew});
};
