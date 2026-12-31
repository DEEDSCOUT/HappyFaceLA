import type { D1Database } from '../booking/availability-types.ts';
import type { CanonicalPlanMyPartyLead as Lead } from './canonical-lead.ts';

// Private recovery stores are independent of the customer receipt, the audit
// log and each other. Neither is a delivery target. There is no HTTP replay
// handler or automatic activation. Never use an untrusted header as a binding.
export type PrivateStores = {
  INTAKE_CONTINUITY_D1?: D1Database;
  INTAKE_RESCUE_D1?: D1Database;
};
export type Prepared = {
  key: string;
  currentHash: string;
  historical: string;
  contentHash: string;
  auditId: string | null;
  review: boolean;
  legacyClear: boolean;
};
export type Copy = {
  canonical: Lead;
  identity: Prepared;
  route: '/api/lead' | '/api/quote-request';
};
type State = 'pending' | 'rescue' | 'refused' | 'held' | 'settled';
type Entry = {
  ticket: string;
  owner_hash: string | null;
  intent_hash: string;
  scope_hash: string;
  requested: string;
  route: Copy['route'];
  status: State;
  payload: string | null;
  payload_hash: string;
};
type Pair = { first: D1Database; rescue: D1Database };
type Admission = { kind: 'receive'; record: Copy; retry: boolean }
  | { kind: 'held' | 'refused' | 'unavailable' | 'settled' };

async function stamp(data: string): Promise<string> {
  const bytes = new TextEncoder().encode('hfla:intake:continuity:1:' + data);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

// Only fields from the server's validated operational projection. Do not
// copy the original request, challenge, advertising data or delivery keys.
function operational(c: Lead): Lead {
  return {
    leadId: c.leadId, endpoint: c.endpoint, createdAt: c.createdAt, sourcePage: c.sourcePage,
    firstName: c.firstName, lastName: c.lastName, email: c.email, phone: c.phone,
    preferredContactMethod: c.preferredContactMethod, consentAcknowledgement: c.consentAcknowledgement,
    eventType: c.eventType, eventDate: c.eventDate, startTime: c.startTime, computedEndTime: c.computedEndTime,
    eventCity: c.eventCity, venueOrAddress: c.venueOrAddress, services: c.services, notes: c.notes,
    childCountBucket: c.childCountBucket, childCountActual: c.childCountActual,
    childCountConfidence: c.childCountConfidence, designStyle: c.designStyle,
    durationMinutes: c.durationMinutes, selectedDurationMinutes: c.selectedDurationMinutes,
    recommendedDurationMinutes: c.recommendedDurationMinutes, durationSource: c.durationSource,
    serviceWindowMinutes: c.serviceWindowMinutes, requiredArtistCount: c.requiredArtistCount,
    travelMiles: c.travelMiles, travelSource: c.travelSource, travelZone: c.travelZone,
    travelFeeCents: c.travelFeeCents, travelNote: c.travelNote, travelBand: c.travelBand,
    quoteClassification: c.quoteClassification, recommendationSummary: c.recommendationSummary,
    customerBudgetProvided: c.customerBudgetProvided, customerBudgetAmountCents: c.customerBudgetAmountCents,
    customerBudgetLabel: c.customerBudgetLabel, budgetDisplayLabel: c.budgetDisplayLabel,
    systemEstimatedTotalCents: c.systemEstimatedTotalCents, systemRetainerCents: c.systemRetainerCents,
    pricingModel: c.pricingModel, pricingSource: c.pricingSource, pricingConfidence: c.pricingConfidence,
    manualReviewReasons: c.manualReviewReasons, intakeV2: c.intakeV2, selectedPackage: c.selectedPackage,
    wizardVersion: c.wizardVersion, lookbookInspirations: c.lookbookInspirations,
    qualifiedStatus: c.qualifiedStatus, quoteSentStatus: c.quoteSentStatus, bookedStatus: c.bookedStatus,
    bookedRevenueCents: null, bookedRevenueCurrency: c.bookedRevenueCurrency, lostReason: null,
    duplicateOfLeadId: c.duplicateOfLeadId, ownerReviewNotes: null,
    isInternalTest: c.isInternalTest, internalTestReason: c.internalTestReason,
    landingPage: null, referrer: null, sourcePath: null,
    firstLandingPage: null, firstSourcePath: null, firstReferrer: null,
    submitLandingPage: null, submitSourcePath: null, submitReferrer: null,
    utmSource: null, utmMedium: null, utmCampaign: null, utmTerm: null, utmContent: null,
    gclid: null, gbraid: null, wbraid: null, fbclid: null, msclkid: null,
    firstUtmSource: null, firstUtmMedium: null, firstUtmCampaign: null, firstUtmTerm: null, firstUtmContent: null,
    firstGclid: null, firstGbraid: null, firstWbraid: null,
    submitUtmSource: null, submitUtmMedium: null, submitUtmCampaign: null, submitUtmTerm: null, submitUtmContent: null,
    submitGclid: null, submitGbraid: null, submitWbraid: null,
    sourceConfidence: 'manual_review', attributionSummary: 'Uncredited recovery',
  };
}

export function privatePair(env: PrivateStores, db: D1Database | undefined): Pair | null {
  const first = env.INTAKE_CONTINUITY_D1, rescue = env.INTAKE_RESCUE_D1;
  if (!first?.batch || !rescue?.batch || first === rescue || first === db || rescue === db) return null;
  return { first, rescue };
}

async function entry(copy: Copy): Promise<Entry> {
  const { identity, route } = copy, canonical = operational(copy.canonical);
  const { leadId: ticket, createdAt: requested, intakeV2: v2 } = canonical;
  if (!v2 || !canonical.consentAcknowledgement) throw Error('Unvalidated intake');
  const e = v2.inquiryType === 'quote' ? v2.event : null;
  // A shared event signature may block a second write. It can never recover
  // another customer's identity, even with identical contact and event data.
  const scope = [canonical.email, v2.inquiryType, canonical.notes, canonical.selectedPackage,
    e?.eventType, e?.eventDate, e?.startTime, e?.endTime, e?.timeUnsure, e?.services,
    e?.countMode, e?.children, e?.allServices, e?.staffingModel];
  const payload = JSON.stringify({ canonical, identity, route });
  return {
    ticket, requested, route, status: 'pending', payload, payload_hash: await stamp(payload),
    owner_hash: identity.key.startsWith('request_') ? identity.key : null,
    intent_hash: identity.currentHash, scope_hash: await stamp(JSON.stringify(scope)),
  };
}

async function unpack(row: Entry): Promise<Copy> {
  if (!row.payload || row.payload_hash !== await stamp(row.payload)) throw Error('Invalid receipt');
  const copy: Copy = JSON.parse(row.payload);
  const expected = await entry(copy);
  if (expected.ticket !== row.ticket || expected.owner_hash !== row.owner_hash ||
      expected.intent_hash !== row.intent_hash || expected.scope_hash !== row.scope_hash ||
      expected.requested !== row.requested || expected.route !== row.route || expected.payload !== row.payload) {
    throw Error('Inconsistent receipt');
  }
  return copy;
}

function find(db: D1Database, ticket: string) {
  return db.prepare('SELECT * FROM intake_continuity_v1 WHERE ticket=?').bind(ticket).first<Entry>();
}

const insert = 'INSERT INTO intake_continuity_v1 ' +
  '(ticket,owner_hash,intent_hash,scope_hash,requested,route,payload,payload_hash,status) ' +
  'SELECT ?,?,?,?,?,?,?,?,';
const onReplay = ' WHERE true ON CONFLICT(ticket) DO NOTHING';
const data = (r: Entry) => [r.ticket, r.owner_hash, r.intent_hash, r.scope_hash, r.requested,
  r.route, r.payload, r.payload_hash];

// A timeout can mean "committed". Read the exact immutable ticket back.
// A different body on that ticket is never permission to advance.
async function put(db: D1Database, input: Entry, decision: string, args: (string | number | null)[]) {
  if (!db.batch) throw Error('No durable admission');
  const query = db.prepare(insert + decision + onReplay).bind(...data(input), ...args);
  try {
    const rows = await db.batch<Entry>([query]);
    if (rows.length !== 1 || rows[0].success !== true) throw Error('Unknown admission');
  } catch { /* Resolve a possible commit by ticket below. */ }
  const current = await find(db, input.ticket);
  if (!current || current.payload_hash !== input.payload_hash) throw Error('Admission unconfirmed');
  if (current.status !== 'settled') await unpack(current);
  return current;
}

async function emergency(env: PrivateStores, db: D1Database | undefined, row: Entry): Promise<Admission> {
  // Never send from the rescue ledger. Recovery must join the primary
  // decision first and must use the originally assigned server ticket.
  const target = env.INTAKE_RESCUE_D1 ?? env.INTAKE_CONTINUITY_D1;
  if (target && target !== db) await put(target, row, "'rescue'", []);
  return { kind: 'unavailable' };
}

const unresolved = "SELECT * FROM intake_continuity_v1 WHERE status IN ('pending','rescue') " +
  'AND (owner_hash=? OR (?=1 AND scope_hash=?))';
function sameAttempt(a: Entry, b: Entry) {
  return a.owner_hash === b.owner_hash && a.intent_hash === b.intent_hash && a.route === b.route;
}

async function admit(pair: Pair, row: Entry, restoring = false): Promise<Admission> {
  const copy = await unpack(row);
  const compare = copy.identity.review || row.owner_hash === null ? 1 : 0;
  const bound = [row.owner_hash, compare, row.scope_hash];
  const fallback = await pair.rescue.prepare(unresolved + ' AND ticket<>? ORDER BY rowid LIMIT 1')
    .bind(...bound, row.ticket).first<Entry>();
  // A same-key edit is retained apart from the original. Its presence
  // cannot veto a retry of the original. A different declined key, on the
  // other hand, stays declined even after a time window elapses.
  const earlier = await pair.first.prepare(unresolved + ' AND ticket<>? ORDER BY rowid LIMIT 1')
    .bind(...bound, row.ticket).first<Entry>();
  if (!restoring && row.owner_hash && !earlier && fallback && sameAttempt(row, fallback)) {
    return admit(pair, fallback, true);
  }
  if (!restoring && earlier && row.owner_hash && sameAttempt(row, earlier)) {
    return { kind: 'receive', record: await unpack(earlier), retry: true };
  }
  const extra = fallback ? (row.owner_hash && row.owner_hash === fallback.owner_hash ? 'held' : 'refused') : null;
  const decision = 'CASE WHEN ? IS NOT NULL THEN ? ' +
    "WHEN EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='refused' AND owner_hash=?) THEN 'refused' " +
    "WHEN EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='pending' AND owner_hash=?) THEN 'held' " +
    "WHEN ?=1 AND EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='pending' AND scope_hash=?) THEN 'refused' " +
    "ELSE 'pending' END";
  const saved = await put(pair.first, row, decision,
    [extra, extra, row.owner_hash, row.owner_hash, compare, row.scope_hash]);
  if (saved.status === 'settled') return { kind: 'settled' };
  if (saved.status !== 'pending') return { kind: saved.status === 'held' ? 'held' : 'refused' };
  return { kind: 'receive', record: await unpack(saved), retry: restoring };
}

export async function admitPrivate(env: PrivateStores, db: D1Database | undefined, copy: Copy) {
  const row = await entry(copy);
  const pair = privatePair(env, db);
  if (pair && db) {
    try { return await admit(pair, row); } catch { /* Independent fallback below. */ }
  }
  return emergency(env, db, row);
}

export async function recoverPrivate(pair: Pair, ticket: string): Promise<Admission> {
  const row = await find(pair.first, ticket);
  const backup = await find(pair.rescue, ticket);
  if (row && backup && row.payload_hash !== backup.payload_hash) throw Error('Inconsistent backup');
  if (row?.status === 'settled') return { kind: 'settled' };
  if (row?.status === 'pending') return { kind: 'receive', record: await unpack(row), retry: true };
  if (row) return { kind: 'held' };
  if (backup?.status === 'rescue') return admit(pair, backup, true);
  return { kind: 'held' };
}

export async function finishPrivate(pair: Pair, ticket: string, state: 'held' | 'refused' | 'settled') {
  // Retire the extra contact copy only after checking the primary receipt.
  // Keep an unresolved correction private and visible for reconciliation.
  for (const db of [pair.first, pair.rescue]) {
    const result = await db.prepare(
      "UPDATE intake_continuity_v1 SET status=?,payload=CASE WHEN ?='settled' THEN NULL ELSE payload END " +
      "WHERE ticket=? AND status IN ('pending','rescue')",
    ).bind(state, state, ticket).run();
    if (result.success !== true) throw Error('Recovery status uncertain');
  }
}
