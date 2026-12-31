// Internal, one destination at a time. No HTTP entry point, scheduler, live
// adapter or fallback to the original fan-out. A transport ACK is never proof.
import type { D1Database } from '../booking/availability-types.ts';
import { validateLeadNotificationPayload, type CanonicalPlanMyPartyLead } from './canonical-lead.ts';
import { privatePair, validatedRecovery, verifiedReceipt, type PrivateStores } from './intake-continuity.ts';
import { makeCandidate, reconcileEffect, retryEffect } from './intake-effects.ts';

type Target = Parameters<typeof retryEffect>[1];
type Request = Parameters<Parameters<typeof retryEffect>[2]>[0];
const providers = { owner: 'gmail', sheet: 'sheet', crm: 'crm' } as const;
type Provider = typeof providers[keyof typeof providers];

type Readback = { status: 'unknown' } | ({
  key: string;
  attempt: number;
  kind: Provider;
  address: string;
  reference: string;
  observedAt: string;
} & ({ status: 'present'; record: object } | { status: 'terminal-absence' }));

// Only trusted adapters. read must query independent durable state. An empty
// search, missing callback, request timeout or elapsed review period is unknown.
// Terminal absence requires a durable rejection that excludes every late write
// for this attempt. Omit sendIdempotent unless the destination itself enforces
// the stable key across attempts and honors those rejections atomically.
export type RecoveryDestination = {
  kind: Provider;
  address: string;
  project(payload: Request['payload']): object;
  read(key: string, attempt: number): Promise<Readback>;
  sendIdempotent?(input: Request & { attempt: number }): Promise<boolean>;
};

type Stored = {
  idempotency_key: string;
  request_fingerprint: string;
  canonical_payload_json: string;
  received_at: string;
  dispatch_updated_at: string;
  updated_at: string;
  state: 'pending' | 'failed' | 'retrying';
  attempt_count: number;
  evidence_ref: string | null;
  failure_code: string | null;
};

type Result = 'confirmed' | 'verified_absent' | 'pending' | 'uncertain';
type RecoveryEnv = PrivateStores & { PHASE2A_DISPATCH_ENABLED?: string };
type RepairGrant = Target & { action: 'repair'; address: string; reference: string };
type Resumed = { env: RecoveryEnv; grant?: RepairGrant };

// Two bindings can point at the same database. Neither private journal may
// contain the receiver, and only the primary can have the restoration marker.
// Compare every non-contact field on the two independently settled tickets.
function journal(db: D1Database, ticket: string) {
  return db.prepare(
    "SELECT EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE ticket='restored.'||?) AS restored, " +
    "json_array(owner_hash,intent_hash,scope_hash,requested,route,payload_hash) AS identity " +
    "FROM intake_continuity_v1 WHERE ticket=? AND status='settled' AND payload IS NULL " +
    "AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='website_intake')",
  ).bind(ticket, ticket).first<{ restored: number; identity: string }>();
}

// Internal resume deliberately suppresses fan-out. A normal disabled receipt,
// even with identical customer fields, has no settled private recovery proof.
// Revalidate after an independent read and again inside the single-effect claim.
async function stillResumed(db: D1Database, env: RecoveryEnv, row: Stored,
  canonical: CanonicalPlanMyPartyLead, target: Target, claimed: boolean) {
  const pair = privatePair(env, db);
  if (!pair || !['true', 'native'].includes(env.PHASE2A_DISPATCH_ENABLED ?? '') ||
      canonical.isInternalTest !== false || 'callbackVersion' in canonical ||
      !canonical.sourcePage || row.dispatch_updated_at !== row.received_at ||
      !Number.isSafeInteger(row.attempt_count) || row.attempt_count < 0 || row.attempt_count > 3 ||
      !await validatedRecovery(pair, canonical.leadId, canonical, row.idempotency_key, row.request_fingerprint)) {
    return false;
  }
  // A copied failure code or digest is insufficient. Match the original
  // committed rejection for this exact effect and version as well.
  if (row.state === 'failed' && !await db.prepare(
    "SELECT 1 FROM website_intake_evidence WHERE website_lead_id=? AND effect=? " +
    "AND state='failed' AND version=? AND evidence_ref=?",
  ).bind(target.websiteLeadId, target.effect, target.expectedVersion, row.evidence_ref).first()) return false;
  const route = canonical.endpoint === 'lead-adapter' ? '/api/lead' : '/api/quote-request';
  const kind = row.idempotency_key === 'content_' + canonical.leadId ? 'content' : 'client';
  if (kind === 'client' && !/^request_[a-f0-9]{64}$/.test(row.idempotency_key)) return false;
  const [primary, rescue] = await Promise.all([
    journal(pair.first, target.websiteLeadId), journal(pair.rescue, target.websiteLeadId),
  ]);
  if (primary?.restored !== 1 || rescue?.restored !== 0 || primary.identity !== rescue.identity) return false;
  const identity = {
    key: row.idempotency_key,
    currentHash: kind === 'client' ? row.request_fingerprint : '',
    contentHash: kind === 'content' ? row.request_fingerprint : '',
  };
  // Reopen the capacity, quote and complete effect set before trusting a
  // previously valid marker. No missing projection can authorize a repair.
  if (!await verifiedReceipt(db, { canonical, route, identity }, target.websiteLeadId)) return false;
  return Boolean(await db.prepare(
    "SELECT 1 FROM website_intake JOIN website_intake_effects USING(website_lead_id) " +
    "WHERE website_lead_id=? AND dispatch_state='disabled' " +
    "AND dispatch_failure_code IS NULL AND dispatch_updated_at=received_at AND received_at=? " +
    "AND route=? AND source_page=? AND key_kind=? AND idempotency_key=? " +
    "AND request_fingerprint=? AND canonical_payload_json=? AND effect=? AND version=? " +
    "AND state=? AND attempt_count=? AND evidence_ref IS ? AND failure_code IS ?",
  ).bind(canonical.leadId, canonical.createdAt, route, canonical.sourcePage, kind,
    row.idempotency_key, row.request_fingerprint, row.canonical_payload_json, target.effect,
    target.expectedVersion + Number(claimed), claimed ? 'retrying' : row.state,
    row.attempt_count + Number(claimed), row.evidence_ref, claimed ? null : row.failure_code).first());
}

async function refersTo(kind: Provider, reference: string, expected: string | null) {
  // Match the digest recorded by reconcileEffect before accepting an earlier
  // failed decision after a restart. A different absence needs investigation.
  const bytes = new TextEncoder().encode(kind + '/' + reference);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') === expected;
}

export function recoverEffect(db: D1Database, target: Target, destination: RecoveryDestination,
  action: 'observe' | 'repair' = 'observe'): Promise<Result> {
  return checkEffect(db, target, destination, action);
}

// A private operator can observe without repair authority. A repair approval
// covers just the named, versioned effect and its independently read rejection.
export function recoverResumedEffect(db: D1Database, env: RecoveryEnv, target: Target,
  destination: RecoveryDestination, grant?: RepairGrant): Promise<Result> {
  return checkEffect(db, target, destination, grant === undefined ? 'observe' : 'repair', { env, grant });
}

async function checkEffect(db: D1Database, input: Target, destination: RecoveryDestination,
  action: 'observe' | 'repair', resumed?: Resumed): Promise<Result> {
  try {
    const { websiteLeadId, effect, expectedVersion } = input;
    const target = { websiteLeadId, effect, expectedVersion };
    const { address } = destination;
    if (!Object.hasOwn(providers, effect) || destination.kind !== providers[effect] ||
        !address.trim() || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
        !/^[\w-]{8,96}$/.test(websiteLeadId)) return 'uncertain';
    const approvedReference = resumed?.grant?.reference;
    if (resumed && action === 'repair') {
      const grant = resumed.grant;
      if (!grant || grant.action !== 'repair' || grant.websiteLeadId !== websiteLeadId ||
          grant.effect !== effect || grant.expectedVersion !== expectedVersion || grant.address !== address ||
          typeof approvedReference !== 'string') return 'uncertain';
    }
    const permitted = resumed
      ? "AND i.dispatch_state='disabled' AND i.dispatch_failure_code IS NULL "
      : "AND i.dispatch_state<>'disabled' AND coalesce(i.dispatch_failure_code,'')<>'configuration' ";
    const row = await db.prepare(
      'SELECT i.idempotency_key,i.request_fingerprint,i.canonical_payload_json,i.received_at,i.dispatch_updated_at,' +
      'e.updated_at,e.state,' +
      'e.attempt_count,e.evidence_ref,e.failure_code FROM website_intake AS i ' +
      'JOIN website_intake_effects AS e USING(website_lead_id) ' +
      "WHERE i.website_lead_id=? AND e.effect=? AND e.version=? AND e.state<>'confirmed' " +
      permitted + "AND i.idempotency_key NOT GLOB 'canary_*'"
    ).bind(websiteLeadId, effect, expectedVersion).first<Stored>();
    if (!row) return 'uncertain';
    const canonical: CanonicalPlanMyPartyLead & { callbackVersion?: number } = JSON.parse(row.canonical_payload_json);
    if (canonical.leadId !== websiteLeadId || canonical.createdAt !== row.received_at ||
        canonical.intakeV2?.version !== '2') return 'uncertain';
    const payload = makeCandidate(canonical);
    if (!validateLeadNotificationPayload(payload).ok) return 'uncertain';
    const current = (claimed = false) => !resumed || stillResumed(db, resumed.env, row, canonical, target, claimed);
    if (!await current()) return 'uncertain';

    const key = websiteLeadId + '/' + effect;
    const started = Date.now();
    const proof = await destination.read(key, row.attempt_count);
    if (proof.status === 'unknown' || proof.kind !== providers[effect] || proof.kind !== destination.kind ||
        proof.address !== address || address !== destination.address ||
        proof.key !== key || proof.attempt !== row.attempt_count || typeof proof.reference !== 'string' ||
        !/^[\w-]{8,128}$/.test(proof.reference)) return 'uncertain';
    const { kind, reference, observedAt } = proof;
    const observed = Date.parse(observedAt);
    if (!(observed >= started && observed <= Date.now() && observed >= Date.parse(row.updated_at) &&
        observed >= Date.parse(row.dispatch_updated_at)) || new Date(observed).toISOString() !== observedAt) {
      return 'uncertain';
    }

    if (action === 'repair') {
      // A new operator decision, a fresh read and a matching version are all
      // required. retryEffect commits the single claim before calling out.
      if (row.state !== 'failed' || row.failure_code !== 'verified_absent' ||
          proof.status !== 'terminal-absence' || typeof destination.sendIdempotent !== 'function' ||
          (resumed && approvedReference !== reference) ||
          !await refersTo(kind, reference, row.evidence_ref) || !await current()) return 'uncertain';
      const accepted = await retryEffect(db, target, async input => {
        if (input.idempotencyKey !== key || JSON.stringify(input.payload) !== JSON.stringify(payload) ||
            !await current(true) || address !== destination.address || kind !== destination.kind) return false;
        return destination.sendIdempotent!({ ...input, attempt: row.attempt_count + 1 });
      });
      return accepted ? 'pending' : 'uncertain';
    }

    if (action !== 'observe' || row.state === 'failed') return 'uncertain';
    const present = proof.status === 'present';
    if (present) {
      // Compare the complete destination representation, including routing
      // and all fields. read receives no expected payload to echo back.
      const expected = destination.project(payload);
      if (!expected || !Object.keys(expected).length || JSON.stringify(expected) !== JSON.stringify(proof.record)) {
        return 'uncertain';
      }
    } else {
      const hour = 3_600_000;
      const last = Math.max(Date.parse(row.updated_at), Date.parse(row.dispatch_updated_at));
      const callback = canonical.callbackVersion === 1 && effect !== 'crm' && row.attempt_count === 0;
      if (proof.status !== 'terminal-absence' || observed - last < hour ||
          (callback && observed - Date.parse(row.received_at) < 24 * hour)) return 'uncertain';
    }
    if (!await current()) return 'uncertain';
    const changed = await reconcileEffect(db, { ...target, outcome: present ? 'confirmed' : 'failed',
      evidence: { websiteLeadId, kind, reference, observedAt, observed: present ? 'present' : 'absent' } });
    return changed ? (present ? 'confirmed' : 'verified_absent') : 'uncertain';
  } catch {
    // Includes an unobserved claim/settlement. No automatic takeover.
    return 'uncertain';
  }
}
