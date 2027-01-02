// Trusted operator library only. No HTTP handler, bulk scan, live adapter or
// upload. Each call projects at most one verified CRM milestone into memory.
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { validIntakeEmail, validIntakePhone } from '../src/lib/forms/contact-syntax.ts';
import { adsAllowed } from '../src/lib/outcome-measurement/submission-attribution.ts';
import { buildLeadAttributionRecord, LEAD_ATTRIBUTION_STORAGE_COLUMNS } from '../src/lib/outcome-measurement/attribution-store.ts';
import { makeOfflineOrderId, selectedClickId } from '../src/lib/quote-request/offline-conversion-outbox.ts';

const day = 86_400_000;
const actions = Object.freeze({
  qualified_lead: String(7_678_592_591),
  booked_event: String(7_678_592_807),
});
const plannerId = /^lead_[a-f0-9]{28}$/;
const webId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const held = reason => ({ exported: false, reason });
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');

const pacific = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hourCycle: 'h23', timeZoneName: 'longOffset',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function pacificTime(ms) {
  const p = Object.fromEntries(pacific.formatToParts(ms).map(({ type, value }) => [type, value]));
  if (!/^GMT-0[78]:00$/.test(p.timeZoneName)) throw Error('Unexpected Pacific offset');
  return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second + p.timeZoneName.slice(3);
}

// Require an actual UTC instant. Date.parse alone silently rolls February 30
// into March and accepts dates without a time or an explicit zone.
function instant(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(text)) return NaN;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && new Date(ms).toISOString() === text.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z') ? ms : NaN;
}

function milestone(input) {
  const { website_lead_id: id, event_name: event } = input;
  if (typeof id !== 'string' || !(plannerId.test(id) || webId.test(id))) return held('invalid_lead_id');
  if (typeof event !== 'string' || !Object.hasOwn(actions, event)) return held('unsupported_event');
  if (input.verified !== true || input.is_internal_test !== false || input.duplicate_of_lead_id !== null ||
      input.refunded !== false || input.invalidated !== false) return held('ineligible_outcome');
  const booked = event === 'booked_event';
  const cents = booked ? input.contracted_service_value_cents : 0;
  if (booked && (input.currency_code !== 'USD' || input.excludes_tax_and_tips !== true ||
      !Number.isSafeInteger(cents) || cents <= 0 || Math.round((cents / 100) * 100) !== cents)) {
    return held('invalid_service_value');
  }
  const time = instant(booked ? input.booking_committed_at : input.first_qualified_at);
  if (!Number.isFinite(time)) return held('invalid_event_time');
  const order = makeOfflineOrderId(id, event);
  if (order.length > 64) return held('invalid_order_id');
  return { id, event, time, order, value: cents / 100 };
}

// Project only the fields needed to corroborate the immutable receipt. Do not
// read free text, notification payloads, the quote projection or the old queue.
const receiptQuery = `SELECT website_lead_id, route, received_at, source_page,
  json_extract(canonical_payload_json,'$.createdAt') AS createdAt,
  json_extract(canonical_payload_json,'$.endpoint') AS endpoint,
  json_extract(canonical_payload_json,'$.wave4') AS attribution,
  json_extract(canonical_payload_json,'$.sourceConfidence') AS sourceConfidence,
  json_extract(canonical_payload_json,'$.gclid') AS gclid,
  json_extract(canonical_payload_json,'$.gbraid') AS gbraid,
  json_extract(canonical_payload_json,'$.wbraid') AS wbraid,
  json_extract(canonical_payload_json,'$.submitGclid') AS submitGclid,
  json_extract(canonical_payload_json,'$.submitGbraid') AS submitGbraid,
  json_extract(canonical_payload_json,'$.submitWbraid') AS submitWbraid,
  CASE WHEN ? = 1 THEN json_extract(canonical_payload_json,'$.email') END AS email,
  CASE WHEN ? = 1 THEN json_extract(canonical_payload_json,'$.phone') END AS phone
  FROM website_intake WHERE website_lead_id = ?
  AND json_extract(canonical_payload_json,'$.leadId') = website_lead_id
  AND json_extract(canonical_payload_json,'$.sourcePage') = source_page
  AND json_type(canonical_payload_json,'$.isInternalTest') = 'false'
  AND json_type(canonical_payload_json,'$.duplicateOfLeadId') = 'null'
  AND json_type(canonical_payload_json,'$.consentAcknowledgement') = 'true'
  AND json_extract(canonical_payload_json,'$.wave4.consent.ad_storage') = 'granted'
  AND json_extract(canonical_payload_json,'$.wave4.consent.ad_user_data') = 'granted'
  AND (json_type(canonical_payload_json,'$.intakeV2') IS NULL OR
    (json_extract(canonical_payload_json,'$.intakeV2.version') = '2'
     AND json_extract(canonical_payload_json,'$.intakeV2.inquiryType') = 'quote'))
  LIMIT 2`;

// Look up both possible namespaces by ID before accepting the route-specific
// one. A second identity or a missing audit must never silently disappear.
const captureQuery = `SELECT ${LEAD_ATTRIBUTION_STORAGE_COLUMNS.map(key => 'a.' + key).join(', ')},
  l.record_sha256 AS audit_digest,
  l.capture_state AS audit_state, l.created_at AS audit_created,
  l.has_gclid, l.has_gbraid, l.has_wbraid
  FROM lead_attribution_v1 a LEFT JOIN lead_attribution_insert_audit_v1 l
  USING(source_system, source_lead_id) WHERE a.source_lead_id = ?
  AND (SELECT count(*) FROM lead_attribution_insert_audit_v1 WHERE source_lead_id = a.source_lead_id) = 1
  LIMIT 2`;

async function one(db, query, ...args) {
  const result = await db.prepare(query).bind(...args).all();
  if (result.success !== true || result.error || !Array.isArray(result.results) || result.results.length !== 1 ||
      (result.meta?.rows_written ?? 0) !== 0) return null;
  return result.results[0];
}

async function corroborates(row, receipt, system, click) {
  if (!row || row.source_system !== system || row.source_lead_id !== receipt.website_lead_id ||
      row.submitted_at !== receipt.received_at || row.source_page !== receipt.source_page ||
      row.capture_state !== 'CAPTURED' || row.audit_state !== row.capture_state ||
      row.audit_digest !== row.record_sha256 || row.audit_created !== row.created_at) return false;
  for (const key of ['gclid', 'gbraid', 'wbraid']) {
    if (row[key] !== click[key] || row['has_' + key] !== Number(Boolean(click[key]))) return false;
  }
  const canonical = await buildLeadAttributionRecord(row, row.created_at);
  return LEAD_ATTRIBUTION_STORAGE_COLUMNS.every(key => row[key] === canonical[key]);
}

function emailHash(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.toLowerCase().replace(/\s/g, '');
  if (!validIntakeEmail(email)) return null;
  const [local, domain] = email.split('@');
  // Data Manager additionally strips aliases. The browser keeps them.
  const name = domain === 'gmail.com' || domain === 'googlemail.com'
    ? local.split('+', 1)[0].replace(/\./g, '') : local;
  return name ? digest(name + '@' + domain) : null;
}

// Geographic calling codes from the ITU E.164 list. Exclude shared services,
// reserved codes and ambiguous local numbers. No subscriber lookup.
const international = new Set((
  '7 20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 ' +
  '60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98 ' +
  '211 212 213 216 218 220 221 222 223 224 225 226 227 228 229 230 231 232 233 234 235 236 237 238 239 ' +
  '240 241 242 243 244 245 246 247 248 249 250 251 252 253 254 255 256 257 258 260 261 262 263 264 265 ' +
  '266 267 268 269 290 291 297 298 299 350 351 352 353 354 355 356 357 358 359 370 371 372 373 374 375 ' +
  '376 377 378 380 381 382 383 385 386 387 389 420 421 423 500 501 502 503 504 505 506 507 508 509 ' +
  '590 591 592 593 594 595 596 597 598 599 670 672 673 674 675 676 677 678 679 680 681 682 683 685 ' +
  '686 687 688 689 690 691 692 850 852 853 855 856 880 886 960 961 962 963 964 965 966 967 968 970 ' +
  '971 972 973 974 975 976 977 992 993 994 995 996 998'
).split(' '));

function phoneHash(raw) {
  if (typeof raw !== 'string' || !validIntakePhone(raw.trim())) return null;
  const digits = raw.replace(/\D/g, '');
  const explicit = raw.trim().startsWith('+');
  const number = !explicit && digits.length === 10 ? '1' + digits : digits;
  if (number.startsWith('1')) return /^1[2-9]\d{2}[2-9]\d{6}$/.test(number) ? digest('+' + number) : null;
  if (!explicit || !/^[2-9]\d{7,14}$/.test(number)) return null;
  return [1, 2, 3].some(n => international.has(number.slice(0, n))) ? digest('+' + number) : null;
}

// Reserve before returning a row. A crash, partial file or ambiguous result
// blocks retries until a private operator reconciles the original reservation.
// The pre-provisioned private directory holds only opaque digests.
function reserve(directory, row) {
  if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) return 'manifest_unavailable';
  const path = join(directory, digest(row.order_id) + '.claim');
  const fingerprint = digest(JSON.stringify(row));
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST' || !lstatSync(path).isFile()) return 'manifest_unavailable';
    const prior = readFileSync(path, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(prior)) return 'manifest_uncertain';
    return prior === fingerprint ? 'duplicate_order' : 'changed_payload';
  }
  try {
    writeFileSync(fd, fingerprint);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return null;
}

async function permission(resolve, id, clock) {
  const auth = await resolve(id);
  return auth?.website_lead_id === id && auth.purpose === 'measurement' && auth.globalPrivacyControl === false &&
    Number.isSafeInteger(auth.expiresAt) && auth.expiresAt > clock() && auth.consent && adsAllowed(auth.consent)
    ? { personalize: auth.consent.ad_personalization === 'granted' } : null;
}

function windowFailure(now, time, click, enhanced) {
  if (!Number.isSafeInteger(now) || time > now) return 'invalid_event_time';
  if (now - click > 90 * day) return 'click_window_expired';
  if (enhanced && now - click > 63 * day) return 'enhanced_window_expired';
  return null;
}

// The caller owns the verified CRM adapter, current authorization resolver
// and private persistent manifest. No implicit downgrade to a different mode.
export async function exportOfflineConversion({
  env, outcome, destination, currentAuthorization, manifestDirectory, clock = Date.now,
}) {
  try {
    const event = milestone(outcome);
    if (event.reason) return event;
    const { id, time, order, value } = event;
    const { mode, supportsBraid } = destination;
    if (!['enhanced', 'click'].includes(mode) || typeof supportsBraid !== 'boolean') return held('invalid_destination');
    const enhanced = mode === 'enhanced';
    const intake = env.QUOTE_REQUESTS_D1 ?? env.AVAILABILITY_D1;
    const sidecar = env.OUTCOME_MEASUREMENT_D1;
    if (!intake || !sidecar || intake === sidecar) return held('missing_bindings');
    const initial = await permission(currentAuthorization, id, clock);
    if (!initial) return held('current_consent_missing');
    const receipt = await one(intake, receiptQuery, Number(enhanced), Number(enhanced), id);
    if (!receipt || receipt.website_lead_id !== id || receipt.createdAt !== receipt.received_at) {
      return held('receipt_ineligible');
    }
    const planner = plannerId.test(id);
    if (receipt.route !== (planner ? '/api/quote-request' : '/api/lead') ||
        receipt.endpoint !== (planner ? 'quote-request' : 'lead-adapter')) return held('route_conflict');
    const click = selectedClickId({ ...receipt, wave4: JSON.parse(receipt.attribution) }, supportsBraid);
    if (click.reason) return held(click.reason);
    const submitted = instant(receipt.received_at);
    if (!Number.isFinite(submitted) || time < submitted) return held('invalid_event_time');
    const expired = windowFailure(clock(), time, click.at, enhanced);
    if (expired) return held(expired);
    const capture = await one(sidecar, captureQuery, id);
    const system = planner ? 'HFLA_PLAN_MY_PARTY' : 'HFLA_WEB_LEAD';
    if (!await corroborates(capture, receipt, system, click)) return held('attribution_conflict');

    const current = await permission(currentAuthorization, id, clock);
    if (!current) return held('current_consent_missing');
    const late = windowFailure(clock(), time, click.at, enhanced);
    if (late) return held(late);
    const email = enhanced ? emailHash(receipt.email) : null;
    const phone = enhanced ? phoneHash(receipt.phone) : null;
    if (enhanced && !email && !phone) return held('missing_match_data');
    const row = Object.freeze({
      conversion_action_id: actions[event.event],
      gclid: click.gclid, gbraid: click.gbraid, wbraid: click.wbraid,
      sha256_email_address: email, sha256_phone_number: phone,
      conversion_time_pacific: pacificTime(time), conversion_value: value,
      currency_code: 'USD', order_id: order, event_source: 'WEB',
      ad_user_data: 'GRANTED',
      ad_personalization: click.consent.ad_personalization === 'granted' && initial.personalize && current.personalize
        ? 'GRANTED' : 'DENIED',
      hash_encoding: 'HEX',
    });
    const blocked = reserve(manifestDirectory, row);
    return blocked ? held(blocked) : { exported: true, row };
  } catch {
    // D1, resolver and filesystem failures can carry sensitive values.
    return held('projection_unavailable');
  }
}
