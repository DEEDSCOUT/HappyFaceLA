// Private, synthetic replay only. The existing receiver fixture closes all three
// SQLite stores on restart. The independent destination reopens on every read.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { fixture, key } from './continuity-fixture.mjs';
import { replica, effects } from './cutover-effect-sink.mjs';
import { makeCandidate } from '../../src/lib/quote-request/intake-effects.ts';
import * as operator from '../../src/lib/quote-request/intake-recovery.ts';

// RED exercises the actual existing operator, which skips every disabled receipt.
const recover = operator.recoverResumedEffect ?? ((db, env, target, adapter, grant) =>
  operator.recoverEffect(db, target, adapter, grant?.action === 'repair' ? 'repair' : 'observe'));
const hour = 3_600_000;

async function setup(t, kind, { fault = 'receiver', enabled = 'true', keyed = true } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t, kind);
  const db = createDb();
  const sink = await replica(t, { db });
  db.sql.close();
  const request = keyed ? key() : undefined;
  if (fault) f.stores[fault].fault = 'before';
  const reply = await f.send(request, {}, { grant: true, env: { PHASE2A_DISPATCH_ENABLED: enabled } });
  assert.equal(reply.status, fault ? 503 : 200);
  f.restart();
  if (fault) f.count(0);
  const id = fault ? f.retained()[0].ticket : f.receipts()[0].website_lead_id;
  if (fault) assert.equal(await f.resume(id), 'stored');
  f.restart();
  f.count(1, 0);
  const [receipt] = f.receipts();
  assert.equal(receipt.website_lead_id, id);
  assert.equal(receipt.dispatch_state, 'disabled');
  assert.equal(f.retained().length, 0);
  assert.equal(sink.deliveries().length, 0);
  const payload = makeCandidate(JSON.parse(receipt.canonical_payload_json));
  const env = () => ({
    INTAKE_CONTINUITY_D1: f.stores.first, INTAKE_RESCUE_D1: f.stores.rescue, PHASE2A_DISPATCH_ENABLED: 'true',
  });
  const state = effect => f.rows('receiver', 'website_intake_effects').find(row => row.effect === effect);
  const target = effect => ({ websiteLeadId: id, effect, expectedVersion: state(effect).version });
  const identifier = effect => id + '/' + effect;
  const grant = effect => ({
    action: 'repair', ...target(effect), address: sink.adapter(effect).address,
    reference: sink.read(identifier(effect), state(effect).attempt_count).reference,
  });
  const run = (effect, decision, adapter = sink.adapter(effect), overrides = {}) =>
    recover(f.stores.receiver, { ...env(), ...overrides }, target(effect), adapter, decision);

  async function replay(confirmed) {
    f.restart();
    assert.equal(await f.resume(id), 'settled');
    const { status, data } = await f.send(request, {}, { oldMedia: true, grant: true });
    assert.equal(status, 200);
    assert.equal(data.lead_id, id);
    assert(data.duplicate && !data.conversion_eligible && !data.conversion_permit);
    assert.equal(data.delivery_verified, confirmed.length === 3);
    for (const [effect, flag, field] of [['owner', 'notification_ack', 'owner_notification_sent'],
      ['sheet', 'sheet_ack', 'sheet_written'], ['crm', 'crm_ack', 'crm_posted']]) {
      const done = confirmed.includes(effect);
      assert.equal(data[flag], done);
      assert.equal(state(effect).state === 'confirmed', done);
      if (kind === 'quote') assert.equal(f.rows('receiver', 'quote_requests')[0][field], Number(done));
    }
    f.count(1, 0);
    assert.deepEqual(f.receipts(), [receipt]);
    assert.equal(f.rows('receiver', 'web_conversion_handoffs_v1').length, 0);
  }
  return { f, id, sink, payload, target, identifier, run, grant, state, replay, tick: ms => t.mock.timers.tick(ms) };
}

for (const kind of ['lead', 'quote']) {
  test(kind + ' resumed ticket, independent deferred effects and one authorized repair per destination', async t => {
    const s = await setup(t, kind);
    await s.replay([]);
    const confirmed = [];
    for (const effect of effects) {
      const key = s.identifier(effect);
      assert.equal(s.sink.closeAttempt(key, 0), 1);
      if (!confirmed.length) {
        s.tick(hour - 1);
        assert.equal(await s.run(effect), 'uncertain');
        s.tick(1);
      }
      assert.equal(await s.run(effect), 'verified_absent');
      s.f.restart();
      const authorization = s.grant(effect);
      assert.equal(s.sink.calls.length, confirmed.length);
      const results = await Promise.all([s.run(effect, authorization), s.run(effect, authorization)]);
      assert.deepEqual(results.sort(), ['pending', 'uncertain']);
      assert.equal(s.state(effect).state, 'pending');
      assert.equal(s.sink.write(key, 0, s.payload), 0);
      assert.equal(s.sink.write(key, 1, s.payload), 0);
      assert.equal(await s.run(effect, authorization), 'uncertain');
      await s.replay(confirmed);
      assert.equal(await s.run(effect), 'confirmed');
      confirmed.push(effect);
      await s.replay(confirmed);
      assert.equal(s.sink.calls.length, confirmed.length);
      assert.equal(s.sink.deliveries().length, confirmed.length);
      assert.equal(await s.run(effect), 'uncertain');
    }
    assert.deepEqual(s.sink.calls, effects.map(effect => ({ idempotencyKey: s.identifier(effect), attempt: 1 })));
    const records = Object.fromEntries(s.sink.deliveries().map(row => [row.key, row.record]));
    assert.equal(records[s.identifier('owner')].replyTo, s.f.email);
    assert.equal(records[s.identifier('sheet')].values[0][5], s.f.email);
    assert.equal(records[s.identifier('crm')].email, s.f.email);
    assert.doesNotMatch(JSON.stringify(records), /SyntheticTagOnly|cf-turnstile|conversion_permit|callback_proof/);
    assert.equal(s.f.rows('receiver', 'website_intake_evidence').length, 6);
  });

  test(kind + ' rescued keyless ticket needs an exact independent copy, never a silent or stale search', async t => {
    const s = await setup(t, kind, { fault: 'first', keyed: false });
    const adapter = s.sink.adapter('owner'), key = s.identifier('owner');
    s.tick(72 * hour);
    assert.equal(await s.run('owner'), 'uncertain');
    assert.equal(await s.run('owner', { action: 'repair' }), 'uncertain');
    assert.equal(s.state('owner').version, 0);
    assert.equal(s.sink.write(key, 0, s.payload), 1);
    const old = s.sink.read(key, 0);
    s.tick(1);
    for (const change of [old, { record: { ...old.record, replyTo: 'wrong@example.test' } },
      { address: 'elsewhere' }, { attempt: 1 }, { key: s.identifier('sheet') }]) {
      const bad = { ...adapter, read: async () => ({ ...s.sink.read(key, 0), ...change }) };
      assert.equal(await s.run('owner', undefined, bad), 'uncertain');
      assert.equal(s.state('owner').version, 0);
    }
    s.f.restart();
    assert.equal(await s.run('owner'), 'confirmed');
    assert.equal(s.state('sheet').state, 'pending');
    assert.equal(s.state('crm').state, 'pending');
    assert.equal(s.sink.calls.length, 0);
    s.f.count(1, 0);
  });

  test(kind + ' scoped approval must match ticket, effect, version, address and rejection', async t => {
    const s = await setup(t, kind);
    s.tick(hour);
    assert.equal(s.sink.closeAttempt(s.identifier('sheet'), 0), 1);
    assert.equal(await s.run('sheet'), 'verified_absent');
    const approve = s.grant('sheet'), adapter = s.sink.adapter('sheet');
    for (const bad of [undefined, 'repair', {}, { ...approve, action: 'observe' }, { ...approve, effect: 'crm' },
      { ...approve, websiteLeadId: 'another-ticket' }, { ...approve, address: 'other' },
      { ...approve, expectedVersion: 0 }, { ...approve, reference: 'other-proof' }]) {
      assert.equal(await s.run('sheet', bad), 'uncertain');
    }
    assert.equal(await s.run('sheet', approve, { ...adapter, sendIdempotent: undefined }), 'uncertain');
    assert.equal(await s.run('sheet', approve, { ...adapter, read: async () => ({ status: 'unknown' }) }), 'uncertain');
    assert.equal(s.state('sheet').version, 1);
    assert.equal(s.sink.calls.length, 0);
    const lostReply = { ...adapter, async sendIdempotent(input) {
      await adapter.sendIdempotent(input);
      throw Error('Synthetic lost receipt');
    } };
    assert.equal(await s.run('sheet', approve, lostReply), 'uncertain');
    s.f.restart();
    assert.equal(s.state('sheet').failure_code, 'ack_unknown');
    assert.equal(await s.run('sheet', approve), 'uncertain');
    assert.equal(await s.run('sheet'), 'confirmed');
    await s.replay(['sheet']);
    assert.equal(s.sink.calls.length, 1);
  });

  for (const fault of [null, 'receiver']) {
    test(kind + ' originally disabled intake stays isolated after ' + (fault ?? 'direct') + ' admission', async t => {
      const s = await setup(t, kind, { fault, enabled: 'false' });
      const adapter = s.sink.adapter('owner');
      let reads = 0;
      assert.equal(await s.run('owner', undefined, { ...adapter, read: async () => {
        reads++;
        return { status: 'unknown' };
      } }), 'uncertain');
      assert.equal(reads, 0);
      assert.equal(s.state('owner').version, 0);
      assert.equal(s.sink.calls.length, 0);
    });
  }

  test(kind + ' incomplete authority, conflicting stores and receipt drift prevent even a destination read', async t => {
    const s = await setup(t, kind);
    const { receiver, rescue, first } = s.f.stores;
    const key = s.identifier('crm');
    assert.equal(s.sink.write(key, 0, s.payload), 1);
    let reads = 0;
    const adapter = { ...s.sink.adapter('crm'), read: async () => { reads++; return s.sink.read(key, 0); } };
    assert.equal(await operator.recoverEffect(receiver, s.target('crm'), adapter), 'uncertain');
    for (const override of [{ PHASE2A_DISPATCH_ENABLED: 'false' }, { PHASE2A_DISPATCH_ENABLED: undefined },
      { INTAKE_CONTINUITY_D1: undefined }, { INTAKE_RESCUE_D1: undefined }, { INTAKE_RESCUE_D1: first },
      { INTAKE_RESCUE_D1: receiver }, { INTAKE_CONTINUITY_D1: rescue, INTAKE_RESCUE_D1: first }]) {
      assert.equal(await s.run('crm', undefined, adapter, override), 'uncertain');
    }
    for (const [store, mutations] of [
      [first, ["UPDATE intake_continuity_v1 SET payload_hash='changed'",
        "UPDATE intake_continuity_v1 SET status='pending',payload='{}'",
        'DELETE FROM intake_continuity_v1']],
      [receiver, ["UPDATE website_intake SET idempotency_key='canary_synthetic'",
        "UPDATE website_intake SET request_fingerprint='changed'", "UPDATE website_intake SET source_page='/other/'",
        "UPDATE website_intake SET dispatch_failure_code='configuration'",
        "UPDATE website_intake SET canonical_payload_json=json_set(canonical_payload_json,'$.email','wrong@example.test')"]],
    ]) {
      for (const sql of mutations) {
        store.sql.exec('SAVEPOINT drift');
        store.sql.exec(sql);
        assert.equal(await s.run('crm', undefined, adapter), 'uncertain');
        store.sql.exec('ROLLBACK TO drift; RELEASE drift');
      }
    }
    assert.equal(reads, 0);
    assert.equal(s.state('crm').version, 0);
    assert.equal(await s.run('crm', undefined, adapter), 'confirmed');
    assert.equal(reads, 1);
  });

  test(kind + ' evidence cannot outlive journal or receipt changes during a read', async t => {
    const s = await setup(t, kind);
    const adapter = s.sink.adapter('owner'), key = s.identifier('owner');
    assert.equal(s.sink.closeAttempt(key, 0), 1);
    s.tick(hour);
    const { first, receiver } = s.f.stores;
    const racing = (store, sql) => ({ ...adapter, async read() {
      const result = s.sink.read(key, 0);
      store.sql.exec(sql);
      return result;
    } });
    first.sql.exec('SAVEPOINT drift');
    assert.equal(await s.run('owner', undefined, racing(first, 'DELETE FROM intake_continuity_v1')), 'uncertain');
    assert.equal(s.state('owner').version, 0);
    first.sql.exec('ROLLBACK TO drift; RELEASE drift');
    assert.equal(await s.run('owner'), 'verified_absent');
    const changed = racing(receiver, "UPDATE website_intake SET dispatch_failure_code='configuration'");
    assert.equal(await s.run('owner', s.grant('owner'), changed), 'uncertain');
    assert.equal(s.state('owner').version, 1);
    assert.equal(s.sink.calls.length, 0);
  });
}
