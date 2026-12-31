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
  enabled: boolean;
  separateFrom?: string;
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
export function operational(c: Lead): Lead {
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

// A validated request gets one position on the rescue ledger *before*
// waiting for the receiver or primary decision. A second request must see
// the earlier reservation. Only an identical key AND intent can use it.
const unresolved = "SELECT * FROM intake_continuity_v1 WHERE status IN ('pending','rescue') " +
  'AND (owner_hash=? OR (?=1 AND scope_hash=?))';
const oldest = ' ORDER BY rowid LIMIT 1';
function sameAttempt(a: Entry, b: Entry) {
  return a.owner_hash === b.owner_hash && a.intent_hash === b.intent_hash && a.route === b.route;
}

async function releaseStaging(pair: Pair, row: Entry) {
  // A staged copy may be retired only after the authoritative store
  // accepted it, or retained the same attempt under an earlier ticket.
  const result = await pair.rescue.prepare(
    "DELETE FROM intake_continuity_v1 WHERE ticket=? AND payload_hash=? AND status='rescue'",
  ).bind(row.ticket, row.payload_hash).run();
  if (result.success !== true) throw Error('Stage retirement unconfirmed');
}

async function admit(pair: Pair, row: Entry, restoring = false): Promise<Admission> {
  const copy = await unpack(row);
  const compare = copy.identity.review || row.owner_hash === null ? 1 : 0;
  const bound = [row.owner_hash, compare, row.scope_hash];
  const fallback = await pair.rescue.prepare(unresolved +
    ' AND rowid<(SELECT rowid FROM intake_continuity_v1 WHERE ticket=?)' + oldest)
    .bind(...bound, row.ticket).first<Entry>();
  const earlier = await pair.first.prepare(unresolved + ' AND ticket<>?' + oldest)
    .bind(...bound, row.ticket).first<Entry>();
  const previous = earlier ?? fallback;
  if (row.owner_hash && previous && sameAttempt(row, previous)) {
    const record = await unpack(previous);
    // A fresh, exact retry can supply the successful legacy check which
    // an interrupted first attempt lacked. Never infer it from an error.
    if (!restoring && copy.identity.legacyClear) record.identity.legacyClear = true;
    const result: Admission = earlier
      ? { kind: 'receive', record, retry: true }
      : await admit(pair, previous, true);
    if (result.kind === 'receive' && !restoring && copy.identity.legacyClear) {
      result.record.identity.legacyClear = true;
    }
    await releaseStaging(pair, row);
    return result;
  }
  if (row.owner_hash) {
    const seen = await pair.first.prepare(
      "SELECT * FROM intake_continuity_v1 WHERE owner_hash=? AND intent_hash=? AND route=? " +
      "AND status IN ('refused','held')" + oldest,
    ).bind(row.owner_hash, row.intent_hash, row.route).first<Entry>();
    if (seen) {
      await unpack(seen);
      await releaseStaging(pair, row);
      return { kind: seen.status === 'refused' ? 'refused' : 'held' };
    }
  }
  // The reserve order applies only to older tickets. Never let two
  // out-of-order rescue replays veto each other's first receipt.
  const extra = fallback ? (row.owner_hash && row.owner_hash === fallback.owner_hash ? 'held' : 'refused') : null;
  const decision = 'CASE WHEN ? IS NOT NULL THEN ? ' +
    "WHEN EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='refused' AND owner_hash=?) THEN 'refused' " +
    "WHEN EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='pending' AND owner_hash=?) THEN 'held' " +
    "WHEN ?=1 AND EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='pending' AND scope_hash=?) THEN 'refused' " +
    "ELSE 'pending' END";
  const saved = await put(pair.first, row, decision,
    [extra, extra, row.owner_hash, row.owner_hash, compare, row.scope_hash]);
  await releaseStaging(pair, row);
  if (saved.status === 'settled') return { kind: 'settled' };
  if (saved.status !== 'pending') return { kind: saved.status === 'held' ? 'held' : 'refused' };
  const record = await unpack(saved);
  if (!compare) {
    // A deliberate new inquiry must not veto the interrupted original
    // when it is resumed later. Only a prior server ticket can qualify.
    const pending = await pair.first.prepare(unresolved + ' AND ticket<>?' + oldest)
      .bind(null, 1, row.scope_hash, row.ticket).first<Entry>()
      ?? await pair.rescue.prepare(unresolved + ' AND ticket<>?' + oldest)
        .bind(null, 1, row.scope_hash, row.ticket).first<Entry>();
    if (pending) {
      await unpack(pending);
      record.identity.separateFrom = pending.ticket;
    }
  }
  return { kind: 'receive', record, retry: restoring };
}

export async function admitPrivate(env: PrivateStores, db: D1Database | undefined, copy: Copy) {
  const row = await entry(copy);
  const pair = privatePair(env, db);
  const first = env.INTAKE_CONTINUITY_D1;
  const rescue = env.INTAKE_RESCUE_D1;
  if (rescue && rescue !== db && first !== rescue) {
    try {
      await put(rescue, row, "'rescue'", []);
      if (!pair || !db) return { kind: 'unavailable' } as const;
      return await admit(pair, row);
    } catch {
      // If a reservation can be read, preserve its order on the independent
      // store. A receiver error must never cause a second delivery attempt.
      try {
        if ((await find(rescue, row.ticket))?.payload_hash === row.payload_hash) {
          return { kind: 'unavailable' } as const;
        }
      } catch { /* preserve the copy on the available store */ }
    }
  }
  // The primary still has to arbitrate its own pending rows atomically.
  // Do not admit to the receiver while the rescue ordering is unknown.
  if (first && first !== db) {
    await put(first, row,
      "CASE WHEN EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='pending' AND " +
      "(owner_hash=? OR (?=1 AND scope_hash=?))) THEN 'held' ELSE 'pending' END",
      [row.owner_hash, copy.identity.review || !row.owner_hash ? 1 : 0, row.scope_hash]);
  }
  return { kind: 'unavailable' } as const;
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

// Internal only. Reconstruct a proof from a freshly reopened receipt. A
// changed canonical record, missing projection or incomplete effects never
// authorizes retiring the only other copy. No marketing data enters the proof.
type Reopened = {
  website_lead_id: string; idempotency_key: string; request_fingerprint: string;
  route: string; source_page: string; received_at: string; canonical_payload_json: string;
  dispatch_state: string; effects: number; projected: number; capacity: number;
};

type Readback = Pick<Copy,'route'|'canonical'> & {
  identity: Pick<Prepared,'key'|'currentHash'|'contentHash'>;
};

export async function verifiedReceipt(db: D1Database, copy: Readback, ticket: string) {
  const row = await db.prepare(
    "SELECT i.website_lead_id,i.idempotency_key,i.request_fingerprint,i.route,i.source_page,i.received_at," +
    "i.canonical_payload_json,i.dispatch_state," +
    "(SELECT count(DISTINCT e.effect) FROM website_intake_effects AS e WHERE " +
    "e.website_lead_id=i.website_lead_id AND e.effect IN ('owner','sheet','crm')) AS effects," +
    "EXISTS(SELECT 1 FROM quote_requests AS q WHERE q.lead_id=i.website_lead_id " +
    "AND q.idempotency_key='qrq_'||i.idempotency_key AND q.received_at=i.received_at " +
    "AND q.canonical_payload_json=i.canonical_payload_json AND q.customer_email=json_extract(i.canonical_payload_json,'$.email') " +
    "AND q.customer_first_name IS json_extract(i.canonical_payload_json,'$.firstName') " +
    "AND q.customer_last_name IS json_extract(i.canonical_payload_json,'$.lastName') " +
    "AND q.customer_phone IS json_extract(i.canonical_payload_json,'$.phone')) AS projected," +
    "EXISTS(SELECT 1 FROM website_intake_capacity AS c WHERE c.website_lead_id=i.website_lead_id " +
    "AND c.participating_children IS json_extract(i.canonical_payload_json,'$.intakeV2.event.children') " +
    "AND c.location_mode IS json_extract(i.canonical_payload_json,'$.intakeV2.event.locationMode') " +
    "AND c.count_mode IS json_extract(i.canonical_payload_json,'$.intakeV2.event.countMode') " +
    "AND c.options_json=json_extract(i.canonical_payload_json,'$.intakeV2.projection.options')) AS capacity " +
    "FROM website_intake AS i WHERE i.website_lead_id=?",
  ).bind(ticket).first<Reopened>();
  if (!row) return null;
  const {identity,canonical} = copy;
  const payload: Lead = JSON.parse(row.canonical_payload_json);
  const exact = ticket === canonical.leadId;
  const owned = identity.key.startsWith('request_');
  const fingerprint = owned ? identity.currentHash : identity.contentHash;
  if ((!exact && !owned) || row.website_lead_id !== ticket || row.idempotency_key !== identity.key ||
      row.request_fingerprint !== fingerprint || row.route !== copy.route || row.source_page !== canonical.sourcePage ||
      row.effects !== 3 || row.projected !== Number(copy.route === '/api/quote-request') ||
      row.capacity !== Number(canonical.intakeV2?.inquiryType === 'quote') ||
      (exact && row.received_at !== canonical.createdAt) || payload.createdAt !== row.received_at ||
      payload.leadId !== ticket || JSON.stringify(operational(payload)) !==
        JSON.stringify(operational({...canonical,leadId:ticket,createdAt:row.received_at}))) {
    throw Error('Operational readback inconsistent');
  }
  return row;
}

// A private, non-contact proof is created solely by the internal restorer
// when the original submission was eligible for delivery. A disabled row
// alone, even with a valid lead ID, must never authorize a repair.
const marker = (ticket: string) => 'restored.' + ticket;
async function projectionHash(payload: Lead, owner: string, fingerprint: string) {
  return stamp(JSON.stringify([payload,owner,fingerprint]));
}
export async function markRestored(pair: Pair, copy: Copy, row: Reopened) {
  if (!copy.identity.enabled || row.dispatch_state !== 'disabled' ||
      row.website_lead_id !== copy.canonical.leadId) return;
  const original = await find(pair.first, row.website_lead_id);
  if (original?.status !== 'pending' && original?.status !== 'settled') throw Error('Missing admission');
  const json = JSON.parse(row.canonical_payload_json);
  const hash = await projectionHash(json, row.idempotency_key, row.request_fingerprint);
  const result = await pair.first.prepare(insert + "'settled'" + onReplay).bind(
    marker(original.ticket),original.owner_hash,original.intent_hash,original.payload_hash,original.requested,
    original.route,null,hash,
  ).run();
  if (!result.success || (await find(pair.first,marker(original.ticket)))?.payload_hash !== hash) {
    throw Error('Unverified restoration');
  }
}
export async function validatedRecovery(pair: Pair, ticket: string, canonical: Lead,
  idempotencyKey: string, requestFingerprint: string): Promise<boolean> {
  const original = await find(pair.first,ticket);
  const proof = await find(pair.first,marker(ticket));
  const other = await find(pair.rescue,ticket);
  return !!original && !!proof && pair.first !== pair.rescue && canonical.leadId === ticket &&
    original.status === 'settled' && proof.status === 'settled' && !original.payload && !proof.payload &&
    (!other || (other.status === 'settled' && other.payload_hash === original.payload_hash)) &&
    proof.scope_hash === original.payload_hash && proof.owner_hash === original.owner_hash &&
    proof.requested === original.requested && proof.route === original.route &&
    proof.intent_hash === original.intent_hash && original.requested === canonical.createdAt &&
    (original.owner_hash ?? 'content_' + ticket) === idempotencyKey &&
    proof.payload_hash === await projectionHash(canonical,idempotencyKey,requestFingerprint);
}
