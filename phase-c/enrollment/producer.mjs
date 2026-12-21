// A private trusted-host library, never an HTTP endpoint. No Stripe writes,
// downstream dispatch, DDL, customer contact or payment capability release.
import { check, digestShape, exclusionGuard, sha, validBooking } from './history.mjs';
import { API_VERSION, checkBoundary, readProcessor } from './processor.mjs';

const now = () => Math.floor(Date.now()/1000);
const cents = n => Number.isSafeInteger(n) && n >= 0 && n <= 99_999_999;
const id = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const canonicalFields = [
  'account', 'epoch', 'confirmed', 'booking', 'payment', 'installment', 'currency', 'total', 'prior',
  'remaining', 'gross', 'service', 'reimbursement', 'column', 'state', 'revision', 'asOf', 'expires'
];
const issueFields = [
  'account','epoch','confirmed','booking','payment','installment','revision','gross','intent','session',
  'created','custody','expires'
];

// Both reference digests come from the trusted host, never from event metadata.
// Booking authority owns balance and authorization. The payment issuer owns custody.
export function pinRecord(kind, record) {
  check(kind === 'booking' || kind === 'issue', 'record-kind');
  const names = kind === 'booking' ? canonicalFields : issueFields;
  check(record && Object.keys(record).length === names.length &&
    names.every(k => Object.hasOwn(record,k) &&
      (record[k] === null || ['number','string'].includes(typeof record[k]))), 'record-shape');
  return sha(JSON.stringify(['c102-v1',kind,...names.map(k => record[k])]));
}

const cols = ['account_hash','livemode','reference_hash','charge_hash','session_hash','booking_id',
  'installment_id','collection_state','gross_cents','service_cents','reimbursement_cents',
  'total_service_cents','prior_service_cents','status_column','valid_until'];

// Serialize all competing reservations and balance checks in the INSERT, never
// infer that an expired or ambiguous first authorization is safe to replace.
const reserve = `WITH proposed(${cols.join(',')}) AS (VALUES (${cols.map(()=>'?').join(',')}))
INSERT INTO stripe_installment_crosswalk_v1(${cols.join(',')})
SELECT * FROM proposed p
 WHERE p.valid_until > unixepoch() AND unixepoch() < ?
 AND NOT EXISTS (
   SELECT 1 FROM stripe_installment_crosswalk_v1 c
   WHERE c.account_hash=p.account_hash AND c.livemode=p.livemode AND (
     c.installment_id=p.installment_id OR c.reference_hash IN (p.reference_hash,?,?) OR c.session_hash=p.session_hash OR
     (c.booking_id=p.booking_id AND (c.collection_state<>'collectible' OR
        c.total_service_cents<>p.total_service_cents OR c.status_column<>p.status_column OR NOT EXISTS (
       SELECT 1 FROM stripe_payment_shadow_v1 s
       JOIN stripe_payment_ledger_v1 l USING(account_hash,livemode,reference_hash,event_hash,booking_id,installment_id)
       JOIN stripe_writeback_outbox_v1 o USING(account_hash,livemode,reference_hash)
       WHERE s.account_hash=c.account_hash AND s.livemode=c.livemode AND s.reference_hash=c.reference_hash
        AND s.booking_id=c.booking_id AND s.installment_id=c.installment_id AND s.decision='credit'
        AND s.service_cents=c.service_cents AND s.gross_cents=c.gross_cents AND l.amount_cents=c.gross_cents
        AND o.state='disabled')))))
 AND NOT EXISTS (
   SELECT 1 FROM stripe_payment_shadow_v1 s WHERE s.account_hash=p.account_hash
    AND s.livemode=p.livemode AND s.booking_id=p.booking_id
    AND s.decision IN ('dispute_review','refund_review','locked','expired'))
 AND p.prior_service_cents=coalesce((
   SELECT max(s.prior_service_cents+s.service_cents) FROM stripe_payment_shadow_v1 s
   WHERE s.account_hash=p.account_hash AND s.livemode=p.livemode AND s.booking_id=p.booking_id
    AND s.decision='credit'),0)
 AND NOT EXISTS (
   SELECT 1 FROM stripe_payment_ledger_v1 l WHERE l.account_hash=p.account_hash AND l.livemode=p.livemode
    AND (l.installment_id=p.installment_id OR l.reference_hash=p.reference_hash OR (l.booking_id=p.booking_id
      AND NOT EXISTS (SELECT 1 FROM stripe_payment_shadow_v1 s WHERE s.account_hash=l.account_hash
       AND s.livemode=l.livemode AND s.reference_hash=l.reference_hash AND s.event_hash=l.event_hash
       AND s.decision='credit' AND s.booking_id=l.booking_id AND s.installment_id=l.installment_id))))
 AND NOT EXISTS (SELECT 1 FROM stripe_writeback_outbox_v1 WHERE state<>'disabled')
RETURNING ${cols.join(',')}`;

const read = `SELECT ${cols.join(',')} FROM stripe_installment_crosswalk_v1
  WHERE account_hash=? AND livemode=1 AND reference_hash=?`;

async function persist(db,row,deadline,aliases) {
  const match = result => result?.success === true && result.results?.length === 1 &&
    cols.every((key,i)=>result.results[0][key] === row[i]);
  let result;
  try {
    result = await db.batch([db.prepare(reserve).bind(...row,deadline,...aliases), db.prepare(read).bind(row[0],row[2])]);
  } catch { throw new Error('uncertain-verify-only'); }
  check(Array.isArray(result) && result.length === 2, 'uncertain-verify-only');
  if (result[0]?.success === true && result[0].results?.length === 0)
    throw new Error(match(result[1]) ? 'already-reserved-no-release' : 'conflict');
  check(result.every(match), 'uncertain-verify-only');
}

function authorize(b,i,plan,t,guard) {
  const floor = checkBoundary(plan,t);
  check(validBooking(b.booking) && !b.booking.endsWith('-244') &&
    id(b.payment) && id(b.installment) && id(b.revision) &&
    new Set([b.booking,b.payment,b.installment]).size===3,'identity');
  check(b.state === 'collectible' && b.currency === 'usd' && i.custody === 'held-unreleased' &&
    b.account === plan.account && b.epoch === plan.epoch && b.confirmed === plan.confirmed &&
    ['booking','payment','installment','account','epoch','confirmed','revision','gross','expires'].every(k=>b[k]===i[k]),'authority');
  check(b.column === (b.booking.endsWith('-204') ? 'Y' : 'X'), 'column');
  check([b.total,b.prior,b.remaining,b.gross,b.service,b.reimbursement].every(cents) &&
    b.total>0 && b.service>0 && b.service+b.reimbursement===b.gross &&
    b.prior+b.remaining===b.total && b.service<=b.remaining, 'balance');
  check(Number.isSafeInteger(b.asOf) && b.asOf>=floor && b.asOf<=t && t-b.asOf<=60 &&
    Number.isSafeInteger(b.expires) && b.expires>t && b.expires<=b.asOf+3600 &&
    Number.isSafeInteger(i.created) && i.created>=floor && i.created<=t && t-i.created<=300, 'expired');
  guard.assertNew(b.booking,b.payment,b.installment,...[i.intent,i.session].filter(v=>v!==null));
  return floor;
}

// Assemble once from protected server configuration. Only the installment
// selector crosses the request boundary. No production caller is attached.
export function makeProducer({ db, plan, history, bookingApprovals, issueApprovals, bookingSource, issueSource,
  credential, audit, transport }) {
  const p = Object.freeze(structuredClone(plan));
  check(p.mode==='approved-live-shadow' && p.version===API_VERSION && p.outbox==='disabled' &&
    digestShape(p.account) && p.binding==='hfla-payments-production', 'configuration');
  const guard = exclusionGuard(history,p.historyRoot);
  const verify = readProcessor({credential,audit,account:p.account,version:p.version},transport);
  // Independent out-of-band digests. Do not derive either list from the submitted records.
  check(bookingSource !== issueSource && bookingApprovals !== issueApprovals,'separation');
  function pinList(list) {
    const pins = new Map();
    for (const {installment, digest} of list) {
      check(id(installment) && !pins.has(installment) && digestShape(digest),'approval');
      pins.set(installment,digest);
    }
    return pins;
  }
  const bookings=pinList(bookingApprovals), issues=pinList(issueApprovals);
  async function load(installment) {
    check(id(installment) && bookings.has(installment) && issues.has(installment),'unapproved');
    let b,i;
    try {
      [b,i]=structuredClone(await Promise.all([bookingSource(installment),issueSource(installment)]));
    } catch { throw new Error('authority-unavailable'); }
    check(pinRecord('booking',b)===bookings.get(installment) && pinRecord('issue',i)===issues.get(installment) &&
      b.installment===installment,'authority-changed');
    return {b,i};
  }
  return async function enroll(installment) {
    const {b,i}=await load(installment);
    const floor=authorize(b,i,p,now(),guard);
    const limit=await verify(i,floor,now());
    // Refresh all proofs while the issuer holds the capability. Only the
    // committed final INSERT authorizes capture. Uncertain ACKs never authorize distribution.
    const refreshed=await load(installment);
    check(limit===await verify(refreshed.i,floor,now()),'session-expiry-drift');
    const final=await load(installment);
    authorize(final.b,final.i,p,now(),guard);
    const row=[b.account,1,sha('c102/reference/'+(i.intent??i.session)),null,i.session===null?null:sha('b3/session/'+i.session),
      b.booking,b.installment,'collectible',b.gross,b.service,b.reimbursement,b.total,b.prior,b.column,b.expires];
    // Pin a known PI as well as its Session. Only deferred Checkout may use
    // the Session as its sole reference. Reject occupied historical namespaces.
    const aliases=[i.intent,i.session].map(value=>value===null?null:sha('b3/reference/'+value));
    const deadline=Math.min(limit,b.asOf+61,i.created+301,b.expires);
    check(now()<deadline,'too-late');
    await persist(db,row,deadline,aliases);
    // Never expose the PI, Checkout URL, client secret, or a pay button here.
    return Object.freeze({enrolled:true,writeback:false});
  };
}
