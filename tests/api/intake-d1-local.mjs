// Node 25: node --test tests/api/intake-d1-local.mjs
// Direct Pages handlers in Node, backed by Miniflare's disposable local D1 engine.
import { turnstileFixture } from './turnstile-fixture.mjs';
const verification = turnstileFixture('fixture.invalid');
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as confirm } from '../../functions/api/intake/confirm-effect.ts';
import { reconcileEffect, retryEffect } from '../../src/lib/quote-request/intake.ts';

const migration = readFileSync(new URL('../../migrations/d1/0007_phase2a_intake.sql', import.meta.url), 'utf8');
const email = ['synthetic', 'example.test'].join('@');
const direct = { first_name: 'Synthetic', email, source_page: '/contact/', consent_to_contact: true };
const planner = { firstName: 'Synthetic', email, sourcePage: '/plan-my-party/', eventCity: 'Fixture',
  consentAcknowledgement: true };
const keyed = body => ({ ...body, quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() });

// This migration uses line comments, one statement per block, and standalone
// END; lines. D1 exec() splits lines and would cut the trigger bodies apart.
function statements(sql) {
  const result = [];
  let statement = '';
  for (const line of sql.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('--')) continue;
    statement += line + '\n';
    const trigger = /^CREATE TRIGGER\b/i.test(statement.trimStart());
    if (trigger ? /^\s*END;\s*$/i.test(line) : /;\s*$/.test(line)) {
      result.push(statement.trim());
      statement = '';
    }
  }
  assert.equal(statement, '', 'Incomplete migration statement');
  return result;
}

async function migrate(db) {
  for (const sql of statements(migration)) {
    const result = await db.prepare(sql).run();
    assert.equal(result.success, true);
  }
}

async function post(handler, db, payload, dispatch = {}) {
  const path = handler === lead ? '/api/lead' : '/api/quote-request';
  const request = new Request('https://fixture.invalid' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID() },
    body: JSON.stringify({ ...payload, ...verification.proof(path) }),
  });
  const env = { ...verification.bindings, AVAILABILITY_D1: db, PHASE2A_DISPATCH_ENABLED: 'false', ...dispatch };
  const response = await handler({ request, env });
  return { status: response.status, body: await response.json() };
}

async function totals(db) {
  const row = await db.prepare(
    'SELECT (SELECT count(*) FROM website_intake) AS receipts, ' +
    '(SELECT count(*) FROM website_intake_effects) AS effects, ' +
    '(SELECT count(*) FROM quote_requests) AS quotes, ' +
    '(SELECT count(*) FROM website_intake_evidence) AS evidence',
  ).first();
  return [row.receipts, row.effects, row.quotes, row.evidence];
}

test('local D1 intake migration and Pages handlers', async t => {
  const mf = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, d1Persist: 'memory:',
    d1Databases: ['LOCAL_LEAD', 'LOCAL_QUOTE', 'LOCAL_LEGACY', 'LOCAL_ABORT', 'LOCAL_CONTENT', 'LOCAL_NATIVE', 'LOCAL_CALLBACK', 'LOCAL_PROJECTION'],
    modules: true, script: 'export default { fetch() { return new Response(null, {status: 403}); } };',
    outboundService: () => { throw new Error('Worker network disabled'); },
  });
  t.after(() => mf.dispose());
  const blocked = t.mock.fn(async () => { throw new Error('Network disabled'); });
  t.mock.method(globalThis, 'fetch', verification.provider(blocked));

  for (const [name, handler, input] of [['LEAD', lead, direct], ['QUOTE', quote, planner]]) {
    await t.test(name + ' commits once under concurrency, detects conflicts and survives reapplication', async () => {
      const db = await mf.getD1Database('LOCAL_' + name);
      await migrate(db);
      const body = keyed(input);
      const results = await Promise.all(Array.from({ length: 4 }, () => post(handler, db, body)));
      assert.deepEqual(results.map(r => r.status), [200, 200, 200, 200]);
      const id = results[0].body.leadId;
      assert.ok(id && results.every(({ body: r }) => r.ok && r.received && r.persisted &&
        r.leadId === id && r.website_lead_id === id && !r.ownerNotificationSent && !r.sheetWritten && !r.crmPosted));
      assert.equal(results.filter(r => r.body.duplicate === false).length, 1);
      assert.equal(results.filter(r => r.body.duplicate === true).length, 3);
      const projected = handler === quote ? 1 : 0;
      assert.deepEqual(await totals(db), [1, 3, projected, 0]);
      const entry = await db.prepare('SELECT dispatch_state, key_kind FROM website_intake WHERE website_lead_id=?')
        .bind(id).first();
      assert.equal(entry.dispatch_state, 'disabled');
      assert.equal(entry.key_kind, 'client');
      const changed = handler === lead ? { message: 'revised' } : { specialRequests: 'revised' };
      const mismatch = await post(handler, db, { ...body, ...changed });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.body.persisted, false);

      const proof = { websiteLeadId: id, effect: 'owner', expectedVersion: 0, outcome: 'confirmed',
        evidence: { websiteLeadId: id, kind: 'gmail', observed: 'present',
          observedAt: new Date().toISOString(), reference: crypto.randomUUID() } };
      assert.equal(await reconcileEffect(db, proof), true);
      assert.equal(await reconcileEffect(db, proof), false);
      await migrate(db);
      const repeat = await post(handler, db, body);
      assert.equal(repeat.body.leadId, id);
      assert.ok(repeat.body.duplicate && repeat.body.ownerNotificationSent &&
        !repeat.body.sheetWritten && !repeat.body.crmPosted);
      assert.deepEqual(await totals(db), [1, 3, projected, 1]);
      if (projected) {
        const row = await db.prepare(
          'SELECT source_page, owner_notification_sent, sheet_written, crm_posted FROM quote_requests WHERE lead_id=?',
        ).bind(id).first();
        assert.equal(row.source_page, planner.sourcePage);
        assert.deepEqual([row.owner_notification_sent, row.sheet_written, row.crm_posted], [1, 0, 0]);
      }
    });
  }

  await t.test('0008 repairs only the quote projection and survives atomic rollback and retry', async () => {
    const db = await mf.getD1Database('LOCAL_PROJECTION');
    const [legacy] = statements(migration);
    await db.prepare(legacy.replace('idempotency_key TEXT NOT NULL UNIQUE',
      "$& CHECK (idempotency_key GLOB 'qrq_*')")).run();
    await migrate(db);
    const getTrigger = () => db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='website_intake_project_quote'",
    ).first('sql');
    const prior = await getTrigger();
    const fix = readFileSync(new URL('../../migrations/d1/0008_quote_projection_key.sql', import.meta.url), 'utf8');
    const [drop, create] = statements(fix);
    assert.equal(statements(fix).length, 2);
    assert.equal(create, prior.replace('NEW.idempotency_key,', "'qrq_' || NEW.idempotency_key,") + ';');
    const emailOnly = { ...planner, preferredContactMethod: 'email', phone: null };
    const withKey = keyed(emailOnly);
    for (const input of [withKey, emailOnly]) assert.equal((await post(quote, db, input)).status, 503);
    assert.deepEqual(await totals(db), [0, 0, 0, 0]);
    assert.equal((await post(lead, db, direct)).status, 200);
    const replace = sql => db.batch([db.prepare(drop), db.prepare(sql)]);
    await assert.rejects(replace('SELECT * FROM missing_fixture_table'));
    assert.equal(await getTrigger(), prior);
    await replace(create);
    for (const input of [withKey, emailOnly]) {
      const pair = await Promise.all([post(quote, db, input), post(quote, db, input)]);
      assert.deepEqual(pair.map(r => r.status), [200, 200]);
      assert.equal(pair[0].body.leadId, pair[1].body.leadId);
      assert.equal(pair.filter(r => r.body.duplicate).length, 1);
    }
    assert.equal((await post(lead, db, { ...direct,
      quoteRequestIdempotencyKey: withKey.quoteRequestIdempotencyKey })).status, 409);
    assert.deepEqual(await totals(db), [3, 9, 2, 0]);
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length, 0);
    await replace(prior);
    assert.equal(await getTrigger(), prior);
    await replace(create);
    assert.equal((await post(quote, db, withKey)).body.duplicate, true);
    assert.deepEqual(await totals(db), [3, 9, 2, 0]);
  });

  await t.test('an existing compatible quote survives migration and its legacy key cannot be reused', async () => {
    const db = await mf.getD1Database('LOCAL_LEGACY');
    // Only the compatibility table exists at first, without any intake tables or triggers.
    const [legacyTable] = statements(migration);
    assert.match(legacyTable, /^CREATE TABLE IF NOT EXISTS quote_requests\b/);
    await db.prepare(legacyTable).run();
    const request = keyed(planner);
    const created = new Date(0).toISOString();
    await db.prepare(`INSERT INTO quote_requests (
      lead_id, idempotency_key, source, received_at, updated_at, event_type, event_city, travel_band,
      services_json, kids_count_bucket, design_style, quote_outcome, customer_first_name, customer_last_name,
      customer_email, consent_acknowledgement, lookbook_inspirations_json, wizard_version, delivery_status,
      source_confidence, qualified_status, quote_sent_status, booked_status, booked_revenue_currency
    ) VALUES (
      'legacy_fixture', ?, 'plan-my-party', ?, ?, 'fixture', 'Fixture', 'local',
      '[]', '1-10', 'fixture', 'manual', 'Synthetic', 'Fixture',
      ?, 'contact-about-request', '[]', 'fixture', 'legacy',
      'fixture', 'unknown', 'unknown', 'unknown', 'USD'
    )`).bind(request.quoteRequestIdempotencyKey, created, created, email).run();
    const saved = () => db.prepare("SELECT * FROM quote_requests WHERE lead_id='legacy_fixture'").first();
    const before = await saved();
    assert.equal(before.idempotency_key, request.quoteRequestIdempotencyKey);
    await migrate(db);
    const retry = await post(quote, db, request);
    assert.equal(retry.status, 409);
    assert.ok(!retry.body.persisted && !retry.body.received && !retry.body.leadId);
    assert.deepEqual(await totals(db), [0, 0, 1, 0]);
    const fresh = await post(quote, db, keyed(planner));
    assert.ok(fresh.body.persisted && !fresh.body.duplicate);
    assert.deepEqual(await totals(db), [1, 3, 2, 0]);
    assert.ok(JSON.stringify(await saved()) === JSON.stringify(before), 'Legacy row was modified');
  });

  await t.test('D1 trigger failure rolls back receipt and effects, allowing one safe retry', async () => {
    const db = await mf.getD1Database('LOCAL_ABORT');
    await migrate(db);
    await db.prepare("CREATE TRIGGER reject_fixture BEFORE INSERT ON quote_requests BEGIN SELECT RAISE(ABORT,'synthetic'); END;").run();
    const request = keyed(planner);
    const failed = await post(quote, db, request);
    assert.equal(failed.status, 503);
    assert.ok(!failed.body.persisted && !failed.body.received && !failed.body.leadId);
    assert.deepEqual(await totals(db), [0, 0, 0, 0]);
    await db.prepare('DROP TRIGGER reject_fixture').run();
    const retry = await post(quote, db, request);
    assert.ok(retry.body.persisted && !retry.body.duplicate);
    assert.deepEqual(await totals(db), [1, 3, 1, 0]);
  });

  await t.test('keyless retries coalesce and a failed effect can only be claimed once', async () => {
    const db = await mf.getD1Database('LOCAL_CONTENT');
    await migrate(db);
    const results = await Promise.all([1, 2, 3].map(i => post(lead, db, { ...direct, submittedAt: String(i) })));
    assert.equal(results.filter(r => r.body.duplicate).length, 2);
    const id = results[0].body.leadId;
    assert.ok(id && results.every(r => r.status === 200 && r.body.leadId === id));
    const failed = { websiteLeadId: id, effect: 'sheet', expectedVersion: 0, outcome: 'failed',
      evidence: { websiteLeadId: id, kind: 'sheet', observed: 'absent',
        observedAt: new Date().toISOString(), reference: crypto.randomUUID() } };
    assert.equal(await reconcileEffect(db, failed), true);
    const target = { websiteLeadId: id, effect: 'sheet', expectedVersion: 1 };
    const calls = [];
    const stub = async item => { calls.push(item.effect); return true; };
    const claims = await Promise.all([retryEffect(db, target, stub), retryEffect(db, target, stub)]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.deepEqual(calls, ['sheet']);
    const row = await db.prepare("SELECT state, attempt_count FROM website_intake_effects WHERE effect='sheet'").first();
    assert.equal(row.state, 'pending');
    assert.equal(row.attempt_count, 1);
    assert.deepEqual(await totals(db), [1, 3, 0, 1]);
  });

  await t.test('native Contact and Hire accept same-origin retries without echoing inputs', async () => {
    const db = await mf.getD1Database('LOCAL_NATIVE');
    await migrate(db);
    const origin = 'https://fixture.invalid';
    const phone = ['202', '555', '01', '08'].join('');
    const date = (new Date().getUTCFullYear() + 1) + '-05-01';
    const cases = [
      [lead, '/api/lead', { ...direct, last_name: 'Fixture', event_date: date, event_city: 'Fixture',
        event_start_time: '09:00', event_type: 'birthday', estimated_guest_count: '10' }],
      [quote, '/api/quote-request', { source_page: '/hire-face-painter-los-angeles/', name: 'Synthetic',
        eventDate: date, eventCity: 'Fixture', estimatedKids: '12', consentAcknowledgement: 'true' }],
    ];
    for (const [handler, path, fields] of cases) {
      for (const sender of ['https://unrelated.invalid', origin, origin]) {
        const request = new Request(origin + path, {
          method: 'POST', headers: { origin: sender }, body: new URLSearchParams({ ...fields, ...verification.proof(path), email, phone }),
        });
        const response = await handler({ request, env: { ...verification.bindings, AVAILABILITY_D1: db } });
        assert.equal(response.status, sender === origin ? 200 : 403);
        assert.match(response.headers.get('content-type'), /^text\/html/);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const page = await response.text();
        assert.ok(!page.includes(email) && !page.includes(phone));
      }
    }
    assert.deepEqual(await totals(db), [2, 6, 1, 0]);
  });
  assert.equal(blocked.mock.callCount(), 0);

  await t.test('inline Sheets before transport ACK, then Gmail and identical replays commit one proof each', async () => {
    const db = await mf.getD1Database('LOCAL_CALLBACK');
    await migrate(db);
    const env = { AVAILABILITY_D1: db, PHASE2A_DISPATCH_ENABLED: 'native',
      MAKE_CALLBACK_API_KEY: crypto.randomUUID(), MAKE_CALLBACK_PROOF_KEY: crypto.randomUUID(), MAKE_WEBHOOK_API_KEY: crypto.randomUUID(),
      QUOTE_REQUEST_MAKE_WEBHOOK_URL: new URL('/' + crypto.randomUUID(),
        'https://' + ['hook','us1','make','com'].join('.')).href };
    const flags = () => db.prepare(
      'SELECT owner_notification_sent, sheet_written, crm_posted FROM quote_requests',
    ).first();
    const send = async body => {
      const request = new Request('https://happyfacesla.com/api/intake/confirm-effect', {
        method: 'POST', headers: { 'content-type': 'application/json', 'X-HFLA-Callback-Key': env.MAKE_CALLBACK_API_KEY },
        body: JSON.stringify(body),
      });
      return (await confirm({ request, env })).status;
    };
    let owner;
    let sheet;
    let beforeAck;
    blocked.mock.mockImplementation(async (_, options) => {
      const item = JSON.parse(options.body);
      const id = item.website_lead_id;
      owner = { website_lead_id: id, effect: 'ownerNotificationSent', provider: 'gmail',
        proof: item.owner_callback_proof, evidence_sha256: 'a'.repeat(64) };
      sheet = { website_lead_id: id, effect: 'sheetWritten', provider: 'sheets',
        proof: item.sheet_callback_proof, evidence_sha256: 'b'.repeat(64) };
      beforeAck = [await send(sheet), (await db.prepare('SELECT dispatch_state FROM website_intake').first()).dispatch_state,
        Object.values(await flags())];
      return new Response(null, { status: 200 });
    });
    const fixture = keyed(planner);
    const receipt = await post(quote, db, fixture, env);
    assert.equal(receipt.status, 200);
    assert.deepEqual(beforeAck, [204, 'dispatching', [0,1,0]]);
    assert.equal((await db.prepare('SELECT dispatch_state FROM website_intake').first()).dispatch_state, 'accepted');
    const partial = await post(quote, db, fixture, env);
    assert.ok(partial.body.duplicate && partial.body.sheetWritten && !partial.body.ownerNotificationSent);
    assert.deepEqual(await Promise.all([send(owner), send(owner), send(sheet)]), [204,204,204]);
    assert.equal(await send({ ...owner, evidence_sha256: 'c'.repeat(64) }), 409);
    assert.deepEqual(Object.values(await flags()), [1,1,0]);
    assert.deepEqual(await totals(db), [1,3,1,2]);
    const complete = await post(quote, db, fixture, env);
    assert.ok(complete.body.duplicate && complete.body.ownerNotificationSent && complete.body.sheetWritten && !complete.body.crmPosted);
    assert.equal(blocked.mock.callCount(), 1);
  });
});
