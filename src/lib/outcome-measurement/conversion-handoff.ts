import type { D1Database } from '../booking/availability-types.ts';
import { sha256Hex } from './attribution-store.ts';

export const PAGES_CAPTURE_PROTOCOL = '2';
const pagesRequest = Symbol('protected Pages request');
const incompatibleMarker = Symbol('incompatible Pages middleware');

export type ConversionHandoffEnv = {
  [pagesRequest]?: true;
  [incompatibleMarker]?: boolean;
  HFLA_CAPTURE_CUTOVER?: string;
  QUOTE_REQUESTS_D1?: D1Database;
  AVAILABILITY_D1?: D1Database;
  WEB_LEAD_CONVERSION_HANDOFF_DB?: string;
  HFLA_INTAKE_MAINTENANCE?: string;
  WEB_LEAD_CONVERSION_HANDOFF_ENABLED?: string;
};

const stage = 'web-lead-received';

// Read-only diagnostics for an issuance cohort [start, end) in Unix seconds.
// Pending includes expired unclaimed permits. A claim clears the digest, so
// COUNT(permit_sha256) would undercount issuance. Never run on the intake path.
export const handoffSummarySql = `
  SELECT COUNT(*) AS issued,
    COUNT(*) FILTER (WHERE accepted_at IS NULL AND permit_sha256 IS NOT NULL) AS pending,
    COUNT(*) FILTER (WHERE accepted_at IS NOT NULL AND permit_sha256 IS NULL) AS accepted,
    COUNT(*) FILTER (WHERE accepted_at IS NULL AND permit_sha256 IS NOT NULL
      AND issued_at + 300 <= unixepoch()) AS expired
  FROM web_conversion_handoffs_v1
  WHERE conversion_stage = 'web-lead-received' AND issued_at >= ? AND issued_at < ?`;

// Pages provides a fresh data object for each chain. The marker authenticates
// the middleware version only. Activation comes exclusively from server env.
export function captureBindings<T extends ConversionHandoffEnv>(context: {
  env: T; data?: { hflaCaptureCutover?: string };
}): T {
  const configured = context.env.HFLA_CAPTURE_CUTOVER;
  const flag = configured === '' ? undefined : configured;
  if (context.data === undefined) {
    return configured === flag ? context.env : { ...context.env, HFLA_CAPTURE_CUTOVER: flag };
  }
  const trusted = context.data.hflaCaptureCutover === PAGES_CAPTURE_PROTOCOL;
  return { ...context.env, [pagesRequest]: true, [incompatibleMarker]: !trusted,
    HFLA_CAPTURE_CUTOVER: trusted ? flag : 'unknown' };
}

// Expand and rollback must retain the same protections against stale writers,
// private receipt disclosure and duplicate dispatch as the active receiver.
export function protectedReceipts(env: ConversionHandoffEnv) {
  return env[pagesRequest] === true || env.HFLA_CAPTURE_CUTOVER === '2';
}

// Compatibility can withhold optional evidence. It cannot replace consent,
// a valid snapshot, the receipt, or possession of the single-use permit.
export function captureIncompatibility(request: Request, env: ConversionHandoffEnv) {
  if (env[incompatibleMarker]) return 'incompatible_middleware_marker';
  if (env.HFLA_CAPTURE_CUTOVER !== undefined && env.HFLA_CAPTURE_CUTOVER !== '2') return 'incompatible_cutover';
  if (protectedReceipts(env) && request.headers.get('content-type') !== 'application/json; hfla-capture=2') {
    return 'incompatible_media_type';
  }
  return null;
}

export function captureCompatible(request: Request, env: ConversionHandoffEnv) {
  return captureIncompatibility(request, env) === null;
}

// One decision per newly stored protected V2 submission. Reason counts can
// overlap. Only the browser can verify its local protected evidence record.
type CaptureIssue = ReturnType<typeof captureIncompatibility>;
type CaptureOutcome = NonNullable<CaptureIssue> | 'missing_snapshot' | 'capture_skipped' | 'capture_attempted';
export function recordCaptureDecision(env: ConversionHandoffEnv, issue: CaptureIssue,
  missingSnapshot: boolean, skipped: boolean) {
  if (!protectedReceipts(env)) return;
  function count(outcome: CaptureOutcome) {
    try { console.info('hfla_capture_v2', { outcome, count: 1 }); } catch { /* best effort */ }
  }
  if (missingSnapshot) count('missing_snapshot');
  if (issue === 'incompatible_middleware_marker' || issue === 'incompatible_cutover' ||
      issue === 'incompatible_media_type') count(issue);
  count(skipped ? 'capture_skipped' : 'capture_attempted');
}

// The expansion deployment must accept neither legacy nor activated permits.
// Both issuance and redemption use the same server-selected domain. A switch
// never mutates existing receipts or consumes a permit from another phase.
function permitDigest(env: ConversionHandoffEnv, permit: string) {
  if (env.HFLA_CAPTURE_CUTOVER === '2') return sha256Hex('hfla:web-lead-received:v2:' + permit);
  return sha256Hex(env[pagesRequest] ? 'hfla:web-lead-received:expand:' + permit : permit);
}

const origins = new Set(['https://happyfacesla.com', 'https://www.happyfacesla.com']);
const isLead = (id: unknown): id is string => typeof id === 'string' && (/^lead_[0-9a-f]{28}$/.test(id) || permitFormat.test(id));
const permitFormat = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Block = 'disabled' | 'host' | 'origin_null' | 'origin_missing' | 'origin_other' | 'fetch_site' | 'binding' | 'gpc';
type Outcome = Block | 'issued' | 'write_failed' | 'no_match' | 'unconfirmed' | 'claim' | 'claim_refused' | 'claim_failed'
  | 'invalid_receipt' | 'write_exception' | 'response_exception';

// Constant labels only. Never log a request, receipt, header, ID, token or exception.
// One count per decision. Existing D1 receipts remain authoritative for totals.
function diagnostic(outcome: Outcome) {
  try { console.info('hfla_handoff_v1', { outcome, count: 1 }); } catch { /* best effort */ }
}

function binding(request: Request, env: ConversionHandoffEnv): D1Database | Block {
  const { origin } = new URL(request.url);
  const sender = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  // Origin checks restrict browsers. The permit and receipt authenticate the handoff.
  if ((env.HFLA_INTAKE_MAINTENANCE ?? '0') !== '0' || env.WEB_LEAD_CONVERSION_HANDOFF_ENABLED !== 'true') return 'disabled';
  if (!captureCompatible(request, env)) return 'disabled';
  if (!origins.has(origin)) return 'host';
  if (request.headers.get('sec-gpc') === '1') return 'gpc';
  if (sender !== origin) return sender === null ? 'origin_missing' : sender === 'null' ? 'origin_null' : 'origin_other';
  if (site !== null && site !== 'same-origin') return 'fetch_site';
  // C8 installed the handoff view alongside intake on the availability database.
  // Require explicit selection and reject competing routes. Never change the intake binding.
  if (env.WEB_LEAD_CONVERSION_HANDOFF_DB === undefined) return env.QUOTE_REQUESTS_D1 ?? 'binding';
  if (env.WEB_LEAD_CONVERSION_HANDOFF_DB === 'AVAILABILITY_D1' && env.QUOTE_REQUESTS_D1 === undefined) {
    return env.AVAILABILITY_D1 ?? 'binding';
  }
  return 'binding';
}

// Only wrap a real intake response. The database trigger independently checks
// the immutable receipt and original consent. Losing this optional grant must
// never change the intake's status or trigger a second operational submission.
export async function withConversionPermit(request: Request, env: ConversionHandoffEnv, response: Response) {
  if (response.status !== 200) return response;
  let failure: Outcome = 'invalid_receipt';
  try {
    const result = await response.clone().json() as Record<string, unknown>;
    const id = result.lead_id;
    if (result.duplicate !== false || result.conversion_eligible !== true) return response;
    if (!isLead(id) || result.website_lead_id !== id || result.leadId !== id || result.ok !== true ||
        result.persisted !== true || result.received !== true) {
      diagnostic('invalid_receipt');
      return response;
    }
    const db = binding(request, env);
    if (typeof db === 'string') {
      diagnostic(db);
      return response;
    }
    failure = 'write_exception';
    const permit = crypto.randomUUID();
    const write = await db.prepare(
      `INSERT INTO web_conversion_handoffs_v1
         (immutable_lead_id, conversion_stage, issued_at, permit_sha256)
       SELECT lead_id, ?, unixepoch(), ? FROM web_conversion_eligible_receipts_v1 WHERE lead_id = ?`,
    ).bind(stage, await permitDigest(env, permit), id).run();
    if (write.success !== true || write.meta?.changes !== 1) {
      diagnostic(write.success !== true ? 'write_failed' : write.meta?.changes === 0 ? 'no_match' : 'unconfirmed');
      return response;
    }
    failure = 'response_exception';
    const issued = Response.json({ ...result, conversion_permit: permit }, {
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
    diagnostic('issued');
    return issued;
  } catch {
    diagnostic(failure);
    return response;
  }
}

function declined(status: number) {
  return Response.json({ ok: status === 200, accepted: false }, {
    status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

async function readClaim(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const buffer = new Uint8Array(256);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.length > buffer.length) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, used);
      used += value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used)));
  } finally {
    reader.releaseLock();
  }
}

export async function receiveConversion(request: Request, env: ConversionHandoffEnv) {
  if (request.method !== 'POST') return declined(405);
  const db = binding(request, env);
  if (typeof db === 'string') return declined(403);
  if (new URL(request.url).search || request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    return declined(400);
  }
  let body: Record<string, unknown> | null;
  try {
    body = await readClaim(request);
  } catch {
    return declined(400);
  }
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 2
    || !isLead(body.lead_id) || typeof body.conversion_permit !== 'string'
    || !permitFormat.test(body.conversion_permit)) return declined(400);
  try {
    // The stage is a server constant. No check-then-write race, client event
    // alias, alternate request ID or lost acknowledgement can reopen the row.
    const write = await db.prepare(
      `UPDATE web_conversion_handoffs_v1
       SET accepted_at = unixepoch(), permit_sha256 = NULL
       WHERE immutable_lead_id = ? AND conversion_stage = ? AND permit_sha256 = ?
         AND accepted_at IS NULL AND issued_at <= unixepoch() AND unixepoch() < issued_at + 300
         AND EXISTS (
           SELECT 1 FROM web_conversion_eligible_receipts_v1 WHERE lead_id = immutable_lead_id
         )`,
    ).bind(body.lead_id, stage, await permitDigest(env, body.conversion_permit)).run();
    if (write.success !== true || write.meta?.changes !== 1) {
      diagnostic(write.success === true && write.meta?.changes === 0 ? 'claim_refused' : 'claim_failed');
      return declined(write.success === true && write.meta?.changes === 0 ? 200 : 503);
    }
    diagnostic('claim');
    return Response.json({ ok: true, accepted: true, lead_id: body.lead_id, conversion_stage: stage }, {
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  } catch {
    diagnostic('claim_failed');
    return declined(503);
  }
}
