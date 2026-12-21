import { authenticate, hash, stripeId } from './signing.mjs';
import { verify, versionAllowed } from './authority.mjs';
import { record } from './storage.mjs';

const route = '/api/stripe/webhook';
const reply = (status = 503) => new Response(null, { status, headers: { 'cache-control': 'no-store' } });

async function receive(request, cfg) {
  try {
    if (request.method !== 'POST' || request.url !== cfg.origin + route ||
        typeof cfg.db?.prepare !== 'function' || typeof cfg.db.batch !== 'function' ||
        !hash(cfg.accountHash) || typeof cfg.read !== 'function' ||
        typeof cfg.secret !== 'string' || !/^whsec_[A-Za-z0-9]{16,256}$/.test(cfg.secret)) return reply();
    const { event, status } = await authenticate(request, cfg.secret);
    if (status) return reply(status);
    const fact = await verify(event, cfg);
    if (!fact) return reply(400);
    return reply(await record(event, fact, cfg));
  } catch {
    // Never echo a payload, account, payment, server binding or provider error.
    return reply();
  }
}

function stripeReader(key, version) {
  return async path => {
    if (!/^\/v1\/(?:account|balance|(?:checkout\/sessions|payment_intents|charges|disputes)\/[A-Za-z0-9_]+)$/.test(path)) {
      throw Error('unapproved read');
    }
    const response = await fetch('https://api.stripe.com' + path, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + key, 'stripe-version': version, 'cache-control': 'no-store' },
    });
    if (response.status !== 200 || response.redirected) throw Error('unavailable');
    return response.json();
  };
}

// Sole Pages entry. No preview relay, simulation hook or legacy fallback.
export async function handleProduction(request, env) {
  try {
    const origin = 'https://happyfacesla.com';
    const mode = env?.HFLA_STRIPE_WEBHOOK_MODE;
    if (mode === 'dark') {
      const blocked = reply();
      blocked.headers.set('X-HFLA-Webhook-Mode', 'dark');
      return blocked;
    }
    if (mode !== 'approved-live-shadow' ||
        request.url !== origin + route || request.method !== 'POST' ||
        !hash(env.HFLA_STRIPE_ACCOUNT_HASH) || !versionAllowed(env.HFLA_STRIPE_API_VERSION) ||
        typeof env.HFLA_STRIPE_LIVE_AFTER !== 'string' || !/^[1-9]\d{9}$/.test(env.HFLA_STRIPE_LIVE_AFTER) ||
        Number(env.HFLA_STRIPE_LIVE_AFTER) > Math.floor(Date.now()/1000) ||
        typeof env.STRIPE_READ_KEY !== 'string' || !/^rk_live_[A-Za-z0-9]{16,256}$/.test(env.STRIPE_READ_KEY)) return reply();
    return receive(request, {
      live: true, origin, db: env.PAYMENTS_D1, secret: env.STRIPE_WEBHOOK_SECRET,
      accountHash: env.HFLA_STRIPE_ACCOUNT_HASH, version: env.HFLA_STRIPE_API_VERSION,
      start: Number(env.HFLA_STRIPE_LIVE_AFTER), read: stripeReader(env.STRIPE_READ_KEY, env.HFLA_STRIPE_API_VERSION),
    });
  } catch {
    return reply();
  }
}

// The disposable relay must not convey a customer's, booking's or connected
// account's data. Stripe includes empty billing/address objects on test cards.
function isolatedSnapshot(event) {
  const pending = [event];
  while (pending.length) {
    const item = pending.pop();
    if (item.object === 'account' || item.object === 'customer') return false;
    for (const [key, value] of Object.entries(item)) {
      if (key === 'livemode' && value !== false) return false;
      if (key === 'metadata' && (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length)) {
        return false;
      }
      if (value === null) continue;
      if (/(?:^|_)(?:account|customer|booking|installment)(?:_?id)?$/i.test(key) ||
          /^(?:customer|booking|installment)_/i.test(key) ||
          ['context','on_behalf_of','transfer_data','transfer_group','source_transfer',
           'application_fee','shipping','receipt_email'].includes(key)) return false;
      if (key === 'billing_details' && (typeof value !== 'object' || Array.isArray(value) ||
          Object.entries(value).some(([field, v]) => v !== null && (field !== 'address' ||
            typeof v !== 'object' || Array.isArray(v) || Object.values(v).some(x => x !== null))))) return false;
      if (typeof value === 'object') pending.push(value);
    }
  }
  return true;
}

// Only the separately bundled Access-protected wrapper may invoke this export.
// It authenticates each readback and injects the exact server-pinned test pair.
export async function handlePreview(request, env, read) {
  try {
    if (env?.HFLA_STRIPE_WEBHOOK_MODE !== 'approved-test-shadow' ||
        typeof env.PREVIEW_ORIGIN !== 'string' ||
        !/^https:\/\/[a-f0-9]{8}\.hfla-staging-preview\.pages\.dev$/.test(env.PREVIEW_ORIGIN) ||
        !stripeId(env.EXPECTED_PI, 'pi_') || !stripeId(env.EXPECTED_CHARGE, 'ch_')) return reply();
    return receive(request, {
      live: false, origin: env.PREVIEW_ORIGIN, db: env.STAGING_DB, secret: env.STRIPE_TEST_WEBHOOK_SECRET,
      accountHash: env.ACCOUNT_HASH, start: 1, read,
      pinned(event, fact) {
        const o = event.data.object;
        return ['payment_intent.succeeded','charge.succeeded'].includes(event.type) &&
          fact.pi === env.EXPECTED_PI && fact.charge === env.EXPECTED_CHARGE && fact.amount === 100 &&
          o.metadata && isolatedSnapshot(event);
      },
      enrolled(c) {
        return c.booking_id === 'BOOK-REAL-204' && c.installment_id === 'cpf-204-01' &&
          c.collection_state === 'collectible' && c.status_column === 'Y' && hash(c.charge_hash) &&
          c.session_hash === null && c.total_service_cents === 30000 && c.prior_service_cents === 6000 &&
          c.service_cents === 100 && c.reimbursement_cents === 0 && c.valid_until > Math.floor(Date.now()/1000);
      },
    });
  } catch {
    return reply();
  }
}
