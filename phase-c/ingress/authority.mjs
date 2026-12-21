import { digest, stripeId } from './signing.mjs';

const cents = n => Number.isSafeInteger(n) && n >= 0 && n <= 99999999;
const intentId = value => stripeId(value, 'pi_');
const chargeId = value => stripeId(value, 'ch_');
const sessionId = (value, live) => stripeId(value, live ? 'cs_live_' : 'cs_test_');
const validTime = (n, start) => Number.isSafeInteger(n) && n >= start && n <= Math.floor(Date.now() / 1000) + 300;

export function versionAllowed(version) {
  if (typeof version !== 'string' || !/^2026-\d{2}-\d{2}\.(?:clover|dahlia|endive)$/.test(version)) return false;
  const day = version.slice(0, 10);
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function direct(obj, live) {
  return obj?.livemode === live && obj.currency === 'usd' && obj.on_behalf_of == null &&
    obj.account == null && obj.context == null && obj.transfer_data == null && obj.source_transfer == null &&
    obj.transfer_group == null && obj.application_fee == null && (obj.application_fee_amount ?? 0) === 0;
}

function captured(obj) {
  return obj.status === 'succeeded' && obj.paid === true && obj.captured === true &&
    obj.amount_captured === obj.amount && cents(obj.amount_refunded) && obj.amount_refunded <= obj.amount &&
    obj.refunded === (obj.amount_refunded === obj.amount);
}

function succeeded(obj) {
  return obj.status === 'succeeded' && obj.amount_received === obj.amount &&
    obj.amount_capturable === 0 && chargeId(obj.latest_charge);
}

function noPayment(obj) {
  return ['requires_payment_method', 'canceled'].includes(obj.status) && obj.amount_received === 0 &&
    obj.amount_capturable === 0 && (obj.latest_charge === null || chargeId(obj.latest_charge));
}

// Project only provider identities and monetary facts. Ignore all booking,
// allocation, balance and account hints in customer-controlled metadata.
function snapshot(event, cfg) {
  const o = event?.data?.object;
  if (event?.object !== 'event' || !stripeId(event.id, 'evt_') || event.livemode !== cfg.live ||
      event.account != null || event.context != null || !validTime(event.created, cfg.start) ||
      !versionAllowed(event.api_version) || (cfg.live && event.api_version !== cfg.version) ||
      !direct(o, cfg.live)) return null;
  const amount = o.object === 'checkout.session' ? o.amount_total : o.amount;
  if (!cents(amount) || amount < 1) return null;
  switch (event.type) {
    case 'payment_intent.succeeded':
    case 'payment_intent.payment_failed': {
      const success = event.type === 'payment_intent.succeeded';
      if (o.object !== 'payment_intent' || !intentId(o.id) || !(success ? succeeded(o) : noPayment(o))) return null;
      return { pi: o.id, charge: o.latest_charge, amount, decision: success ? 'credit' : 'failed' };
    }
    case 'charge.succeeded':
    case 'charge.refunded': {
      const refund = event.type === 'charge.refunded';
      if (o.object !== 'charge' || !chargeId(o.id) || !intentId(o.payment_intent) || !captured(o) ||
          (o.amount_refunded > 0) !== refund || (!refund && o.disputed === true)) return null;
      return { pi: o.payment_intent, charge: o.id, amount, decision: refund ? 'refund_review' : 'credit' };
    }
    case 'checkout.session.completed':
    case 'checkout.session.expired': {
      const expired = event.type === 'checkout.session.expired';
      if (o.object !== 'checkout.session' || !sessionId(o.id, cfg.live) || o.mode !== 'payment' ||
          o.status !== (expired ? 'expired' : 'complete') || o.payment_status !== (expired ? 'unpaid' : 'paid') ||
          !(intentId(o.payment_intent) || (expired && o.payment_intent === null))) return null;
      return { pi: o.payment_intent, session: o.id, amount, decision: expired ? 'expired' : 'credit' };
    }
    case 'charge.dispute.created':
      if (o.object !== 'dispute' || !stripeId(o.id, 'dp_') || !chargeId(o.charge) || !intentId(o.payment_intent) ||
          !['needs_response','warning_needs_response','under_review','warning_under_review'].includes(o.status)) return null;
      return { pi: o.payment_intent, charge: o.charge, dispute: o.id, amount, decision: 'dispute_review' };
    default:
      return null;
  }
}

// A Checkout Session can be reserved before its PI exists. Do not grant a
// credit on the strength of metadata, payment amount, or webhook order.
async function resolveSession(fact, intent, cfg) {
  const list = await cfg.read('/v1/checkout/sessions?payment_intent=' + fact.pi + '&limit=100');
  if (list?.object !== 'list' || list.url !== '/v1/checkout/sessions' ||
      list.has_more !== false || !Array.isArray(list.data) || list.data.length > 1) return false;
  if (!list.data.length) return !fact.session;
  const row = list.data[0];
  if (!sessionId(row?.id, true) || (fact.session && row.id !== fact.session)) return false;
  const fresh = await cfg.read('/v1/checkout/sessions/' + row.id);
  const valid = s => direct(s, true) && s.object === 'checkout.session' && s.id === row.id &&
    s.payment_intent === fact.pi && validTime(s.created, cfg.start) && s.created <= intent.created &&
    s.mode === 'payment' && s.amount_total === intent.amount &&
    s.payment_link === null && s.recovered_from === null &&
    (fact.decision === 'failed' || fact.decision === 'expired'
      ? ['open','expired'].includes(s.status) && s.payment_status === 'unpaid'
      : s.status === 'complete' && s.payment_status === 'paid');
  if (!valid(row) || !valid(fresh) || fresh.created !== row.created ||
      fresh.status !== row.status || fresh.payment_status !== row.payment_status) return false;
  fact.session = row.id;
  return true;
}

// The preview transport supplies authenticated, fresh readbacks. Production
// always uses the fixed-origin, read-only Stripe transport from handler.mjs.
export async function verify(event, cfg) {
  const fact = snapshot(event, cfg);
  if (!fact || (!cfg.live && !cfg.pinned(event, fact))) return null;
  const { read, live, accountHash } = cfg;
  const account = await read('/v1/account');
  if (account?.object !== 'account' || !stripeId(account.id, 'acct_') || await digest(account.id) !== accountHash) return null;
  const balance = await read('/v1/balance');
  if (balance?.object !== 'balance' || balance.livemode !== live) return null;

  const o = event.data.object;
  if (fact.session) {
    const session = await read('/v1/checkout/sessions/' + fact.session);
    if (!direct(session, live) || session.object !== 'checkout.session' || session.id !== fact.session ||
        !validTime(session.created, cfg.start) || (cfg.c102 && event.created < session.created) || session.mode !== 'payment' ||
        session.payment_intent !== fact.pi || session.amount_total !== fact.amount ||
        session.status !== o.status || session.payment_status !== o.payment_status) return null;
  }
  if (fact.pi === null) return fact;
  const intent = await read('/v1/payment_intents/' + fact.pi);
  if (!direct(intent, live) || intent.object !== 'payment_intent' || intent.id !== fact.pi ||
      (live && !validTime(intent.created, cfg.start)) || !cents(intent.amount) || !intent.amount ||
      (!fact.dispute && intent.amount !== fact.amount) ||
      (fact.charge !== undefined && intent.latest_charge !== fact.charge)) return null;
  if (cfg.c102 && (event.created < intent.created || !await resolveSession(fact, intent, cfg))) return null;
  if (fact.decision === 'failed' || fact.decision === 'expired') {
    if (!noPayment(intent) || (fact.decision === 'failed' && intent.status !== o.status)) return null;
    return { ...fact, charge: intent.latest_charge };
  }
  if (!succeeded(intent)) return null;
  fact.charge = intent.latest_charge;
  // The disposable, single-intent relay has no Charge read permission. The
  // actual live path never substitutes an intent for a fresh Charge lookup.
  if (!live) return fact;
  const charge = await read('/v1/charges/' + fact.charge);
  if (!direct(charge, live) || charge.object !== 'charge' || charge.id !== fact.charge ||
      charge.payment_intent !== fact.pi || charge.amount !== intent.amount || !captured(charge) ||
      !validTime(charge.created, cfg.start) || typeof charge.disputed !== 'boolean') return null;
  if (fact.dispute) {
    const dispute = await read('/v1/disputes/' + fact.dispute);
    if (!direct(dispute, live) || dispute.object !== 'dispute' || dispute.id !== fact.dispute ||
        dispute.charge !== fact.charge || dispute.payment_intent !== fact.pi ||
        !charge.disputed || dispute.amount !== fact.amount || dispute.amount > intent.amount ||
        dispute.status !== o.status) return null;
    fact.adjustment = dispute.amount;
    fact.amount = intent.amount;
  } else if (fact.decision === 'refund_review') {
    if (charge.amount_refunded !== o.amount_refunded) return null;
    fact.adjustment = charge.amount_refunded;
  } else if (charge.amount_refunded || charge.disputed) {
    fact.decision = 'locked';
  }
  return fact;
}
