// Shared wire contract. Both server routes run this independently of the browser.
export type ConsentState = 'granted' | 'denied';
export type MeasurementConsent = Record<
  'ad_storage' | 'analytics_storage' | 'ad_user_data' | 'ad_personalization',
  ConsentState
>;
export type AttributionTouch = { at: number; params: Record<string, string> };
export type SubmissionAttribution = {
  consent: MeasurementConsent;
  first: AttributionTouch | null;
  latest: AttributionTouch | null;
  // A one-way veto in transit. The receipt records only source confidence.
  attributionConflict?: boolean;
};

export const TOUCH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CLICK_KEYS = new Set(['gclid', 'gbraid', 'wbraid']);
const UTM_KEYS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
]);
const MARKETING_TEXT = /^[A-Za-z0-9][A-Za-z0-9._~ -]{0,255}$/;
const OPAQUE_VALUE = /^[A-Za-z0-9._~-]{1,256}$/;
const PERSONAL_OR_PAYMENT = /(?:^|[._~ -])(?:e?mail|phone|mobile|address|name|child|dob|card|payment|secret|password|token|stripe)(?:$|[._~ -])/i;
const PHONE_LIKE = /(?:\d[ .-]*){10,}/;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function normalizeRequestId(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null;
}

export function adsAllowed(consent: MeasurementConsent): boolean {
  return consent.ad_storage === 'granted' && consent.ad_user_data === 'granted';
}

export function measurementAllowed(consent: MeasurementConsent): boolean {
  return adsAllowed(consent) || consent.analytics_storage === 'granted';
}

function touch(value: unknown, consent: MeasurementConsent, now: number): AttributionTouch | null {
  const { at, params } = object(value);
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at > now || now - at >= TOUCH_TTL_MS) return null;
  const clean: Record<string, string> = {};
  let gadKeys = 0;
  for (const [key, raw] of Object.entries(object(params))) {
    if (typeof raw !== 'string' || raw.length > 256 || PERSONAL_OR_PAYMENT.test(raw)) continue;
    if (CLICK_KEYS.has(key) && adsAllowed(consent) && OPAQUE_VALUE.test(raw)) {
      clean[key] = raw;
    } else if (/^gad_[a-z][a-z0-9_]{0,39}$/i.test(key) && !PERSONAL_OR_PAYMENT.test(key)
        && adsAllowed(consent) && OPAQUE_VALUE.test(raw) && gadKeys < 16) {
      clean[key.toLowerCase()] = raw;
      gadKeys++;
    } else if (UTM_KEYS.has(key) && consent.analytics_storage === 'granted'
        && MARKETING_TEXT.test(raw) && !PHONE_LIKE.test(raw)) {
      clean[key] = raw;
    }
  }
  return Object.keys(clean).length ? { at, params: clean } : null;
}

export function sanitizeSubmissionAttribution(value: unknown, now = Date.now()): SubmissionAttribution {
  const raw = object(value);
  const flags = object(raw.consent);
  const consent: MeasurementConsent = {
    ad_storage: flags.ad_storage === 'granted' ? 'granted' : 'denied',
    analytics_storage: flags.analytics_storage === 'granted' ? 'granted' : 'denied',
    ad_user_data: flags.ad_user_data === 'granted' ? 'granted' : 'denied',
    ad_personalization: flags.ad_personalization === 'granted' ? 'granted' : 'denied',
  };
  const first = touch(raw.first, consent, now);
  const latest = touch(raw.latest, consent, now);
  const result = first && latest && first.at > latest.at
    ? { consent, first: null, latest: null } : { consent, first, latest };
  if (Object.getOwnPropertyDescriptor(raw, 'attributionConflict')?.value !== true) return result;

  // Legacy adapters share this parser. A browser veto must survive even
  // when neither visit survived filtering. Keep unrelated analytics labels,
  // never copied click values, including echoes across the two visits.
  const identifiers: string[] = [];
  for (const snapshot of [raw.first, raw.latest]) {
    const params = object(object(snapshot).params);
    for (const key of CLICK_KEYS) {
      const id = params[key];
      if (typeof id === 'string' && OPAQUE_VALUE.test(id)) identifiers.push(id.toLowerCase());
    }
  }
  for (const position of ['first', 'latest'] as const) {
    const params = result[position]?.params;
    if (!params) continue;
    for (const [key, label] of Object.entries(params)) {
      if (!UTM_KEYS.has(key) || identifiers.some(id => label.toLowerCase().includes(id))) delete params[key];
    }
    if (!Object.keys(params).length) result[position] = null;
  }
  return { ...result, attributionConflict: true };
}

// Source is an operational form location. Never copy a query, fragment, external
// origin, encoded path, email or arbitrary text into an operational record.
export function formPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  if (!raw.startsWith('/') && !/^https:\/\/(?:www\.)?happyfacesla\.com(?:\/|$)/i.test(raw)) return null;
  try {
    const url = new URL(raw, 'https://www.happyfacesla.com');
    if (!['https://happyfacesla.com', 'https://www.happyfacesla.com'].includes(url.origin)) return null;
    return /^\/[a-z0-9/_-]{0,255}$/i.test(url.pathname) && !PHONE_LIKE.test(url.pathname)
      ? url.pathname
      : null;
  } catch {
    return null;
  }
}

export function formSource(input: Record<string, unknown>, request?: Request): string | null {
  const explicit = input.sourcePage || input.source_page || input.source_path;
  if (explicit) return formPath(explicit);
  const referer = request?.headers.get('referer') || request?.headers.get('referrer');
  if (!request || !referer) return null;
  try {
    const url = new URL(referer);
    return url.origin === new URL(request.url).origin ? formPath(url.pathname) : null;
  } catch {
    return null;
  }
}

// No fallback to raw top-level identifiers. A single selected touch supplies
// every mapped field. In particular, never mix a previous GCLID into a WBRAID.
export function attributionFields(attribution: SubmissionAttribution) {
  const latest = attribution.latest?.params ?? {};
  const first = attribution.first?.params ?? {};
  return {
    wave4: attribution,
    gclid: latest.gclid ?? null,
    gbraid: latest.gbraid ?? null,
    wbraid: latest.wbraid ?? null,
    utmSource: latest.utm_source ?? null,
    utmMedium: latest.utm_medium ?? null,
    utmCampaign: latest.utm_campaign ?? null,
    utmTerm: latest.utm_term ?? null,
    utmContent: latest.utm_content ?? null,
    firstGclid: first.gclid ?? null,
    firstGbraid: first.gbraid ?? null,
    firstWbraid: first.wbraid ?? null,
    firstUtmSource: first.utm_source ?? null,
    firstUtmMedium: first.utm_medium ?? null,
    firstUtmCampaign: first.utm_campaign ?? null,
    firstUtmTerm: first.utm_term ?? null,
    firstUtmContent: first.utm_content ?? null,
    submitGclid: latest.gclid ?? null,
    submitGbraid: latest.gbraid ?? null,
    submitWbraid: latest.wbraid ?? null,
    submitUtmSource: latest.utm_source ?? null,
    submitUtmMedium: latest.utm_medium ?? null,
    submitUtmCampaign: latest.utm_campaign ?? null,
    submitUtmTerm: latest.utm_term ?? null,
    submitUtmContent: latest.utm_content ?? null,
    fbclid: null,
    msclkid: null,
  };
}
