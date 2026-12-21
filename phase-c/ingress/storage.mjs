import { digest } from './signing.mjs';

const crosswalk = `SELECT * FROM stripe_installment_crosswalk_v1
  WHERE account_hash=? AND livemode=? AND reference_hash=?`;

// Serialize replay detection and commit in the same batch. The trigger
// independently fences an overlapping credit or a changed booking balance.
const conflict = `s.account_hash=? AND s.livemode=? AND
  (s.event_hash=? OR (?=1 AND s.reference_hash=? AND
   s.decision IN ('credit','locked','expired','refund_review','dispute_review')))`;
const insert = `INSERT INTO stripe_payment_shadow_v1
  (account_hash,livemode,event_hash,reference_hash,booking_id,installment_id,event_type,decision,
   gross_cents,service_cents,reimbursement_cents,total_service_cents,prior_service_cents,due_cents,adjustment_cents)
  SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
  WHERE NOT EXISTS (SELECT 1 FROM stripe_payment_shadow_v1 s WHERE ${conflict})
  RETURNING event_hash`;
const read = `SELECT s.*,l.event_hash AS ledger_event,l.booking_id AS ledger_booking,
    l.installment_id AS ledger_part,l.amount_cents AS ledger_amount,l.currency,o.state
  FROM stripe_payment_shadow_v1 s
  LEFT JOIN stripe_payment_ledger_v1 l USING(account_hash,livemode,reference_hash)
  LEFT JOIN stripe_writeback_outbox_v1 o USING(account_hash,livemode,reference_hash)
  WHERE ${conflict}`;

export async function record(event, fact, cfg) {
  const { db, accountHash, live } = cfg;
  const mode = Number(live);
  const primary = await digest((cfg.c102 ? 'c102' : 'b3') + '/reference/' + (fact.pi ?? fact.session));
  const deferred = cfg.c102 && fact.pi && fact.session ? await digest('c102/reference/' + fact.session) : null;
  const eventHash = await digest('b3/event/' + event.id);
  // A known PI is pinned at reservation. A deferred session has its own key.
  // Never choose between two candidates or accept an older namespace.
  const match = deferred
    ? await db.prepare('SELECT * FROM stripe_installment_crosswalk_v1 WHERE account_hash=? AND livemode=? AND reference_hash IN (?,?)')
        .bind(accountHash, mode, primary, deferred).all()
    : await db.prepare(crosswalk).bind(accountHash, mode, primary).all();
  if (match?.success !== true || !Array.isArray(match.results)) return 503;
  if (match.results.length !== 1) return 409;
  const c = match.results[0];
  const reference = deferred && c.reference_hash === deferred ? deferred : primary;
  if (cfg.c102 && ((c.session_hash !== null) !== !!fact.session ||
      !/^BOOK-REAL-\d{8}-\d{3}$/.test(c.booking_id) ||
      c.status_column !== (c.booking_id.endsWith('-204') ? 'Y' : 'X'))) return 409;
  if (c.account_hash !== accountHash || c.livemode !== mode || c.reference_hash !== reference ||
      c.gross_cents !== fact.amount || c.gross_cents !== c.service_cents + c.reimbursement_cents ||
      (c.charge_hash !== null && (!fact.charge || c.charge_hash !== await digest('b3/charge/' + fact.charge))) ||
      (fact.session && c.session_hash !== await digest('b3/session/' + fact.session)) ||
      (!live && !cfg.enrolled(c))) return 409;

  let { decision } = fact;
  if (decision === 'credit' && (c.collection_state !== 'collectible' ||
      /(?:^|[-_])0*244$/.test(c.booking_id) || c.prior_service_cents + c.service_cents > c.total_service_cents)) {
    decision = 'locked';
  }
  const expired = decision === 'credit' && c.valid_until <= Math.floor(Date.now()/1000);
  if (expired) decision = 'locked';
  const allocation = credit => {
    const service = credit ? c.service_cents : 0;
    return [service, credit ? c.reimbursement_cents : 0, c.total_service_cents - c.prior_service_cents - service];
  };
  const successEvent = decision === 'credit' || decision === 'locked';
  const keys = [accountHash, mode, eventHash, Number(successEvent), reference];
  const [principal, extra, remaining] = allocation(decision === 'credit');
  const batch = await db.batch([
    db.prepare(insert).bind(accountHash, mode, eventHash, reference, c.booking_id, c.installment_id, event.type,
      decision, c.gross_cents, principal, extra, c.total_service_cents, c.prior_service_cents,
      remaining, fact.adjustment ?? 0, ...keys),
    db.prepare(read).bind(...keys),
  ]);
  if (!Array.isArray(batch) || batch.length !== 2 ||
      !batch.every(r => r?.success === true && Array.isArray(r.results))) return 503;
  const [inserted, rows] = batch.map(r => r.results);
  if (inserted.length > 1 || !rows.length) return 503;
  // Expiry fences new credits. A previously committed credit can still be
  // reconciled after expiry, only with a fresh success and full readback.
  if (live && expired && !inserted.length && rows.length === 1 && rows[0].decision === 'credit') {
    decision = 'credit';
  }
  const [service, reimbursement, due] = allocation(decision === 'credit');
  const row = rows.find(r => r.event_hash === eventHash) ??
    rows.find(r => r.reference_hash === reference && r.decision === decision);
  if (!row || row.reference_hash !== reference || row.decision !== decision ||
      (row.event_hash === eventHash && row.event_type !== event.type)) return inserted.length ? 503 : 409;
  if (row.account_hash !== accountHash || row.livemode !== mode || row.booking_id !== c.booking_id ||
      row.installment_id !== c.installment_id || row.gross_cents !== c.gross_cents ||
      row.service_cents !== service || row.reimbursement_cents !== reimbursement ||
      row.total_service_cents !== c.total_service_cents || row.prior_service_cents !== c.prior_service_cents ||
      row.due_cents !== due || row.adjustment_cents !== (fact.adjustment ?? 0)) return 503;
  if (decision === 'credit' && (row.ledger_event !== row.event_hash || row.ledger_booking !== c.booking_id ||
      row.ledger_part !== c.installment_id || row.ledger_amount !== c.gross_cents ||
      row.currency !== 'usd' || row.state !== 'disabled')) return 503;
  if (!inserted.length) return live ? 200 : 409;
  return inserted[0].event_hash === eventHash && row.event_hash === eventHash && rows.length === 1 ? 202 : 503;
}
