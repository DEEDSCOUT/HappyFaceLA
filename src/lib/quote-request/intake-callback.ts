import type { IntakeEnv } from './intake.ts';
import { activeCanaryCredential } from '../forms/intake-maintenance.ts';

const utf8 = (s: string) => new TextEncoder().encode(s);
const hex = (data: ArrayBuffer) => Array.from(new Uint8Array(data), b => b.toString(16).padStart(2, '0')).join('');
const digest = /^[a-f0-9]{64}$/;
const endpoint = 'https://happyfacesla.com/api/intake/confirm-effect';
const maxBytes = 1024;
const lifetime = 24 * 60 * 60 * 1000;
const clockSkew = 60 * 1000;

type Receipt = { received_at: string; request_fingerprint: string };
type Effect = 'ownerNotificationSent' | 'sheetWritten';
type Confirmation = {
  website_lead_id: string;
  effect: Effect;
  provider: 'gmail' | 'sheets';
  evidence_sha256: string;
  proof: string;
};

const credential = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value);

function configured(env: IntakeEnv) {
  const header = env.MAKE_CALLBACK_API_KEY;
  const proof = env.MAKE_CALLBACK_PROOF_KEY;
  if (env.PHASE2A_DISPATCH_ENABLED !== 'native' || !credential(header) || !credential(proof) ||
      header === proof || [header, proof].some(key =>
        key === env.MAKE_WEBHOOK_API_KEY || key === env.QUOTE_REQUEST_MAKE_SHARED_SECRET)) return;
  if (env.HFLA_INTAKE_MAINTENANCE !== 'canary') return { header, proof, canary: undefined };
  const canary = activeCanaryCredential(env);
  if (!canary || Reflect.get(env, 'OUTCOME_MEASUREMENT_CAPTURE_ENABLED') !== 'false' ||
      typeof env.MAKE_WEBHOOK_API_KEY !== 'string' || !/^[!-~]{1,512}$/.test(env.MAKE_WEBHOOK_API_KEY) ||
      [header, proof, env.MAKE_WEBHOOK_API_KEY, env.QUOTE_REQUEST_MAKE_SHARED_SECRET].includes(canary.key)) return;
  return { header, proof, canary };
}

const importKey = (secret: string) => crypto.subtle.importKey('raw', utf8(secret),
  { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

async function authenticate(key: CryptoKey, presented: string | null) {
  if (!credential(presented)) return false;
  // Compare fixed-size HMACs in the platform's constant-time verifier. The
  // credential alphabet excludes NUL padding aliases. No JS secret comparison.
  const challenge = utf8('hfla/confirm-effect/header/v1');
  const expected = await crypto.subtle.sign('HMAC', key, challenge);
  return crypto.subtle.verify('HMAC', await importKey(presented), expected, challenge);
}

// The signing key and fingerprint stay on Pages. Knowing an ID and the shared
// callback header alone does not produce a delivery capability.
function scope(id: string, effect: Effect, row: Receipt, canary: ReturnType<typeof activeCanaryCredential>) {
  const fields = ['hfla/confirm-effect/v1', id, effect, row.received_at, row.request_fingerprint];
  // Only the opaque proof leaves Pages. Replacing the signer invalidates its
  // proofs even if a deployment accidentally reuses the public run selector.
  if (canary) fields.push('canary', canary.run, canary.end, canary.bodyHash, canary.key);
  return utf8(fields.join('\n'));
}

// With neither binding the original sender remains unchanged. A partial rollout
// must persist the receipt but record a configuration failure without sending.
export type DispatchProofs = { owner_callback_proof: string; sheet_callback_proof: string } | undefined | null;
export async function dispatchProofs(env: IntakeEnv, id: string, row: Receipt): Promise<DispatchProofs> {
  if (env.MAKE_CALLBACK_API_KEY === undefined && env.MAKE_CALLBACK_PROOF_KEY === undefined) return;
  const secrets = configured(env);
  if (!secrets) return null;
  try {
    const key = await importKey(secrets.proof);
    const issue = async (effect: Effect) => hex(await crypto.subtle.sign('HMAC', key, scope(id, effect, row, secrets.canary)));
    return {
      owner_callback_proof: await issue('ownerNotificationSent'),
      sheet_callback_proof: await issue('sheetWritten'),
    };
  } catch {
    return null;
  }
}

async function readConfirmation(request: Request): Promise<Confirmation | undefined> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (request.headers.has('transfer-encoding') ||
      !/^\d{1,4}$/.test(declared) || Number(declared) > maxBytes)) return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (size + chunk.value.byteLength > maxBytes) {
      await reader.cancel();
      return;
    }
    bytes.set(chunk.value, size);
    size += chunk.value.byteLength;
  }
  if (declared !== null && Number(declared) !== size) return;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  // Five flat ASCII strings. None can contain a colon or an escape. Reject
  // duplicate keys as well as unknown keys before trusting JSON.parse.
  if (text.includes('\\') || text.split(':').length !== 6) return;
  const body = JSON.parse(text);
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 5 ||
      typeof body.website_lead_id !== 'string' ||
      !/^(?:lead_[a-f0-9]{28}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(body.website_lead_id) ||
      typeof body.proof !== 'string' || !digest.test(body.proof) ||
      typeof body.evidence_sha256 !== 'string' || !digest.test(body.evidence_sha256) ||
      !((body.effect === 'ownerNotificationSent' && body.provider === 'gmail') ||
        (body.effect === 'sheetWritten' && body.provider === 'sheets'))) return;
  return body;
}

function reply(status: number) {
  return new Response(null, { status, headers: { 'cache-control': 'no-store', ...(status === 405 && { allow: 'POST' }) } });
}

export async function confirmEffect(request: Request, env: IntakeEnv): Promise<Response> {
  if (request.method !== 'POST') return reply(405);
  if (request.url !== endpoint) return reply(404);
  try {
    const secrets = configured(env);
    if (!secrets || (!secrets.canary && (env.HFLA_INTAKE_MAINTENANCE ?? '0') !== '0')) return reply(503);
    if (!await authenticate(await importKey(secrets.header), request.headers.get('X-HFLA-Callback-Key'))) return reply(401);
    if (request.headers.has('content-encoding') ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')) return reply(415);
    const body = await readConfirmation(request).catch(() => undefined);
    if (!body) return reply(400);
    const db = env.QUOTE_REQUESTS_D1 ?? env.AVAILABILITY_D1;
    if (!db) return reply(503);
    const { website_lead_id: id, effect, evidence_sha256: evidence, proof } = body;
    if (evidence === proof || evidence === secrets.header) return reply(400);
    const target = effect === 'ownerNotificationSent' ? 'owner' : 'sheet';
    // Only the signed insert can reserve a canary_ key. Match the active run
    // and expiry in D1 again at mutation time, including the exact-replay path.
    const { canary } = secrets;
    const eligible = "website_lead_id=? AND dispatch_state<>'disabled' " +
      "AND COALESCE(dispatch_failure_code,'')<>'configuration' AND json_extract(canonical_payload_json,'$.callbackVersion')=1 " +
      (canary
        ? "AND idempotency_key=? AND key_kind='content' AND route='/api/lead' AND source_page='/contact/' " +
          "AND json_extract(canonical_payload_json,'$.sourcePage')='/contact/' " +
          "AND json_type(canonical_payload_json,'$.isInternalTest')='true' " +
          "AND json_extract(canonical_payload_json,'$.message')=? AND unixepoch() < ?"
        : "AND idempotency_key NOT GLOB 'canary_*'");
    const criteria = canary
      ? [id, 'canary_' + canary.run, 'TEST-CANARY ' + canary.run + ' DO NOT QUOTE DO NOT BOOK', Number(canary.end)]
      : [id];
    const row = await db.prepare(
      "SELECT received_at, request_fingerprint FROM website_intake WHERE " + eligible,
    ).bind(...criteria).first<Receipt>();
    if (!row || !await crypto.subtle.verify('HMAC', await importKey(secrets.proof),
      Uint8Array.from(proof.match(/../g)!, byte => parseInt(byte, 16)), scope(id, effect, row, canary))) return reply(409);
    const sameReceipt = "AND EXISTS (SELECT 1 FROM website_intake WHERE " + eligible +
      " AND received_at=? AND request_fingerprint=?) ";
    const receipt = [...criteria, row.received_at, row.request_fingerprint];

    // An inline callback may precede the webhook ACK. Only the original pending
    // version can advance. The 0007 triggers atomically record UTC time, the
    // provider evidence digest and (when present) the matching quote flag.
    const now = Date.now();
    const elapsed = now - Date.parse(row.received_at);
    if (elapsed >= -clockSkew && elapsed < lifetime) {
      const changed = await db.prepare(
        "UPDATE website_intake_effects SET state='confirmed', version=1, evidence_ref=?, updated_at=? " +
        "WHERE website_lead_id=? AND effect=? AND state='pending' AND version=0 AND attempt_count=0 " +
        "AND evidence_ref IS NULL AND failure_code IS NULL " + sameReceipt +
        "AND NOT EXISTS (SELECT 1 FROM website_intake_evidence WHERE evidence_ref=?) RETURNING version",
      ).bind(evidence, new Date(now).toISOString(), id, target, ...receipt, evidence)
        .first<{version: number}>();
      if (changed?.version === 1) return reply(204);
    }
    // A lost HTTP acknowledgment can be retried. Identical evidence on the
    // same effect is a no-op, including after the first-write window closes.
    const repeat = await db.prepare(
      "SELECT 1 FROM website_intake_effects WHERE website_lead_id=? AND effect=? " +
      "AND state='confirmed' AND version=1 AND attempt_count=0 AND evidence_ref=? " + sameReceipt,
    ).bind(id, target, evidence, ...receipt).first();
    return reply(repeat ? 204 : 409);
  } catch {
    return reply(503);
  }
}
