// Server-only read adapter. No API key access from browsers or webhook input.
import { check, digestShape, sha } from './history.mjs';

export const API_VERSION = '2026-04-22.dahlia';
export const RESOURCES = Object.freeze(['account','balance','charges','checkout/sessions','disputes','payment_intents']);
const positive = n => Number.isSafeInteger(n) && n > 0;
const strictSeconds = n => positive(n) && String(n).length === 10;
const fresh = (at, start, now) => strictSeconds(at) && at >= start && at <= now;

// The operator stamps a new future UTC boundary per activation. No default or timer.
export function prepareCutoff(iso) {
  const prepared = Math.floor(Date.now()/1000);
  const epoch = Date.parse(iso)/1000;
  check(typeof iso === 'string' && strictSeconds(epoch) && new Date(epoch*1000).toISOString() ===
    iso.replace(/Z$/, '.000Z') && epoch > prepared, 'future-UTC-required');
  return Object.freeze({ prepared, epoch });
}
export function checkBoundary(plan, now) {
  check(strictSeconds(plan.prepared) && strictSeconds(plan.epoch) && strictSeconds(plan.confirmed) &&
    plan.prepared < plan.epoch && plan.epoch <= plan.confirmed && plan.confirmed <= now, 'inactive');
  return plan.confirmed;
}

// The trusted private host must supply an independently audited, newly issued key
// fingerprint and effective grants. A restricted prefix is not proof of permissions.
export function readProcessor({ credential, audit, account, version }, transport = globalThis.fetch) {
  check(version === API_VERSION && digestShape(account) && audit?.account === account &&
    audit.newDedicated === true && typeof credential === 'string' && /^rk_live_[A-Za-z0-9]{16,256}$/.test(credential)
    && digestShape(audit.fingerprint) && sha(credential) === audit.fingerprint &&
    audit.connected === 0 && audit.writes === 0 && Array.isArray(audit.reads) &&
    JSON.stringify([...audit.reads].sort()) === JSON.stringify(RESOURCES), 'processor-grants');

  async function read(path) {
    try {
      const r = await transport('https://api.stripe.com/v1/' + path, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer ' + credential, 'stripe-version': version, 'cache-control': 'no-store' },
      });
      check(r.status === 200 && !r.redirected, 'processor-response');
      return await r.json();
    } catch { throw new Error('processor-read'); }
  }

  const own = obj => obj?.livemode === true && obj.currency === 'usd' &&
    ['account','context','on_behalf_of','transfer_data','transfer_group','source_transfer','application_fee']
      .every(k => obj[k] == null) && (obj.application_fee_amount ?? 0) === 0;
  const list = (r, path) => r?.object === 'list' && r.url === '/v1/' + path &&
    Array.isArray(r.data) && r.has_more === false;

  return async function verifyBeforeRelease({ intent, session, gross, expires, created }, start, now) {
    const sessionId = typeof session === 'string' && /^cs_live_[A-Za-z0-9]{6,128}$/.test(session);
    check((intent === null && sessionId) ||
      (typeof intent === 'string' && /^pi_[A-Za-z0-9]{6,128}$/.test(intent) &&
      (session === null || sessionId)), 'reference');
    const a = await read('account');
    check(a?.object === 'account' && typeof a.id === 'string' && /^acct_[A-Za-z0-9]+$/.test(a.id) && sha(a.id) === account, 'account');
    const balance = await read('balance');
    check(balance?.object === 'balance' && balance.livemode === true, 'mode');
    const checkSession = s => own(s) && s.object === 'checkout.session' && s.id === session &&
      s.payment_intent === intent && fresh(s.created,start,now) && s.created <= created &&
      s.status === 'open' && s.payment_status === 'unpaid' && s.mode === 'payment' &&
      s.amount_total === gross && s.payment_link === null && s.recovered_from === null &&
      strictSeconds(s.expires_at) && s.expires_at > now && s.expires_at <= expires;
    // Checkout commonly defers PI creation until confirmation. Pin the held
    // Session itself. The receiver resolves the actual PI from Stripe later.
    if (intent === null) {
      const current = await read('checkout/sessions/' + session);
      check(checkSession(current) && current.created === created, 'session-readback');
      return current.expires_at;
    }
    const pi = await read('payment_intents/' + intent);
    check(own(pi) && pi.object === 'payment_intent' && pi.id === intent &&
      fresh(pi.created,start,now) && pi.created === created && pi.amount === gross &&
      pi.status === 'requires_payment_method' && pi.payment_method === null &&
      pi.amount_received === 0 && pi.amount_capturable === 0 && pi.latest_charge === null &&
      pi.last_payment_error === null && pi.canceled_at === null, 'intent');
    const query = '?payment_intent=' + intent + '&limit=100';
    const charges = await read('charges' + query);
    check(list(charges,'charges') && charges.data.length === 0, 'prior-attempt');

    // PI events themselves contain no session age. Never infer absence from metadata.
    const linked = await read('checkout/sessions' + query);
    check(list(linked,'checkout/sessions') && linked.data.length <= 1, 'ambiguous-sessions');
    check(linked.data.length === Number(session !== null), 'session-count');
    if (session !== null) {
      check(checkSession(linked.data[0]), 'session-list');
      const current = await read('checkout/sessions/' + session);
      check(checkSession(current) && current.created === linked.data[0].created &&
        current.expires_at === linked.data[0].expires_at, 'session-readback');
      return current.expires_at;
    }
    return expires;
  };
}
