// Internal, one destination at a time. No HTTP entry point, scheduler, live
// adapter or fallback to the original fan-out. A transport ACK is never proof.
import type { D1Database } from '../booking/availability-types.ts';
import { validateLeadNotificationPayload, type CanonicalPlanMyPartyLead } from './canonical-lead.ts';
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
  canonical_payload_json: string;
  received_at: string;
  dispatch_updated_at: string;
  updated_at: string;
  state: 'pending' | 'failed' | 'retrying';
  attempt_count: number;
  evidence_ref: string | null;
  failure_code: string | null;
};

async function refersTo(kind: Provider, reference: string, expected: string | null) {
  // Match the digest recorded by reconcileEffect before accepting an earlier
  // failed decision after a restart. A different absence needs investigation.
  const bytes = new TextEncoder().encode(kind + '/' + reference);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') === expected;
}

export async function recoverEffect(db: D1Database, target: Target, destination: RecoveryDestination,
  action: 'observe' | 'repair' = 'observe'): Promise<'confirmed' | 'verified_absent' | 'pending' | 'uncertain'> {
  try {
    const { websiteLeadId, effect, expectedVersion } = target;
    if (!Object.hasOwn(providers, effect) || destination.kind !== providers[effect] ||
        !destination.address.trim() || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
        !/^[\w-]{8,96}$/.test(websiteLeadId)) return 'uncertain';
    const row = await db.prepare(
      'SELECT i.canonical_payload_json,i.received_at,i.dispatch_updated_at,e.updated_at,e.state,' +
      'e.attempt_count,e.evidence_ref,e.failure_code FROM website_intake AS i ' +
      'JOIN website_intake_effects AS e USING(website_lead_id) ' +
      "WHERE i.website_lead_id=? AND e.effect=? AND e.version=? AND e.state<>'confirmed' " +
      "AND i.dispatch_state<>'disabled' AND coalesce(i.dispatch_failure_code,'')<>'configuration' " +
      "AND i.idempotency_key NOT GLOB 'canary_*'"
    ).bind(websiteLeadId, effect, expectedVersion).first<Stored>();
    if (!row) return 'uncertain';
    const canonical: CanonicalPlanMyPartyLead & { callbackVersion?: number } = JSON.parse(row.canonical_payload_json);
    if (canonical.leadId !== websiteLeadId || canonical.createdAt !== row.received_at ||
        canonical.intakeV2?.version !== '2') return 'uncertain';
    const payload = makeCandidate(canonical);
    if (!validateLeadNotificationPayload(payload).ok) return 'uncertain';

    const key = websiteLeadId + '/' + effect;
    const started = Date.now();
    const proof = await destination.read(key, row.attempt_count);
    if (proof.status === 'unknown' || proof.kind !== destination.kind || proof.address !== destination.address ||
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
          !await refersTo(kind, reference, row.evidence_ref)) return 'uncertain';
      const accepted = await retryEffect(db, target, async input => {
        if (input.idempotencyKey !== key || JSON.stringify(input.payload) !== JSON.stringify(payload)) return false;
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
    const changed = await reconcileEffect(db, { ...target, outcome: present ? 'confirmed' : 'failed',
      evidence: { websiteLeadId, kind, reference, observedAt, observed: present ? 'present' : 'absent' } });
    return changed ? (present ? 'confirmed' : 'verified_absent') : 'uncertain';
  } catch {
    // Includes an unobserved claim/settlement. No automatic takeover.
    return 'uncertain';
  }
}
