// Internal operator functions only. There is deliberately no public HTTP entry
// point or bulk sender. Callers must verify evidence at the named destination.
import type { D1Database } from '../booking/availability-types.ts';
import { buildCanonicalNotificationPayload, type CanonicalPlanMyPartyLead } from './canonical-lead.ts';

// Do not spread raw form fields or private attribution into a destination
// request. The first dispatch and a single-effect repair use the same mapping.
export function makeCandidate(canonical: CanonicalPlanMyPartyLead): Record<string, unknown> {
  return {
    ...buildCanonicalNotificationPayload(canonical),
    website_lead_id: canonical.leadId,
    source: canonical.endpoint === 'lead-adapter' ? 'website' : 'plan-my-party',
  };
}

type Effect = 'owner' | 'sheet' | 'crm';
type Target = { websiteLeadId: string; effect: Effect; expectedVersion: number };
type Observation = Target & {
  outcome: 'confirmed' | 'failed';
  evidence: {
    kind: 'gmail' | 'sheet' | 'crm';
    websiteLeadId: string;
    reference: string;
    observed: 'present' | 'absent';
    observedAt: string;
  };
};
type SendOne = (input: {
  websiteLeadId: string;
  effect: Effect;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}) => Promise<boolean>;

const source = { owner: 'gmail', sheet: 'sheet', crm: 'crm' };
const validTarget = (t: Target) => Boolean(t && Object.hasOwn(source, t.effect)
  && typeof t.websiteLeadId === 'string' && /^[\w-]{8,96}$/.test(t.websiteLeadId)
  && Number.isSafeInteger(t.expectedVersion) && t.expectedVersion >= 0);

async function referenceDigest(kind: string, reference: string): Promise<string> {
  const data = new TextEncoder().encode(kind + '/' + reference);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export async function reconcileEffect(db: D1Database, decision: Observation): Promise<boolean> {
  if (!validTarget(decision)) return false;
  const { websiteLeadId, effect, expectedVersion, evidence, outcome } = decision;
  if (!evidence || evidence.websiteLeadId !== websiteLeadId || evidence.kind !== source[effect]
    || typeof evidence.reference !== 'string' || !/^[\w-]{8,128}$/.test(evidence.reference)
    || !['confirmed', 'failed'].includes(outcome)
    || evidence.observed !== (outcome === 'confirmed' ? 'present' : 'absent')) return false;

  const observed = Date.parse(evidence.observedAt);
  if (!Number.isFinite(observed) || observed > Date.now()
    || new Date(observed).toISOString() !== evidence.observedAt) return false;

  // A fresh destination check, distinct from a transport ACK, is required for
  // both success and absence. In-flight operations are quarantined for manual
  // investigation. A timeout alone never makes an effect retryable.
  // A stalled write may have followed a real send. After the one-hour review
  // threshold require proof observed after that interval, never a timer alone.
  const staleBefore = new Date(observed - 60 * 60 * 1000).toISOString();
  const proof = await referenceDigest(evidence.kind, evidence.reference);
  const changed = await db.prepare(
    "UPDATE website_intake_effects SET state=?, version=version+1, evidence_ref=?, " +
    "updated_at=?, failure_code=? WHERE website_lead_id=? AND effect=? AND version=? " +
    "AND (state IN ('pending','failed') OR (state='retrying' AND updated_at<=?)) AND updated_at<=? " +
    "AND EXISTS (SELECT 1 FROM website_intake WHERE website_lead_id=? " +
    "AND (dispatch_state<>'dispatching' OR dispatch_updated_at<=?) AND dispatch_updated_at<=?) " +
    "AND NOT EXISTS (SELECT 1 FROM website_intake_evidence WHERE evidence_ref=?) RETURNING version",
  ).bind(outcome, proof, new Date().toISOString(), outcome === 'failed' ? 'verified_absent' : null,
    websiteLeadId, effect, expectedVersion, staleBefore, evidence.observedAt, websiteLeadId,
    staleBefore, evidence.observedAt, proof).first<{ version: number }>();
  return changed?.version === expectedVersion + 1;
}

// One destination-specific connector must honor the stable effect key. It must
// never call a fan-out scenario. The claim commits before any external work.
export async function retryEffect(db: D1Database, target: Target, sendOne: SendOne): Promise<boolean> {
  if (!validTarget(target) || typeof sendOne !== 'function') return false;
  const { websiteLeadId, effect, expectedVersion } = target;
  const row = await db.prepare('SELECT canonical_payload_json FROM website_intake WHERE website_lead_id=?')
    .bind(websiteLeadId).first<{ canonical_payload_json: string }>();
  if (!row) return false;
  const canonical: CanonicalPlanMyPartyLead = JSON.parse(row.canonical_payload_json);
  if (canonical.leadId !== websiteLeadId) return false;
  const payload = makeCandidate(canonical);
  const claim = await db.prepare(
    "UPDATE website_intake_effects SET state='retrying', attempt_count=attempt_count+1, " +
    "version=version+1, updated_at=?, failure_code=NULL WHERE website_lead_id=? AND effect=? " +
    "AND state='failed' AND version=? AND failure_code='verified_absent' " +
    "AND attempt_count<3 AND evidence_ref IS NOT NULL RETURNING version",
  ).bind(new Date().toISOString(), websiteLeadId, effect, expectedVersion).first<{ version: number }>();
  if (!claim) return false;

  let accepted = false;
  try {
    accepted = (await sendOne({
      websiteLeadId, effect, idempotencyKey: websiteLeadId + '/' + effect, payload,
    })) === true;
  } catch { /* An unobserved outcome requires fresh evidence before further work. */ }

  // Neither ACK nor timeout proves a delivery. If this write fails the durable
  // 'retrying' quarantine prevents any automatic takeover or blind resend.
  const settled = await db.prepare(
    "UPDATE website_intake_effects SET state='pending', version=version+1, updated_at=?, failure_code=? " +
    "WHERE website_lead_id=? AND effect=? AND state='retrying' AND version=? RETURNING version",
  ).bind(new Date().toISOString(), accepted ? null : 'ack_unknown',
    websiteLeadId, effect, claim.version).first<{ version: number }>();
  return Boolean(settled) && accepted;
}
