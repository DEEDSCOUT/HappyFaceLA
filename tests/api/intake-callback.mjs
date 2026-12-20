import { turnstileFixture } from './turnstile-fixture.mjs';
const verification = turnstileFixture('fixture.invalid');
// Synthetic receipts only. Mock delivery before a handler can dispatch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as confirm } from '../../functions/api/intake/confirm-effect.ts';
import { reconcileEffect } from '../../src/lib/quote-request/intake.ts';

const endpoint = 'https://happyfacesla.com/api/intake/confirm-effect';
const random = () => crypto.randomUUID();
const evidence = () => createHash('sha256').update(random()).digest('hex');
const config = () => ({
  PHASE2A_DISPATCH_ENABLED: 'native', MAKE_CALLBACK_API_KEY: random(), MAKE_CALLBACK_PROOF_KEY: random(), MAKE_WEBHOOK_API_KEY: random(),
  QUOTE_REQUEST_MAKE_WEBHOOK_URL: new URL('/' + random(), 'https://' + ['hook','us1','make','com'].join('.')).href,
});

function callback(candidate, sheet = false) {
  return {
    website_lead_id: candidate.website_lead_id,
    effect: sheet ? 'sheetWritten' : 'ownerNotificationSent',
    provider: sheet ? 'sheets' : 'gmail',
    proof: sheet ? candidate.sheet_callback_proof : candidate.owner_callback_proof,
    evidence_sha256: evidence(),
  };
}

async function post(env, body, overrides = {}) {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
  if (env.MAKE_CALLBACK_API_KEY) headers.set('X-HFLA-Callback-Key', env.MAKE_CALLBACK_API_KEY);
  const request = new Request(endpoint, {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body), ...overrides,
  });
  const response = await confirm({ request, env });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), '');
  return response.status;
}

function setup(t) {
  const db = createDb();
  t.after(() => db.sql.close());
  const env = { ...verification.bindings, ...config(), QUOTE_REQUESTS_D1: db };
  const deliveries = [];
  t.mock.method(globalThis, 'fetch', verification.provider(async (_, init) => {
    deliveries.push({ body: JSON.parse(init.body), headers: init.headers });
    return new Response(null, { status: 200 });
  }));
  const submit = async (key = random()) => {
    const request = new Request('https://fixture.invalid/api/lead', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': random() },
      body: JSON.stringify({ ...verification.proof('/api/lead'), first_name: 'Synthetic', consent_to_contact: true, source_page: '/contact/',
        email: ['fixture','example.invalid'].join('@'), quoteRequestIdempotencyKey: key }),
    });
    const response = await lead({ request, env });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { db, env, submit, deliveries };
}

test('only the configured callback header on the apex POST can reach storage', async () => {
  let reads = 0;
  const env = { ...config(), AVAILABILITY_D1: { prepare() { reads++; throw Error('unexpected read'); } } };
  for (const url of [endpoint + '?x=1', endpoint + '/', endpoint.replace('happyfacesla.com','alias.invalid')]) {
    assert.equal((await confirm({ env, request: new Request(url, { method: 'POST' }) })).status, 404);
  }
  assert.equal((await confirm({ env, request: new Request(endpoint) })).status, 405);
  for (const bad of [undefined, '', 'short', env.MAKE_WEBHOOK_API_KEY, env.MAKE_CALLBACK_PROOF_KEY]) {
    assert.equal(await post({ ...env, MAKE_CALLBACK_API_KEY: bad }, {}), 503);
  }
  assert.equal(await post({ ...env, HFLA_INTAKE_MAINTENANCE: 'closed' }, {}), 503);
  assert.equal(await post({ ...env, PHASE2A_DISPATCH_ENABLED: 'true' }, {}), 503);
  for (const key of ['', random(), env.MAKE_WEBHOOK_API_KEY, env.MAKE_CALLBACK_API_KEY + 'A']) {
    assert.equal(await post(env, 'invalid', { headers: key ? { 'X-HFLA-Callback-Key': key } : {} }), 401);
  }
  assert.equal(await post(env, {}, { headers: { 'X-HFLA-Callback-Key': env.MAKE_CALLBACK_API_KEY } }), 415);
  assert.equal(reads, 0);
});

test('bounded exact callback schema rejects ambiguous, malformed and untrusted evidence', async t => {
  const { db, env, submit, deliveries } = setup(t);
  await submit();
  const body = callback(deliveries[0].body);
  const duplicate = JSON.stringify(body).replace('{', '{"effect":"sheetWritten",');
  for (const invalid of ['malformed', duplicate, JSON.stringify(body) + ' '.repeat(1024), null, [body],
    { ...body, timestamp: Date.now() }, { ...body, effect: 'crmPosted' }, { ...body, effect: 'sheetWritten' },
    { ...body, website_lead_id: [] }, { ...body, provider: 'sheets' }, { ...body, proof: 'invalid' },
    { ...body, evidence_sha256: random() }, { ...body, proof: undefined }]) {
    assert.equal(await post(env, invalid), 400);
  }
  const headers = { 'content-type': 'application/json', 'X-HFLA-Callback-Key': env.MAKE_CALLBACK_API_KEY };
  assert.equal(await post(env, body, { headers: { ...headers, 'content-length': '1' } }), 400);
  assert.equal(await post(env, body, { headers: { ...headers, 'content-length': '1025' } }), 400);
  assert.equal(await post(env, body, { headers: { ...headers, 'content-encoding': 'gzip' } }), 415);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM website_intake_effects WHERE state='pending'").get().n, 3);
});

test('proof and evidence are single-receipt, single-effect and replay safe under concurrency', async t => {
  const { db, env, submit, deliveries } = setup(t);
  const key = random();
  const initial = await submit(key);
  await submit();
  const [first, second] = deliveries.map(item => item.body);
  const owner = callback(first);
  const sheet = callback(first, true);
  const other = callback(second);
  const stored = JSON.stringify(db.sql.prepare('SELECT * FROM website_intake').all());
  for (const token of [owner.proof, sheet.proof, env.MAKE_CALLBACK_API_KEY, env.MAKE_CALLBACK_PROOF_KEY]) {
    assert.ok(token && !stored.includes(token) && !JSON.stringify(initial).includes(token));
  }
  assert.ok(!JSON.stringify(deliveries).includes(env.MAKE_CALLBACK_API_KEY));
  assert.ok(!JSON.stringify(deliveries).includes(env.MAKE_CALLBACK_PROOF_KEY));
  assert.equal(await post({ ...env, MAKE_CALLBACK_PROOF_KEY: random() }, owner), 409);
  assert.equal(await post(env, { ...owner, website_lead_id: other.website_lead_id }), 409);
  assert.equal(await post(env, { ...owner, website_lead_id: random() }), 409);
  assert.equal(await post(env, { ...sheet, proof: owner.proof }), 409);
  assert.equal(await post(env, { ...owner, proof: evidence() }), 409);
  assert.deepEqual(await Promise.all([post(env, owner), post(env, owner)]), [204,204]);
  const snapshot = () => db.sql.prepare('SELECT * FROM website_intake_evidence ORDER BY evidence_ref').all();
  const saved = snapshot();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].effect, 'owner');
  assert.equal(saved[0].version, 1);
  assert.equal(new Date(saved[0].recorded_at).toISOString(), saved[0].recorded_at);
  assert.equal(await post(env, owner), 204);
  assert.equal(await post(env, { ...owner, evidence_sha256: evidence() }), 409);
  assert.equal(await post(env, { ...other, evidence_sha256: owner.evidence_sha256 }), 409);
  assert.equal(await post(env, { ...sheet, evidence_sha256: owner.evidence_sha256 }), 409);
  assert.deepEqual(snapshot(), saved);
  const duplicate = await submit(key);
  assert.ok(duplicate.duplicate && duplicate.ownerNotificationSent && !duplicate.sheetWritten && !duplicate.crmPosted);
  const races = await Promise.all([post(env, sheet), post(env, { ...sheet, evidence_sha256: evidence() })]);
  assert.deepEqual(races.sort(), [204,409]);
  assert.equal(snapshot().length, 2);
  assert.equal(deliveries.length, 2);
});

test('lost response, database errors, expired proofs and manual repairs never authorize an overwrite', async t => {
  const { db, env, submit, deliveries } = setup(t);
  await submit();
  const sheet = callback(deliveries[0].body, true);
  const owner = callback(deliveries[0].body);
  assert.equal(await post({ ...env, QUOTE_REQUESTS_D1: undefined }, sheet), 503);
  db.sql.exec("CREATE TRIGGER abort_evidence BEFORE INSERT ON website_intake_evidence BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.equal(await post(env, sheet), 503);
  db.sql.exec('DROP TRIGGER abort_evidence');
  assert.equal(db.sql.prepare("SELECT count(*) n FROM website_intake_effects WHERE state='pending'").get().n, 3);
  const id = owner.website_lead_id;
  assert.ok(await reconcileEffect(db, { websiteLeadId: id, effect: 'owner', expectedVersion: 0, outcome: 'failed',
    evidence: { websiteLeadId: id, kind: 'gmail', observed: 'absent', reference: random(), observedAt: new Date().toISOString() } }));
  assert.equal(await post(env, owner), 409);
  const future = Date.now() + 86400000;
  t.mock.method(Date, 'now', () => future);
  assert.equal(await post(env, sheet), 409);
  assert.equal(db.sql.prepare('SELECT count(*) n FROM website_intake_evidence').get().n, 1);
});

test('no bindings preserves native delivery, partial or reused credentials never send or mark a receipt', async t => {
  const { db, env, submit, deliveries } = setup(t);
  const saved = env.MAKE_CALLBACK_API_KEY;
  delete env.MAKE_CALLBACK_API_KEY;
  await submit();
  env.MAKE_CALLBACK_API_KEY = saved;
  env.MAKE_CALLBACK_PROOF_KEY = saved;
  await submit();
  delete env.MAKE_CALLBACK_PROOF_KEY;
  await submit();
  delete env.MAKE_CALLBACK_API_KEY;
  await submit();
  env.PHASE2A_DISPATCH_ENABLED = 'true';
  await submit();
  assert.equal(deliveries.length, 2);
  for (const {body} of deliveries) assert.doesNotMatch(JSON.stringify(body), /callback_proof/);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM website_intake WHERE dispatch_failure_code='configuration'").get().n, 3);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM website_intake WHERE json_extract(canonical_payload_json,'$.callbackVersion')=1").get().n, 0);
});

test('a short negative clock skew is tolerated, larger skew is rejected', async t => {
  const {env, submit, deliveries} = setup(t);
  await submit();
  const now = Date.now();
  const skew = t.mock.method(Date, 'now', () => now - 120000);
  const owner = callback(deliveries[0].body);
  assert.equal(await post(env, owner), 409);
  skew.mock.mockImplementation(() => now - 10000);
  assert.equal(await post(env, owner), 204);
});
