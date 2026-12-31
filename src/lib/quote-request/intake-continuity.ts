import { projectionSQL } from './intake-projections.ts';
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

// Only the reservation journal can establish order between attempts.
// A copy made during a reservation outage is deliberately unranked. Store
// clocks and unrelated row IDs cannot show which disconnected write won.
const pending = "SELECT * FROM intake_continuity_v1 WHERE status IN ('pending','rescue') " +
  "AND (owner_hash=? OR (?=1 AND scope_hash=? AND " +
  "coalesce(json_extract(payload,'$.identity.separateFrom'),'')<>?))";
const oldest = ' ORDER BY rowid LIMIT 1';
function sameAttempt(a: Entry, b: Entry) {
  return a.owner_hash === b.owner_hash && a.intent_hash === b.intent_hash && a.route === b.route;
}

function sameTicket(a: Entry, b: Entry) {
  return sameAttempt(a,b) && a.ticket === b.ticket && a.requested === b.requested &&
    a.scope_hash === b.scope_hash && a.payload_hash === b.payload_hash;
}

function compareFor(copy: Copy, row: Entry) {
  return [row.owner_hash, Number(copy.identity.review || !row.owner_hash), row.scope_hash, row.ticket];
}

async function releaseStaging(pair: Pair, row: Entry) {
  const result = await pair.rescue.prepare(
    "DELETE FROM intake_continuity_v1 WHERE ticket=? AND payload_hash=? AND status='rescue'",
  ).bind(row.ticket, row.payload_hash).run();
  if (result.success !== true || (await find(pair.rescue,row.ticket))?.status === 'rescue') {
    throw Error('Stage retirement unconfirmed');
  }
}

// The fallback does not grant delivery rights. Keep the first complete
// copy even when repeated requests are made before connectivity returns.
async function offlineCopy(db: D1Database, row: Entry) {
  if (!db.batch) throw Error('No independent journal');
  const duplicate = "SELECT * FROM intake_continuity_v1 WHERE owner_hash IS ? AND intent_hash=? " +
    "AND route=? AND scope_hash=? AND status='rescue'";
  const args = [row.owner_hash, row.intent_hash, row.route, row.scope_hash];
  const save = db.prepare(insert + "'rescue' WHERE NOT EXISTS (" + duplicate + ") ON CONFLICT(ticket) DO NOTHING")
    .bind(...data(row), ...args);
  try { await db.batch([save]); } catch { /* Check the durable result. */ }
  const first = await db.prepare(duplicate + oldest).bind(...args).first<Entry>();
  if (!first) throw Error('Missing offline copy');
  await unpack(first);
}

async function promoteLoneCopy(pair: Pair, row: Entry) {
  const copy = await unpack(row);
  const args = compareFor(copy,row);
  const competing = await pair.rescue.prepare(pending + ' AND ticket<>?' + oldest)
    .bind(...args,row.ticket).first<Entry>();
  if (competing) return false;
  const change = await pair.first.prepare(
    "UPDATE intake_continuity_v1 SET status='pending' WHERE ticket=? AND payload_hash=? AND status='rescue' " +
    "AND NOT EXISTS (" + pending + " AND ticket<>?)",
  ).bind(row.ticket,row.payload_hash,...args,row.ticket).run();
  const saved = await find(pair.first,row.ticket);
  return change.success === true && !!saved && sameTicket(row,saved) && saved.status === 'pending';
}

async function admit(pair: Pair, row: Entry, restoring = false): Promise<Admission> {
  const copy = await unpack(row);
  const bound = compareFor(copy,row);
  const fallback = await pair.rescue.prepare(pending +
    ' AND rowid<(SELECT rowid FROM intake_continuity_v1 WHERE ticket=?)' + oldest)
    .bind(...bound, row.ticket).first<Entry>();
  const earlier = await pair.first.prepare(pending + ' AND ticket<>?' + oldest)
    .bind(...bound, row.ticket).first<Entry>();
  if (earlier?.status === 'rescue') return {kind:'held'};
  const previous = earlier ?? fallback;
  if (row.owner_hash && previous && sameAttempt(row, previous)) {
    const record = await unpack(previous);
    const result: Admission = earlier
      ? { kind: 'receive', record, retry: true }
      : await admit(pair, previous, true);
    if (result.kind === 'receive') {
      if (!restoring && copy.identity.legacyClear) result.record.identity.legacyClear = true;
      await releaseStaging(pair, row);
    }
    return result;
  }
  // Only an actual owner key can carry a refusal to another reservation.
  // Two NULLs never prove identity. Anonymous copies may be coalesced
  // only after each independently reaches the same review disposition.
  const seen = row.owner_hash && await pair.first.prepare(
    "SELECT * FROM intake_continuity_v1 WHERE owner_hash=? AND intent_hash=? AND route=? " +
    "AND status IN ('refused','held')" + oldest,
  ).bind(row.owner_hash,row.intent_hash,row.route).first<Entry>();
  if (seen) {
    await unpack(seen);
    await releaseStaging(pair, row);
    return { kind: seen.status === 'refused' ? 'refused' : 'held' };
  }
  // Independent follow-ups record their predecessor at the first durable
  // reservation. They cannot veto the original on replay in either order.
  const extra = fallback ? (row.owner_hash && row.owner_hash === fallback.owner_hash ? 'held' : 'refused') : null;
  const decision = 'CASE WHEN ? IS NOT NULL THEN ? ' +
    "WHEN EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status='refused' AND owner_hash=?) THEN 'refused' " +
    "WHEN EXISTS(SELECT 1 FROM intake_continuity_v1 WHERE status IN ('pending','rescue') AND owner_hash=?) THEN 'held' " +
    "WHEN EXISTS(" + pending + ") THEN 'refused' ELSE 'pending' END";
  const saved = await put(pair.first,row,decision,[extra,extra,row.owner_hash,row.owner_hash,...bound]);
  if (saved.status === 'rescue') return {kind:'held'};
  await releaseStaging(pair,row);
  if (saved.status === 'settled') return {kind:'settled'};
  if (saved.status !== 'pending') return {kind:saved.status === 'held' ? 'held' : 'refused'};
  return {kind:'receive',record:await unpack(saved),retry:restoring};
}

export async function admitPrivate(env: PrivateStores, db: D1Database | undefined, copy: Copy) {
  let row = await entry(copy);
  const pair = privatePair(env,db);
  const first = env.INTAKE_CONTINUITY_D1, rescue = env.INTAKE_RESCUE_D1;
  if (pair && db) {
    try {
      if (!copy.identity.review && row.owner_hash) {
        const preceding = await pair.first.prepare(pending + oldest).bind(null,1,row.scope_hash,row.ticket).first<Entry>()
          ?? await pair.rescue.prepare(pending + oldest).bind(null,1,row.scope_hash,row.ticket).first<Entry>();
        if (preceding) {
          await unpack(preceding);
          row = await entry({...copy,identity:{...copy.identity,separateFrom:preceding.ticket}});
        }
      } else {
        // Only a copy already observed BEFORE this fresh reservation can
        // precede it. A conflict between two isolated stores stays private.
        const isolated = await pair.first.prepare(pending + " AND status='rescue'" + oldest)
          .bind(...compareFor(copy,row)).first<Entry>();
        if (isolated) await promoteLoneCopy(pair,isolated);
      }
    } catch { /* Preserve the submission on any reachable independent store. */ }
  }
  if (rescue && rescue !== db && first !== rescue) {
    try {
      await put(rescue,row,"'rescue'",[]);
      if (!pair || !db) return {kind:'unavailable'} as const;
      return await admit(pair,row);
    } catch {
      try {
        if ((await find(rescue,row.ticket))?.payload_hash === row.payload_hash) {
          return {kind:'unavailable'} as const;
        }
      } catch { /* The primary can retain an unranked copy. */ }
    }
  }
  if (first && first !== db) await offlineCopy(first,row);
  return {kind:'unavailable'} as const;
}

export async function recoverPrivate(pair: Pair, ticket: string): Promise<Admission> {
  const row = await find(pair.first,ticket), backup = await find(pair.rescue,ticket);
  if (row && backup && !sameTicket(row,backup)) throw Error('Inconsistent backup');
  if (row?.status === 'rescue' && backup) return {kind:'held'};
  if (row?.status === 'settled') return {kind:'settled'};
  if (row?.status === 'pending' || (row?.status === 'rescue' && await promoteLoneCopy(pair,row))) {
    return {kind:'receive',record:await unpack(row),retry:true};
  }
  if (!row && backup?.status === 'rescue') return admit(pair,backup,true);
  return {kind:'held'};
}

async function transition(db: D1Database, ticket: Entry, state: 'held' | 'refused' | 'settled') {
  const result = await db.prepare(
    "UPDATE intake_continuity_v1 SET status=?,payload=CASE WHEN ?='settled' THEN NULL ELSE payload END " +
    "WHERE ticket=? AND payload_hash=? AND status IN ('pending','rescue')",
  ).bind(state,state,ticket.ticket,ticket.payload_hash).run();
  const check = await find(db,ticket.ticket);
  if (result.success !== true || !check || !sameTicket(check,ticket) ||
      check.status !== state || (check.payload === null) !== (state === 'settled')) {
    throw Error('Recovery status uncertain');
  }
}

export async function finishPrivate(pair: Pair, ticket: string, state: 'held' | 'refused' | 'settled') {
  const first = await find(pair.first,ticket), other = await find(pair.rescue,ticket);
  if (!first || (other && !sameTicket(first,other))) throw Error('Inconsistent retirement');
  if (first.status !== 'settled') await unpack(first);
  if (other) await transition(pair.rescue,first,state);
  await transition(pair.first,first,state);
  if (state === 'refused' && first.owner_hash === null) {
    // Retain the earliest full review copy. Never retire a reservation
    // that might still be eligible, or match a different correction.
    const done = await pair.first.prepare(
      "DELETE FROM intake_continuity_v1 WHERE ticket=? AND payload_hash=? " +
      "AND owner_hash IS NULL AND status='refused' AND EXISTS (" +
      "SELECT 1 FROM intake_continuity_v1 AS prior WHERE prior.status='refused' AND prior.owner_hash IS NULL " +
      "AND prior.intent_hash=? AND prior.scope_hash=? AND prior.route=? " +
      "AND prior.payload IS NOT NULL AND prior.rowid<intake_continuity_v1.rowid)",
    ).bind(ticket,first.payload_hash,first.intent_hash,first.scope_hash,first.route).run();
    if (!done.success) throw Error('Anonymous review consolidation uncertain');
  }
}

// Internal only. Reconstruct a proof from a freshly reopened receipt. A
// changed canonical record, missing projection or incomplete effects never
// authorizes retiring the only other copy. No marketing data enters the proof.
type Reopened = {
  website_lead_id: string; idempotency_key: string; request_fingerprint: string;
  route: string; source_page: string; received_at: string; canonical_payload_json: string;
  dispatch_state: string; effects: number; projected: number; capacity: number; consistent: number;
};

type Readback = Pick<Copy,'route'|'canonical'> & {
  identity: Pick<Prepared,'key'|'currentHash'|'contentHash'>;
};

export async function verifiedReceipt(db: D1Database, copy: Readback, ticket: string) {
  const row = await db.prepare(
    "SELECT i.website_lead_id,i.idempotency_key,i.request_fingerprint,i.route,i.source_page,i.received_at," +
    "i.canonical_payload_json,i.dispatch_state," + projectionSQL + "," +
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
      row.consistent !== 1 || row.effects !== 3 || row.projected !== Number(copy.route === '/api/quote-request') ||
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
type ProtectedPayload = Lead & { protectedIntake?: number; restoredIntake?: number };

// A receiver transaction can commit before a restorer receives its result.
// The receiver's immutable marker lets a later customer retry finish the
// same proof. A normally disabled or legacy record can never opt in.
export async function markRestored(pair: Pair, copy: Copy, row: Reopened) {
  const json: ProtectedPayload = JSON.parse(row.canonical_payload_json);
  if (json.restoredIntake !== 1 || row.website_lead_id !== copy.canonical.leadId) return;
  if (!copy.identity.enabled || row.dispatch_state !== 'disabled' || json.protectedIntake !== 1) {
    throw Error('Unexpected recovery origin');
  }
  const original = await find(pair.first,row.website_lead_id);
  if (original?.status !== 'pending' && original?.status !== 'settled') throw Error('Missing admission');
  if (original.status === 'pending' && !(await unpack(original)).identity.enabled) throw Error('Disabled admission');
  const hash = await projectionHash(json,row.idempotency_key,row.request_fingerprint);
  const proof: Entry = {
    ...original,ticket:marker(original.ticket),scope_hash:original.payload_hash,
    payload:null,payload_hash:hash,status:'settled',
  };
  await put(pair.first,proof,"'settled'",[]);
  const record = await find(pair.first,proof.ticket);
  if (!record || record.payload !== null || record.status !== 'settled' || !sameTicket(record,proof)) {
    throw Error('Unverified restoration');
  }
  const receipt = {...original,payload:null,status:'settled' as const};
  const other = await find(pair.rescue,original.ticket);
  if (other?.status === 'rescue' && sameTicket(other,receipt)) {
    await unpack(other);
    await transition(pair.rescue,receipt,'settled');
  } else if (!other) {
    await put(pair.rescue,receipt,"'settled'",[]);
  }
  const check = await find(pair.rescue,receipt.ticket);
  if (!check || check.status !== 'settled' || check.payload !== null || !sameTicket(check,receipt) ||
      await find(pair.rescue,proof.ticket)) throw Error('Inconsistent retirement proof');
}

export async function validatedRecovery(pair: Pair, ticket: string, canonical: ProtectedPayload,
  idempotencyKey: string, requestFingerprint: string): Promise<boolean> {
  const original = await find(pair.first,ticket);
  const proof = await find(pair.first,marker(ticket));
  const other = await find(pair.rescue,ticket);
  return !!original && !!proof && !!other && pair.first !== pair.rescue && canonical.leadId === ticket &&
    canonical.protectedIntake === 1 && canonical.restoredIntake === 1 &&
    original.status === 'settled' && proof.status === 'settled' && original.payload === null && proof.payload === null &&
    other.status === 'settled' && other.payload === null && sameTicket(original,other) &&
    !await find(pair.rescue,marker(ticket)) &&
    proof.scope_hash === original.payload_hash && proof.owner_hash === original.owner_hash &&
    proof.requested === original.requested && proof.route === original.route &&
    proof.intent_hash === original.intent_hash && original.requested === canonical.createdAt &&
    (original.owner_hash ?? 'content_' + ticket) === idempotencyKey &&
    proof.payload_hash === await projectionHash(canonical,idempotencyKey,requestFingerprint);
}

// Recheck actual projections and the original owner. Never use the journal
// label alone as proof of a complete receiver or of external delivery.
export async function reopenSettled(pair: Pair, db: D1Database, ticket: string) {
  const original = await find(pair.first,ticket);
  if (original?.status !== 'settled' || original.payload !== null) return false;
  const stored = await db.prepare(
    'SELECT canonical_payload_json,request_fingerprint FROM website_intake WHERE website_lead_id=?',
  ).bind(ticket).first<{canonical_payload_json:string;request_fingerprint:string}>();
  if (!stored) return false;
  const canonical: ProtectedPayload = JSON.parse(stored.canonical_payload_json);
  if (canonical.leadId !== ticket || canonical.createdAt !== original.requested) return false;
  const key = original.owner_hash ?? 'content_' + ticket;
  const identity = {key,currentHash:original.intent_hash,contentHash:stored.request_fingerprint};
  const row = await verifiedReceipt(db,{identity,canonical,route:original.route},ticket);
  if (!row || row.canonical_payload_json !== stored.canonical_payload_json) return false;
  if (canonical.restoredIntake === 1 || await find(pair.first,marker(ticket))) {
    return row.dispatch_state === 'disabled' &&
      await validatedRecovery(pair,ticket,canonical,key,row.request_fingerprint);
  }
  return true;
}
