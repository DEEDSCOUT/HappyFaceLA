import type { D1Database } from '../booking/availability-types.ts';
import { attributionPathOnly } from '../outcome-measurement/attribution-store.ts';
import { adsAllowed } from '../outcome-measurement/submission-attribution.ts';
import type { ConversionHandoffEnv } from '../outcome-measurement/conversion-handoff.ts';
import type { V2ChallengeEnv } from '../forms/challenge-v2.ts';
import { publicSlugs } from '../forms/gallery-slugs.ts';
import {
  admitPrivate, finishPrivate, privatePair, recoverPrivate, markRestored, verifiedReceipt, reopenSettled,
  type Copy, type Prepared, type PrivateStores,
} from './intake-continuity.ts';
import { makeCandidate } from './intake-effects.ts';
import { protectedBatch, recentInquirySql, recentInquiryValues } from './cutover-admission.ts';
import { dispatchProofs, type DispatchProofs } from './intake-callback.ts';
import {
  validateLeadNotificationPayload,
  type CanonicalPlanMyPartyLead,
} from './canonical-lead.ts';

export type IntakeEnv = ConversionHandoffEnv & V2ChallengeEnv & PrivateStores & {
  HFLA_INTAKE_V2_ENABLED?: string;
  HFLA_CAPTURE_CUTOVER?: string;
  AVAILABILITY_D1?: D1Database;
  PHASE2A_DISPATCH_ENABLED?: string;
  MAKE_WEBHOOK_API_KEY?: string;
  MAKE_CALLBACK_API_KEY?: string;
  MAKE_CALLBACK_PROOF_KEY?: string;
  QUOTE_REQUEST_MAKE_WEBHOOK_URL?: string;
  QUOTE_REQUEST_MAKE_SHARED_SECRET?: string;
};

type Receipt = { website_lead_id: string; request_fingerprint: string };
type Dispatch = 'disabled' | 'dispatching' | 'accepted' | 'failed' | 'unknown';
type DeliveryCode = 'configuration' | 'http_error' | 'ack_unknown' | null;
type IntakeRequest = {
  route: '/api/lead' | '/api/quote-request';
  raw: object;
  clientKey: unknown;
  // Set only by the adapter's native Request check, never from submitted fields.
  native?: boolean;
  canary?: {run: string; expires: number};
  canonical: CanonicalPlanMyPartyLead;
  onStored?: () => Promise<void>;
};

const DAY = 86_400_000;
const iso = () => new Date().toISOString();

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

// V2 compares exactly the submitted inquiry fields, including full notes and
// the selected offer. The validated form path is compared separately. Unknown
// fields may veto attribution, but cannot change who owns a receipt.
const V2_INQUIRY_FIELDS = new Set([
  'intakeVersion', 'inquiryType', 'firstName', 'lastName', 'email', 'phone', 'preferredContactMethod',
  'specialRequests', 'consent', 'honeypot', 'selectedPackage', 'quotePolicy', 'coverageChoice', 'coverageChoices',
  'services', 'eventType', 'eventDate', 'startTime', 'endTime', 'timeUnsure', 'locationMode', 'street', 'city',
  'state', 'zip', 'venueName', 'countMode', 'children', 'allServices', 'staffingModel', 'gallerySlugs', 'lookbook_inspirations',
]);

async function fingerprint(input: IntakeRequest, legacy = false): Promise<string> {
  const v2 = !legacy && input.canonical.intakeV2?.version === '2';
  const fields = Object.fromEntries(Object.entries(input.raw).filter(([key]) => v2
    ? V2_INQUIRY_FIELDS.has(key)
    : !/^(wave4|campaign|quoteRequestIdempotencyKey|submittedAt|submitted_at|sourcePage|source_page|lead_source|(?:first_|submit_)?(?:utm_.*|gad_.*|campaign_content|gclid|gbraid|wbraid|fbclid|msclkid|landing_page|source_path|referrer))$/.test(key)));
  if (v2) {
    // Compare the selection before display redaction. Attribution can change
    // which slugs are safe to display, never which ones were submitted.
    if (input.canonical.intakeV2?.inquiryType === 'quote' &&
        (fields.gallerySlugs != null || fields.lookbook_inspirations != null)) {
      fields.gallerySlugs = publicSlugs(fields);
    } else delete fields.gallerySlugs;
    delete fields.lookbook_inspirations;
  }
  const content = JSON.stringify([input.route, input.canonical.sourcePage, fields], (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  });
  return digest(content);
}

export function pathOnly(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, 'https://origin.invalid');
    return /^https?:$/.test(url.protocol) ? attributionPathOnly(url.pathname) : null;
  } catch {
    return null;
  }
}

function response(body: object, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

export function intakeFailure(status = 503): Response {
  const message = status === 409 ? 'Request changed. Please start a new inquiry.'
    : status === 400 ? 'Please check your request.' : 'We could not save your request. Please retry.';
  return response({
    ok: false, received: false, persisted: false, conversion_eligible: false, ownerNotificationQueued: false,
    ownerNotificationSent: false, sheetWritten: false, crmPosted: false, message, error: message,
  }, status);
}

async function signature(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  return Array.from(new Uint8Array(signed), b => b.toString(16).padStart(2, '0')).join('');
}

async function dispatchOnce(env: IntakeEnv, candidate: Record<string, unknown>, proofs: DispatchProofs):
Promise<[Dispatch, DeliveryCode]> {
  if (proofs === null) return ['failed', 'configuration'];
  let target: URL;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-lead-source': candidate.source_endpoint === 'lead-adapter'
      ? 'happyfacesla-cloudflare-pages' : 'happyfacesla-plan-my-party',
  };
  const body = JSON.stringify(proofs ? { ...candidate, ...proofs } : candidate);
  try {
    target = new URL(env.QUOTE_REQUEST_MAKE_WEBHOOK_URL ?? '');
    if (target.protocol !== 'https:' || target.username || target.password) return ['failed', 'configuration'];
    // Require native auth at cutover even if the key binding disappears.
    // Missing dispatch setting disables transport. Only explicit 'true' is legacy.
    const apiKey = env.MAKE_WEBHOOK_API_KEY;
    if (env.PHASE2A_DISPATCH_ENABLED === 'native' || apiKey !== undefined) {
      if (typeof apiKey !== 'string' || !/^[!-~]{1,512}$/.test(apiKey) ||
        !/^hook(?:\.[a-z0-9-]+)?\.make\.com$/.test(target.hostname) ||
        target.port || target.search || target.hash || !/^\/[a-zA-Z0-9_-]+$/.test(target.pathname)) {
        return ['failed', 'configuration'];
      }
      headers['x-make-apikey'] = apiKey;
    } else if (env.QUOTE_REQUEST_MAKE_SHARED_SECRET) {
      headers['x-signature-sha256'] = await signature(env.QUOTE_REQUEST_MAKE_SHARED_SECRET, body);
    }
  } catch {
    return ['failed', 'configuration'];
  }
  try {
    const result = await fetch(target.href, {
      // workerd rejects redirect: 'error'. Never forward the key. A 3xx is a failed dispatch.
      method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(5000),
    });
    return result.ok ? ['accepted', null] : ['failed', 'http_error'];
  } catch {
    return ['unknown', 'ack_unknown'];
  }
}

async function duplicateReceipt(db: D1Database, id: string): Promise<Response> {
  const snapshot = await db.prepare(
    "SELECT effect FROM website_intake_effects WHERE website_lead_id = ? AND state = 'confirmed'",
  ).bind(id).all<{ effect: string }>();
  return success(id, true, new Set((snapshot.results ?? []).map(row => row.effect)));
}

function success(id: string, duplicate: boolean, confirmed = new Set<string>(), eligible = false): Response {
  return response({
    ok: true, received: true, persisted: true, leadId: id, lead_id: id, website_lead_id: id, duplicate,
    conversion_eligible: !duplicate && eligible,
    notification_ack: confirmed.has('owner'), sheet_ack: confirmed.has('sheet'), crm_ack: confirmed.has('crm'),
    delivery_verified: confirmed.has('owner') && confirmed.has('sheet') && confirmed.has('crm'),
    ownerNotificationQueued: true, ownerNotificationSent: confirmed.has('owner'),
    sheetWritten: confirmed.has('sheet'), crmPosted: confirmed.has('crm'),
    message: 'Your request was received.',
  });
}

function checkRequest(): Response {
  return response({
    ok: false, received: false, persisted: false, conversion_eligible: false,
    ownerNotificationQueued: false, ownerNotificationSent: false, sheetWritten: false, crmPosted: false,
    error: 'check_request', message: 'Please use the original tab or contact us to check before sending again.',
  }, 409);
}

export async function persistIntake(env: IntakeEnv, input: IntakeRequest): Promise<Response> {
  const db = env.QUOTE_REQUESTS_D1 ?? env.AVAILABILITY_D1;
  const { canonical, clientKey, route } = input;
  const candidate = makeCandidate(canonical);
  if (!validateLeadNotificationPayload(candidate).ok) return intakeFailure(400);
  if (clientKey !== undefined && clientKey !== null && clientKey !== '' &&
      (typeof clientKey !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(clientKey))) {
    return intakeFailure(400);
  }
  const protectedV2 = env.HFLA_CAPTURE_CUTOVER === '2' && canonical.intakeV2?.version === '2';
  // The admission service is a private, independently provisioned pair.
  // No request header or submitted field can enable it. A partial binding
  // never silently falls through to direct receipt or transport.
  if (!input.canary && (env.INTAKE_CONTINUITY_D1 !== undefined || env.INTAKE_RESCUE_D1 !== undefined)) {
    if (!protectedV2) return intakeFailure();
    try {
      const keyed = typeof clientKey === 'string' && clientKey.length > 0;
      const currentHash = await fingerprint(input);
      const separate = keyed && /^qrq_[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/.test(clientKey);
      let legacyClear = !keyed || route !== '/api/quote-request';
      if (!legacyClear && db && typeof clientKey === 'string') {
        // Never retain the original capability to do this lookup later.
        // An unverified pre-migration key requires private reconciliation.
        try {
          legacyClear = !await db.prepare('SELECT 1 FROM quote_requests WHERE idempotency_key = ?')
            .bind(clientKey).first();
        } catch { /* retain the copy but withhold recovery */ }
      }
      const identity: Prepared = {
        currentHash, historical: await fingerprint(input, true),
        contentHash: await digest('hfla:private-intake-content:v2:' + currentHash),
        key: keyed ? 'request_' + await digest(clientKey) : 'content_' + canonical.leadId,
        review: keyed && !separate, legacyClear,
        enabled: env.PHASE2A_DISPATCH_ENABLED === 'native' || env.PHASE2A_DISPATCH_ENABLED === 'true',
        auditId: keyed && !separate ? 'audit_' + await digest('hfla:intake-retry-rejected:v1:' + clientKey) : null,
      };
      const admission = await admitPrivate(env, db, { route, identity, canonical });
      if (admission.kind === 'refused') return checkRequest();
      if (admission.kind === 'held') return intakeFailure(409);
      if (admission.kind !== 'receive' || !db) return intakeFailure();
      const copy = admission.record;
      if (!copy.identity.legacyClear || (copy.identity.enabled &&
          !['true','native'].includes(env.PHASE2A_DISPATCH_ENABLED ?? ''))) return intakeFailure();
      const replay: IntakeRequest = { canonical: copy.canonical, route: copy.route, raw: {}, clientKey: null };
      const result = await storeIntake(env, admission.retry ? replay : input, copy.identity);
      const receipt = await finalize(env, db, copy, result);
      if (result.status === 200 && receipt?.dispatch_state === 'disabled') {
        const body = await result.clone().json() as Record<string,unknown>;
        return response({ ...body, ownerNotificationQueued: false });
      }
      return result;
    } catch { return intakeFailure(); }
  }
  return storeIntake(env, input);
}

async function finalize(env: IntakeEnv, db: D1Database, copy: Copy, response: Response) {
  const pair = privatePair(env, db);
  if (!pair) throw Error('Missing continuity pair');
  const ticket = copy.canonical.leadId;
  if (response.status === 200) {
    const data = await response.clone().json() as {lead_id?:string};
    if (!data.lead_id) throw Error('Missing owner receipt');
    const row = await verifiedReceipt(db, copy, data.lead_id);
    if (!row) throw Error('Missing operational record');
    if (row.website_lead_id !== ticket && JSON.parse(row.canonical_payload_json).restoredIntake === 1 &&
        !await reopenSettled(pair,db,row.website_lead_id)) throw Error('Original recovery not verified');
    await markRestored(pair,copy,row);
    await finishPrivate(pair, ticket, 'settled');
    return row;
  } else if (response.status === 409) {
    // An overlapping keyless restorer may have won the same transaction.
    // Only the private operation can settle it. Never reveal that receipt
    // to an unowned request, or turn it into a rejected ticket.
    const exact = await verifiedReceipt(db,copy,ticket);
    if (exact) {
      await markRestored(pair,copy,exact);
      await finishPrivate(pair,ticket,'settled');
      return exact;
    }
    const result = await response.clone().json() as { error?: string };
    await finishPrivate(pair, ticket, result.error === 'check_request' ? 'refused' : 'held');
  }
}

// Internal operation by exact server ticket. No public route, customer
// credential, owner notification, optional measurement or automatic retry.
// A pending effect still needs independent destination reconciliation.
export async function resumePrivateIntake(env: IntakeEnv, ticket: string):
Promise<'review' | 'settled' | 'stored' | 'pending'> {
  const db = env.QUOTE_REQUESTS_D1 ?? env.AVAILABILITY_D1;
  const pair = privatePair(env, db);
  if (!db || !pair || typeof ticket !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(ticket)) return 'review';
  try {
    const check = await recoverPrivate(pair, ticket);
    if (check.kind === 'settled') return await reopenSettled(pair,db,ticket) ? 'settled' : 'review';
    if (check.kind !== 'receive') return 'review';
    const copy = check.record;
    const { identity, canonical, route } = copy;
    if (!identity.legacyClear || !validateLeadNotificationPayload(makeCandidate(canonical)).ok) return 'review';
    // An interrupted commit might already have an owner. Read it by the
    // server's original ticket before resuming, especially for keyless forms.
    const prior = await verifiedReceipt(db,copy,ticket);
    if (prior) {
      await markRestored(pair,copy,prior);
      await finishPrivate(pair, ticket, 'settled');
      return 'settled';
    }
    const isolated: IntakeEnv = { AVAILABILITY_D1: db, HFLA_CAPTURE_CUTOVER: '2' };
    const result = await storeIntake(isolated, { route, canonical, raw: {}, clientKey: null }, identity, true);
    if (result.status === 200) {
      const receipt = await result.clone().json() as { lead_id?: string; duplicate?: boolean };
      if (!receipt.lead_id) return 'review';
      await finalize(env, db, copy, result);
      return receipt.duplicate ? 'settled' : 'stored';
    }
    if (result.status === 409) {
      return await finalize(env, db, copy, result) ? 'settled' : 'review';
    }
    return 'pending';
  } catch { return 'review'; }
}

async function storeIntake(env: IntakeEnv, input: IntakeRequest, prepared?: Prepared, restoring = false): Promise<Response> {
  const db = env.QUOTE_REQUESTS_D1 ?? env.AVAILABILITY_D1;
  if (!db) return intakeFailure();
  const { canonical, clientKey, route } = input;
  const candidate = makeCandidate(canonical);
  const id = canonical.leadId;
  const enabled = !restoring && (!prepared || prepared.enabled) &&
    (env.PHASE2A_DISPATCH_ENABLED === 'native' || env.PHASE2A_DISPATCH_ENABLED === 'true');
  let proofs: DispatchProofs;
  try {
    const rawKey = typeof clientKey === 'string' ? clientKey : '';
    const keyed = prepared ? prepared.key.startsWith('request_') : rawKey.length > 0;
    const protectedV2 = env.HFLA_CAPTURE_CUTOVER === '2' && canonical.intakeV2?.version === '2';
    const currentHash = prepared?.currentHash ?? await fingerprint(input);
    // A stale JSON handler falls back to a content SELECT even if its INSERT
    // never ran. Newly protected keyless receipts must not match that SELECT.
    const contentHash = prepared?.contentHash ?? (protectedV2 ? await digest('hfla:private-intake-content:v2:' + currentHash) : currentHash);
    const hash = keyed ? currentHash : contentHash;
    // A private request capability never comes from a field or a forwarded header.
    // One unique receipt per run, across isolates. Check expiry inside the write as
    // well as at authentication so a stalled replay cannot outlive cleanup.
    const permit = input.canary;
    if (permit && (keyed || route !== '/api/lead' || !canonical.isInternalTest ||
        !/^[a-f0-9]{24}$/.test(permit.run) || !Number.isSafeInteger(permit.expires))) return intakeFailure();
    const key = prepared?.key ?? (permit ? 'canary_' + permit.run : keyed ? 'request_' + await digest(rawKey) : 'content_' + id);
    const cutoff = new Date(Date.parse(canonical.createdAt) - DAY).toISOString();
    // The old form generated UUIDv4 or 16 random bytes independently per tab.
    // A different key never owns the first receipt. A matching inquiry can
    // only stop a second write and ask for review. Our UUIDv8 namespace marks
    // a deliberate separate inquiry, never authority to read a prior result.
    const review = prepared ? prepared.review : keyed && canonical.intakeV2?.version === '2' &&
      (protectedV2 || /^qrq_(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.test(rawKey)) &&
      !/^qrq_[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/.test(rawKey);
    const privateContent = protectedV2 && !keyed;
    const historical = prepared?.historical ?? (review || privateContent ? await fingerprint(input, true) : '');
    const comparison = protectedV2 && (review || privateContent)
      ? recentInquiryValues(canonical, route, cutoff, currentHash, historical, contentHash)
      : review ? [cutoff, hash, historical] : [];
    // Only the unconfigured profile releases an unseen key after a claim.
    // A claim cannot disclose whether a different attempt is still in flight.
    // Consent and permit issuance prove nothing. A deployment without the
    // optional ledger still accepts a first request and guards later retries.
    const tables = review ? await db.prepare(
      "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='web_conversion_handoffs_v1') AS ledger, " +
      "EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='slot_audit_log') AS audit",
    ).first<{ ledger: number; audit: number }>() : null;
    if (review && (!tables || (protectedV2 && !tables.audit))) return intakeFailure();
    // A rejected key cannot become a new request when an earlier reply is
    // acknowledged later. Store only a domain-separated digest of the random
    // key. It identifies a rejection, never a customer or a prior receipt.
    // Standalone stores without 0001 retain the old single-write behavior.
    // Release qualification requires the audit table and atomic D1 batches.
    const auditId = prepared ? prepared.auditId : tables?.audit ? 'audit_' + await digest('hfla:intake-retry-rejected:v1:' + rawKey) : null;
    const rejected = "SELECT 1 FROM slot_audit_log WHERE audit_id=?";
    // An explicit independent booking recorded while its sibling was still
    // pending does not veto recovery of that one specific older ticket.
    const independent = prepared && (review || privateContent);
    if (independent) comparison.push(id);
    const uncertain = protectedV2 ? recentInquirySql + (independent
      ? " AND coalesce(json_extract(earlier.canonical_payload_json,'$.separateFromPending'),'')<>?" : '') :
      "SELECT 1 FROM website_intake AS earlier WHERE earlier.key_kind='client' " +
      "AND earlier.received_at>=? AND earlier.request_fingerprint IN (?,?) " +
      (tables?.ledger ? "AND NOT EXISTS (SELECT 1 FROM web_conversion_handoffs_v1 AS proof " +
        "WHERE proof.immutable_lead_id=earlier.website_lead_id AND proof.conversion_stage='web-lead-received' " +
        "AND proof.accepted_at IS NOT NULL AND proof.permit_sha256 IS NULL)" : "");
    if (!prepared && keyed && route === '/api/quote-request') {
      // A pre-migration receipt lacks a request fingerprint. Do not resend it
      // or claim a content match that cannot be proved.
      const legacy = await db.prepare('SELECT 1 FROM quote_requests WHERE idempotency_key = ?')
        .bind(rawKey).first();
      if (legacy) return intakeFailure(409);
    }

    // A single SQLite write arbitrates simultaneous submissions. The INSERT
    // trigger creates every effect and any legacy projection atomically. Only
    // the writer that received RETURNING may invoke the initial transport.
    // This non-secret marker excludes receipts predating callback support.
    // Neither the key nor the delivery capabilities belong in storage.
    if (enabled) proofs = await dispatchProofs(env, id, {received_at: canonical.createdAt, request_fingerprint: hash});
    const operational = prepared ? {
      ...canonical, protectedIntake: 1,
      ...(restoring && prepared.enabled ? {restoredIntake:1} : {}),
      ...(prepared.separateFrom ? {separateFromPending:prepared.separateFrom} : {}),
    } : canonical;
    const stored = proofs ? { ...operational, callbackVersion: 1 } : operational;
    // Fail closed if the UI flag precedes the additive migration. Check in the
    // actual write so a missing trigger cannot create an unprojected receipt.
    const requiresCapacity = canonical.intakeV2?.inquiryType === 'quote';
    const write = db.prepare(
      "INSERT INTO website_intake (website_lead_id, route, source_page, received_at, " +
      "idempotency_key, key_kind, request_fingerprint, canonical_payload_json, dispatch_state, dispatch_updated_at) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE " +
      (requiresCapacity ? "EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' " +
        "AND name='website_intake_project_capacity' AND tbl_name='website_intake') AND " : "") +
      (auditId ? "NOT EXISTS (" + rejected + ") AND " : "") +
      (permit ? "unixepoch() < ? " : review || privateContent ? "NOT EXISTS (" + uncertain + ") " :
      "(? = 1 OR NOT EXISTS (" +
      "SELECT 1 FROM website_intake WHERE key_kind='content' AND request_fingerprint=? AND received_at>=?)) ") +
      "ON CONFLICT(idempotency_key) DO NOTHING RETURNING website_lead_id, request_fingerprint",
    ).bind(id, route, canonical.sourcePage, canonical.createdAt, key, keyed ? 'client' : 'content',
      hash, JSON.stringify(stored), enabled ? 'dispatching' : 'disabled', canonical.createdAt,
      ...(auditId ? [auditId] : []),
      ...(permit ? [permit.expires] : review || privateContent ? comparison : [keyed ? 1 : 0, hash, cutoff]));

    // Only an insert in this same receiver transaction may clear the
    // legacy queue default. Never revise a previously accepted quote.
    const quiet = !enabled && prepared && route === '/api/quote-request'
      ? db.prepare("UPDATE quote_requests SET owner_notification_queued=0 WHERE lead_id=? " +
        "AND changes()=1 AND EXISTS (SELECT 1 FROM website_intake WHERE website_lead_id=? " +
        "AND dispatch_state='disabled' AND canonical_payload_json=?)").bind(id,id,JSON.stringify(stored))
      : null;
    let inserted: Receipt | null;
    let recorded: Receipt | undefined;
    if (auditId) {
      if (!db.batch) return intakeFailure();
      // The rejection decision, receipt, and readback share one transaction.
      // A competing receipt or claim cannot interleave between these steps.
      const remember = db.prepare(
        "INSERT INTO slot_audit_log (audit_id,slot_id,hold_id,booking_id,event_type,actor_type,safe_details_json,created_at) " +
        "SELECT ?,NULL,NULL,NULL,'intake_retry_rejected','public_api','{}',? " +
        "WHERE NOT EXISTS (SELECT 1 FROM website_intake WHERE idempotency_key=?) AND EXISTS (" + uncertain + ") " +
        "ON CONFLICT(audit_id) DO NOTHING",
      ).bind(auditId, canonical.createdAt, key, ...comparison);
      const inspect = db.prepare(
        "SELECT EXISTS (" + rejected + ") AS rejected, own.website_lead_id, own.request_fingerprint " +
        "FROM (SELECT 1) LEFT JOIN website_intake AS own ON own.idempotency_key=?",
      ).bind(auditId, key);
      const steps = quiet ? [remember, write, quiet, inspect] : [remember, write, inspect];
      const results = protectedV2
        ? await protectedBatch<Receipt & { rejected?: number }>(db, id, steps)
        : await db.batch<Receipt & { rejected?: number }>(steps);
      if (results.length !== steps.length || results.some(result => result.success !== true)) return intakeFailure();
      const inspected = results[steps.length-1].results;
      const result = inspected?.[0];
      if (!result || inspected?.length !== 1) return intakeFailure();
      inserted = results[1].results?.[0] ?? null;
      if (result.rejected === 1 && !inserted && !result.website_lead_id) return checkRequest();
      if (result.rejected !== 0 || !result.website_lead_id || !result.request_fingerprint) return intakeFailure();
      recorded = result;
    } else if (protectedV2) {
      // Explicit separate keys still require admission. Unowned JSON callers
      // can learn only that a second submission needs review. Native form
      // replays may recover their exact content for the static HTML adapter.
      type Decision = Receipt & { matched?: number };
      const steps = [write];
      if (privateContent) {
        steps.push(db.prepare('SELECT EXISTS (' + uncertain + ') AS matched').bind(...comparison));
        if (input.native === true) {
          steps.push(db.prepare(
            "SELECT website_lead_id, request_fingerprint FROM website_intake WHERE key_kind='content' " +
            "AND request_fingerprint IN (?,?,?) AND received_at>=? ORDER BY received_at DESC LIMIT 1",
          ).bind(contentHash, currentHash, historical, cutoff));
        }
      }
      if (quiet) steps.push(quiet);
      const results = await protectedBatch<Decision>(db, id, steps);
      if (results.length !== steps.length || results.some(result => result.success !== true)) return intakeFailure();
      inserted = results[0].results?.[0] ?? null;
      if (!inserted && privateContent) {
        if (results[1].results?.[0]?.matched !== 1) return intakeFailure();
        const original = input.native === true ? results[2]?.results?.[0] : undefined;
        if (input.native === true && original?.website_lead_id &&
            [contentHash, currentHash, historical].includes(original.request_fingerprint)) {
          return await duplicateReceipt(db, original.website_lead_id);
        }
        return checkRequest();
      }
    } else inserted = await write.first<Receipt>();

    if (!inserted) {
      if (permit) return intakeFailure(409);
      const prior = recorded ?? (keyed
        ? await db.prepare('SELECT website_lead_id, request_fingerprint FROM website_intake WHERE idempotency_key=?')
          .bind(key).first<Receipt>()
        : await db.prepare(
          "SELECT website_lead_id, request_fingerprint FROM website_intake WHERE key_kind='content' " +
          "AND request_fingerprint=? AND received_at>=? ORDER BY received_at DESC LIMIT 1",
        ).bind(hash, cutoff).first<Receipt>());
      if (!prior?.website_lead_id) {
        if (review && await db.prepare(uncertain).bind(...comparison).first()) return checkRequest();
        return intakeFailure();
      }
      // A pre-upgrade keyed receipt may include additional properties.
      // Accept an exact match against its original fingerprint only.
      if (prior.request_fingerprint !== hash && !(keyed && canonical.intakeV2 &&
          prior.request_fingerprint === (prepared?.historical ?? await fingerprint(input, true)))) return intakeFailure(409);
      return await duplicateReceipt(db, prior.website_lead_id);
    }
    if (inserted.website_lead_id !== id || inserted.request_fingerprint !== hash) return intakeFailure();
    if (prepared) {
      const verified = await verifiedReceipt(db,{route,canonical,identity:prepared},id);
      if (!verified || verified.canonical_payload_json !== JSON.stringify(stored) ||
          verified.dispatch_state !== (enabled ? 'dispatching' : 'disabled')) return intakeFailure();
    }
  } catch {
    // A lost database acknowledgement can follow a commit. The same key can
    // recover the original receipt without authorizing another fan-out.
    return intakeFailure();
  }

  try { if (!input.canary) await input.onStored?.(); } catch { /* Attribution is independent of the receipt. */ }
  if (enabled) {
    const [state, reason] = await dispatchOnce(env, candidate, proofs);
    try {
      await db.prepare(
        "UPDATE website_intake SET dispatch_state=?, dispatch_updated_at=?, dispatch_failure_code=? " +
        "WHERE website_lead_id=? AND dispatch_state='dispatching'",
      ).bind(state, iso(), reason, id).run();
    } catch {
      // The durable dispatching marker stays visible to the age monitor.
      // An ambiguous outcome never grants permission to repeat a full send.
    }
  }
  const consent = canonical.wave4?.consent;
  const eligible = canonical.intakeV2?.inquiryType !== 'general' && canonical.sourceConfidence !== 'manual_review' &&
    !!clientKey && !input.canary && !!consent && adsAllowed(consent)
    && consent.analytics_storage === 'granted' && canonical.consentAcknowledgement
    && !canonical.isInternalTest && !canonical.duplicateOfLeadId;
  return success(id, false, new Set(), eligible);
}

export { makeCandidate, reconcileEffect, retryEffect } from './intake-effects.ts';
