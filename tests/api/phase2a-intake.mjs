// Synthetic SQLite fixtures only. No application credentials or external calls.
import { turnstileFixture } from './turnstile-fixture.mjs';
const verification = turnstileFixture('fixture.invalid');
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { reconcileEffect, retryEffect } from '../../src/lib/quote-request/intake.ts';

const email = ['demo', 'example.invalid'].join('@');
const direct = { first_name: 'Synthetic', email, source_page: '/contact/', consent_to_contact: true,
  message: 'first', gclid: 'TEST-click-fixture', gbraid: 'TEST-braid-fixture' };
const wizard = { firstName: 'Synthetic', email, sourcePage: '/plan-my-party/', eventCity: 'Fixture',
  consentAcknowledgement: true, specialRequests: 'first' };
const key = () => 'qrq_' + crypto.randomUUID();
const origin = 'https://fixture.invalid';

function setup(t, enabled = false) {
  const db = createDb();
  const env = { ...verification.bindings, QUOTE_REQUESTS_D1: db, PHASE2A_DISPATCH_ENABLED: String(enabled),
    QUOTE_REQUEST_MAKE_WEBHOOK_URL: 'https://receiver.invalid' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', verification.provider(async (_target, options) => {
    calls.push(JSON.parse(options.body));
    return new Response('Accepted');
  }));
  t.after(() => db.sql.close());
  return { db, env, calls };
}

async function post(handler, env, body) {
  const path = handler === lead ? '/api/lead' : '/api/quote-request';
  const request = new Request(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID() },
    body: JSON.stringify({ ...body, ...verification.proof(path) }) });
  const response = await handler({ request, env });
  return { status: response.status, ...await response.json() };
}

function decision(id, effect, version, observed = 'absent') {
  return {
    websiteLeadId: id, effect, expectedVersion: version,
    outcome: observed === 'absent' ? 'failed' : 'confirmed',
    evidence: { websiteLeadId: id, reference: crypto.randomUUID(), kind: effect === 'owner' ? 'gmail' : effect,
      observed, observedAt: new Date().toISOString() },
  };
}

// Generated dummy credentials, fetch always mocked. No provider contact.
const fixtureTarget = () => new URL('/' + crypto.randomUUID(), 'https://' + ['hook', 'us1', 'make', 'com'].join('.')).href;

for (const [route, handler, base] of [['lead', lead, direct], ['quote', quote, wizard]]) {
  test(route + ' uses native auth only, without leaking the credential or replaying on denial', async t => {
    const { env, db } = setup(t, true);
    const credential = crypto.randomUUID();
    env.MAKE_WEBHOOK_API_KEY = credential;
    env.QUOTE_REQUEST_MAKE_WEBHOOK_URL = fixtureTarget();
    env.QUOTE_REQUEST_MAKE_SHARED_SECRET = crypto.randomUUID();
    if (handler === lead) env.PHASE2A_DISPATCH_ENABLED = 'native';
    const observed = [];
    globalThis.fetch.mock.mockImplementation(verification.provider(async (url, options) => {
      const h = new Headers(options.headers);
      observed.push([url === env.QUOTE_REQUEST_MAKE_WEBHOOK_URL, options.redirect,
        h.get('x-make-apikey') === credential, h.has('x-signature-sha256'), options.body.includes(credential)]);
      return new Response(null, { status: 403 });
    }));
    const payload = { ...base, quoteRequestIdempotencyKey: key() };
    const first = await post(handler, env, payload);
    const again = await post(handler, env, payload);
    assert.ok(first.persisted && again.duplicate && !again.ownerNotificationSent && !again.sheetWritten && !again.crmPosted);
    assert.deepEqual(observed, [[true, 'manual', true, false, false]]);
    const row = db.sql.prepare('SELECT * FROM website_intake').get();
    assert.equal(row.dispatch_state, 'failed');
    assert.equal(row.dispatch_failure_code, 'http_error');
    assert.ok(!JSON.stringify([first, again, row]).includes(credential));
  });

  test(route + ' native transport accepts only a valid binding and direct Make destination', async t => {
    const { db, env, calls } = setup(t, true);
    const valid = fixtureTarget();
    const credential = crypto.randomUUID();
    const attempts = [
      [undefined, valid], ['', valid], [' ', valid], ['x\r\nmalformed', valid],
      [credential, 'https://receiver.invalid'], [credential, valid + '?key=x'],
      [credential, valid.replace('https:', 'http:')], [credential, valid.replace('.com/', '.com.invalid/')],
      [credential, valid.replace('.com/', '.com:8080/')], ['x'.repeat(513), valid],
      [credential, valid + '/'], [credential, valid + '/extra'],
    ];
    for (const [value, url] of attempts) {
      const result = await post(handler, { ...env, PHASE2A_DISPATCH_ENABLED: 'native', MAKE_WEBHOOK_API_KEY: value,
        QUOTE_REQUEST_MAKE_WEBHOOK_URL: url, QUOTE_REQUEST_MAKE_SHARED_SECRET: crypto.randomUUID() },
        { ...base, quoteRequestIdempotencyKey: key() });
      assert.ok(result.persisted);
    }
    assert.equal(calls.length, 0);
    assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM website_intake WHERE dispatch_failure_code='configuration'").get().n, attempts.length);
    for (const flag of [undefined, 'false', 'typo']) {
      await post(handler, { ...env, PHASE2A_DISPATCH_ENABLED: flag, QUOTE_REQUEST_MAKE_WEBHOOK_URL: valid },
        { ...base, quoteRequestIdempotencyKey: key() });
    }
    assert.equal(calls.length, 0);
    assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM website_intake WHERE dispatch_state='disabled'").get().n, 3);
    const received = await post(handler, { ...env, PHASE2A_DISPATCH_ENABLED: 'native',
      MAKE_WEBHOOK_API_KEY: credential, QUOTE_REQUEST_MAKE_WEBHOOK_URL: valid }, base);
    assert.ok(received.persisted && !received.ownerNotificationSent && !received.sheetWritten && !received.crmPosted);
    assert.equal(calls.length, 1);
    assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM website_intake WHERE dispatch_state='accepted'").get().n, 1);
  });

  test(route + ' preserves signed or unsigned legacy delivery only before cutover', async t => {
    const { env } = setup(t, true);
    const observed = [];
    globalThis.fetch.mock.mockImplementation(verification.provider(async (_, options) => {
      const h = new Headers(options.headers);
      observed.push([h.has('x-make-apikey'), /^[0-9a-f]{64}$/.test(h.get('x-signature-sha256') ?? '')]);
      return new Response(null, { status: 200 });
    }));
    await post(handler, env, { ...base, quoteRequestIdempotencyKey: key() });
    await post(handler, { ...env, QUOTE_REQUEST_MAKE_SHARED_SECRET: crypto.randomUUID() },
      { ...base, quoteRequestIdempotencyKey: key() });
    assert.deepEqual(observed, [[false, false], [false, true]]);
  });

  test(route + ' simultaneous requests commit once, then only a verified effect changes', async t => {
    const { env, db, calls } = setup(t, true);
    const body = { ...base, quoteRequestIdempotencyKey: key() };
    const receipts = await Promise.all(Array.from({ length: 5 }, () => post(handler, env, body)));
    assert.equal(receipts.filter(r => r.duplicate === false).length, 1);
    const id = receipts[0].website_lead_id;
    assert.ok(id && receipts.every(r => r.status === 200 && r.persisted && r.received && r.ok
      && r.leadId === id && r.website_lead_id === id && !r.ownerNotificationSent && !r.sheetWritten && !r.crmPosted));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].lead_id, id);
    assert.equal(calls[0].website_lead_id, id);
    assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM website_intake_effects WHERE state='pending'").get().n, 3);
    assert.equal(db.sql.prepare('SELECT dispatch_state FROM website_intake').get().dispatch_state, 'accepted');
    const changed = handler === lead ? { ...body, message: 'second' } : { ...body, specialRequests: 'second' };
    const conflict = await post(handler, env, changed);
    assert.equal(conflict.status, 409);
    assert.ok(!conflict.ok && !conflict.leadId);
    assert.equal(calls.length, 1);
    const proof = decision(id, 'owner', 0, 'present');
    assert.equal(await reconcileEffect(db, proof), true);
    assert.equal(await reconcileEffect(db, decision(id, 'owner', 1)), false);
    const duplicate = await post(handler, env, { ...body, submittedAt: 'changed clock' });
    assert.ok(duplicate.duplicate && duplicate.ownerNotificationSent && !duplicate.sheetWritten && !duplicate.crmPosted);
    assert.equal(calls.length, 1);
    const projected = db.sql.prepare('SELECT owner_notification_sent, sheet_written, crm_posted FROM quote_requests').get();
    if (handler === quote) assert.deepEqual(Object.values(projected), [1, 0, 0]);
    else assert.equal(projected, undefined);
  });

  test(route + ' keyless retries ignore generated times and preserve changed inquiries', async t => {
    const { env, db, calls } = setup(t);
    const attempts = await Promise.all([1, 2, 3].map(i => post(handler, env, { ...base, submittedAt: String(i) })));
    assert.equal(attempts.filter(r => r.duplicate).length, 2);
    const changed = handler === lead ? { ...base, message: 'different' } : { ...base, specialRequests: 'different' };
    const next = await post(handler, env, changed);
    assert.ok(next.ok && !next.duplicate && next.leadId !== attempts[0].leadId);
    const fresh = await post(handler, env, { ...base, quoteRequestIdempotencyKey: key() });
    assert.ok(fresh.ok && !fresh.duplicate && fresh.leadId !== attempts[0].leadId);
    assert.equal(calls.length, 0);
    assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM website_intake WHERE dispatch_state='disabled'").get().n, 3);
  });
}

test('no storage or aborted projection cannot generate an acknowledgement or send', async t => {
  const { env, db, calls } = setup(t, true);
  assert.equal((await post(lead, { ...env, QUOTE_REQUESTS_D1: undefined }, direct)).persisted, false);
  db.sql.exec("CREATE TRIGGER abort_projection BEFORE INSERT ON quote_requests BEGIN SELECT RAISE(ABORT, 'fault'); END");
  const rejected = await post(quote, env, wizard);
  assert.equal(rejected.status, 503);
  assert.ok(!rejected.ok && !rejected.leadId);
  assert.equal(db.sql.prepare('SELECT COUNT(*) n FROM website_intake').get().n, 0);
  assert.equal(db.sql.prepare('SELECT COUNT(*) n FROM website_intake_effects').get().n, 0);
  assert.equal(calls.length, 0);
});

test('transport uncertainty never confirms effects or authorizes blind replay', async t => {
  const { env, db } = setup(t, true);
  for (const [status, expected] of [[503, 'failed'], [null, 'unknown']]) {
    let sends = 0;
    globalThis.fetch.mock.mockImplementation(verification.provider(async () => {
      sends++;
      if (!status) throw new Error('mock timeout');
      return new Response('', { status });
    }));
    const body = { ...wizard, quoteRequestIdempotencyKey: key() };
    const initial = await post(quote, env, body);
    const duplicate = await post(quote, env, body);
    assert.ok(initial.persisted && !initial.sheetWritten && duplicate.duplicate && !duplicate.crmPosted);
    assert.equal(sends, 1);
    assert.equal(db.sql.prepare('SELECT dispatch_state FROM website_intake WHERE website_lead_id=?')
      .get(initial.leadId).dispatch_state, expected);
  }
});

test('no-key native Hire retries and direct-form retries preserve one receipt per form', async t => {
  const { env, db } = setup(t);
  for (const handler of [quote, lead]) {
    const path = handler === quote ? '/api/quote-request' : '/api/lead';
    const fields = handler === quote ? {
      source_page: '/hire-face-painter-los-angeles/', name: 'Fixture', eventDate: '2030-05-01',
      eventCity: 'Fixture', estimatedKids: '12', consentAcknowledgement: 'true',
    } : { ...direct, consent_to_contact: 'true', last_name: 'Fixture', event_date: '2030-05-01',
      event_city: 'Fixture', event_start_time: '09:00', event_type: 'birthday', estimated_guest_count: '10' };
    for (let i = 0; i < 2; i++) {
      const body = new URLSearchParams({ ...fields, ...verification.proof(path), email, phone: ['202', '555', '01', '08'].join('') });
      const request = new Request(origin + path, { method: 'POST', headers: { origin }, body });
      const result = await handler({ request, env });
      assert.equal(result.status, 200);
      assert.ok(result.headers.get('content-type').includes('text/html'));
    }
  }
  assert.equal(db.sql.prepare('SELECT COUNT(*) n FROM website_intake').get().n, 2);
});

test('private attribution stays in storage and cannot leak through the candidate', async t => {
  const { env, db, calls } = setup(t, true);
  await post(lead, env, direct);
  const saved = JSON.parse(db.sql.prepare('SELECT canonical_payload_json FROM website_intake').get().canonical_payload_json);
  assert.ok(saved.gclid === direct.gclid && saved.gbraid === direct.gbraid);
  assert.ok(!JSON.stringify(calls).includes(direct.gclid) && !JSON.stringify(calls).includes(direct.gbraid));
  assert.ok(!Object.hasOwn(calls[0], 'legacy_lead') && !Object.hasOwn(calls[0], 'lead'));
});

test('single-effect repair needs fresh, correctly scoped evidence and one atomic claim', async t => {
  const { env, db, calls } = setup(t);
  const { leadId } = await post(lead, env, direct);
  const absent = decision(leadId, 'sheet', 0);
  const wrong = { ...absent, evidence: { ...absent.evidence, kind: 'gmail' } };
  assert.equal(await reconcileEffect(db, wrong), false);
  assert.equal(await reconcileEffect(db, { ...absent, evidence: { ...absent.evidence, websiteLeadId: 'other' } }), false);
  assert.equal(await reconcileEffect(db, { ...absent, evidence: { ...absent.evidence, observedAt: new Date(0).toISOString() } }), false);
  assert.equal(await reconcileEffect(db, absent), true);
  const target = { websiteLeadId: leadId, effect: 'sheet', expectedVersion: 1 };
  const sent = [];
  const connector = async item => { sent.push(item); return true; };
  const outcomes = await Promise.all([retryEffect(db, target, connector), retryEffect(db, target, connector)]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].effect, 'sheet');
  assert.equal(sent[0].payload.lead_id, leadId);
  assert.equal(sent[0].idempotencyKey, leadId + '/sheet');
  assert.equal(calls.length, 0);
  assert.equal(await reconcileEffect(db, { ...absent, expectedVersion: 3, evidence: {
    ...absent.evidence, observedAt: new Date().toISOString(),
  } }), false);
  assert.equal(await reconcileEffect(db, decision(leadId, 'sheet', 3, 'present')), true);
  assert.equal(await retryEffect(db, { ...target, expectedVersion: 4 }, connector), false);
  assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM website_intake_effects WHERE state='pending'").get().n, 2);
});

test('schema can be reapplied without mutating historical rows or intake counts', async t => {
  const { env, db } = setup(t);
  const body = { ...wizard, quoteRequestIdempotencyKey: key() };
  const first = await post(quote, env, body);
  db.sql.exec(readFileSync(new URL('../../migrations/d1/0007_phase2a_intake.sql', import.meta.url), 'utf8'));
  const duplicate = await post(quote, env, body);
  assert.equal(duplicate.leadId, first.leadId);
  assert.equal(db.sql.prepare('SELECT COUNT(*) n FROM quote_requests').get().n, 1);
  assert.equal(db.sql.prepare('SELECT COUNT(*) n FROM website_intake_effects').get().n, 3);
});

test('measurement drift preserves a receipt and all projected paths exclude query and fragment', async t => {
  const { env, db, calls } = setup(t, true);
  for (const [handler, base] of [[lead, direct], [quote, wizard]]) {
    const page = handler === lead ? '/pricing/' : '/plan-my-party/';
    const url = origin + page + '?tracking=marker-one#marker-two';
    const body = { ...base, quoteRequestIdempotencyKey: key(),
      sourcePage: url, source_page: url, source_path: url, landing_page: url, referrer: url,
      first_landing_page: url, submit_landing_page: url, first_referrer: url, submit_referrer: url,
      utm_campaign: 'first', gclid: 'TEST-first-click' };
    const initial = await post(handler, env, body);
    const retried = await post(handler, env, { ...body, submittedAt: 'new clock',
      landing_page: page, source_page: page, sourcePage: page, referrer: page,
      utm_campaign: 'second', gclid: 'TEST-different-click', submit_gbraid: 'TEST-other-click' });
    assert.ok(initial.ok && retried.duplicate && retried.leadId === initial.leadId);
    const stored = db.sql.prepare('SELECT canonical_payload_json FROM website_intake WHERE website_lead_id=?')
      .get(initial.leadId).canonical_payload_json;
    assert.ok(!stored.includes('marker-one') && !stored.includes('marker-two'));
    assert.equal(JSON.parse(stored).utmCampaign, 'first');
    const projected = JSON.stringify(calls.at(-1));
    assert.ok(!projected.includes('marker-one') && !projected.includes('marker-two'));
    assert.ok(!projected.includes('TEST-first-click') && !projected.includes('TEST-different-click'));
  }
  assert.equal(calls.length, 2);
});

test('lost commit acknowledgement recovers the receipt without speculative delivery', async t => {
  const { db, env, calls } = setup(t, true);
  const prepare = db.prepare;
  let lost = true;
  db.prepare = query => {
    const statement = prepare(query);
    if (!lost || !query.includes('INSERT INTO website_intake ')) return statement;
    return { bind: (...args) => ({ async first() {
      await statement.bind(...args).first();
      lost = false;
      throw new Error('mock lost acknowledgement');
    } }) };
  };
  const body = { ...wizard, quoteRequestIdempotencyKey: key() };
  assert.equal((await post(quote, env, body)).persisted, false);
  const receipt = await post(quote, env, body);
  assert.ok(receipt.persisted && receipt.duplicate);
  assert.equal(calls.length, 0);
  assert.equal(db.sql.prepare('SELECT COUNT(*) n FROM website_intake').get().n, 1);
  assert.equal(db.sql.prepare('SELECT dispatch_state FROM website_intake').get().dispatch_state, 'dispatching');
});

test('loss of transport acknowledgement update leaves the original dispatch quarantined', async t => {
  const { db, env, calls } = setup(t, true);
  db.sql.exec("CREATE TRIGGER abort_ack BEFORE UPDATE OF dispatch_state ON website_intake BEGIN SELECT RAISE(ABORT,'fault'); END");
  const first = await post(lead, env, direct);
  const duplicate = await post(lead, env, direct);
  assert.ok(first.persisted && duplicate.duplicate && duplicate.leadId === first.leadId);
  assert.equal(await reconcileEffect(db, decision(first.leadId, 'owner', 0)), false);
  assert.equal(calls.length, 1);
});

test('malformed keys, prior quote keys and cross-route key reuse cannot create duplicates', async t => {
  const { db, env, calls } = setup(t, true);
  const clientKey = key();
  const accepted = await post(quote, env, { ...wizard, quoteRequestIdempotencyKey: clientKey });
  assert.equal((await post(lead, env, { ...direct, quoteRequestIdempotencyKey: clientKey })).status, 409);
  assert.equal((await post(lead, env, { ...direct, quoteRequestIdempotencyKey: {} })).status, 400);
  const priorKey = key();
  db.sql.prepare('UPDATE quote_requests SET idempotency_key=? WHERE lead_id=?').run(priorKey, accepted.leadId);
  assert.equal((await post(quote, env, { ...wizard, quoteRequestIdempotencyKey: priorKey })).status, 409);
  assert.equal(calls.length, 1);
});

test('a timed-out effect cannot be claimed a second time from the old absence observation', async t => {
  const { db, env } = setup(t);
  const { leadId } = await post(lead, env, direct);
  const target = { websiteLeadId: leadId, effect: 'owner', expectedVersion: 1 };
  assert.equal(await reconcileEffect(db, decision(leadId, 'owner', 0)), true);
  let count = 0;
  const uncertain = async () => { count++; throw new Error('mock timeout'); };
  assert.equal(await retryEffect(db, target, uncertain), false);
  assert.equal(await retryEffect(db, { ...target, expectedVersion: 3 }, uncertain), false);
  assert.equal(count, 1);
  assert.equal(await reconcileEffect(db, decision(leadId, 'owner', 3, 'present')), true);
});

test('stale in-flight markers require fresh post-threshold proof, never time-only takeover', async t => {
  const { db, env, calls } = setup(t);
  const { leadId } = await post(lead, env, direct);
  db.sql.exec("UPDATE website_intake SET dispatch_state='dispatching'");
  assert.equal(await reconcileEffect(db, decision(leadId, 'owner', 0)), false);
  const past = new Date(Date.now() - 61 * 60_000).toISOString();
  db.sql.prepare('UPDATE website_intake SET dispatch_updated_at=?').run(past);
  const target = { websiteLeadId: leadId, effect: 'owner', expectedVersion: 0 };
  assert.equal(await retryEffect(db, target, async () => { throw new Error('forbidden'); }), false);
  assert.equal(await reconcileEffect(db, decision(leadId, 'owner', 0, 'present')), true);
  assert.equal(await reconcileEffect(db, decision(leadId, 'sheet', 0)), true);
  db.sql.exec("UPDATE website_intake_effects SET state='retrying', version=2 WHERE effect='sheet'");
  assert.equal(await reconcileEffect(db, decision(leadId, 'sheet', 2, 'present')), false);
  db.sql.prepare("UPDATE website_intake_effects SET updated_at=? WHERE effect='sheet'").run(past);
  assert.equal(await reconcileEffect(db, decision(leadId, 'sheet', 2, 'present')), true);
  assert.equal(calls.length, 0);
});

test('three failed repairs require escalation even with a new absence proof', async t => {
  const { db, env } = setup(t);
  const { leadId } = await post(lead, env, direct);
  let sends = 0;
  for (let index = 0; index < 4; index++) {
    assert.ok(await reconcileEffect(db, decision(leadId, 'crm', index * 3)));
    const target = { websiteLeadId: leadId, effect: 'crm', expectedVersion: index * 3 + 1 };
    await retryEffect(db, target, async () => { sends++; return false; });
  }
  assert.equal(sends, 3);
  assert.equal(db.sql.prepare("SELECT state FROM website_intake_effects WHERE effect='crm'").get().state, 'failed');
});
