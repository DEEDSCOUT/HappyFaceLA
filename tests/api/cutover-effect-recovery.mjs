// Exercise the real receiver, operator functions, triggers and replay after
// closing SQLite. Only local, fictional destinations are ever available.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fixture, granted, kinds, ordinary, refused, saved } from './cutover-fixture.mjs';
import { effects, replica } from './cutover-effect-sink.mjs';
import { makeCandidate, reconcileEffect, retryEffect } from '../../src/lib/quote-request/intake-effects.ts';

// Before the operator exists, exercise the current repair API. A pending
// receipt alone cannot authorize it. The identical assertions must then fail.
const operator = new URL('../../src/lib/quote-request/intake-recovery.ts', import.meta.url);
const recover = existsSync(operator) ? (await import(operator.href)).recoverEffect :
  (db, target, adapter) => retryEffect(db, target, adapter.sendIdempotent);

const hour = 3_600_000;
const details = {
  phone: '2135550142', selectedPackage: 'Family & friends', gallerySlugs: ['festival-stars'],
  locationMode: 'full_address', street: 'One & Two', state: 'CA', zip: '01234',
  venueName: '=1+1', specialRequests: 'Bring <stars> & gems',
};

async function start(t, kind, { initial = effects, receiver = 'ok', transport = 'accepted' } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t, kind), r = await replica(t, f), request = ordinary();
  const fetchFixture = globalThis.fetch;
  let fanout = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    // The fixture rejects all traffic except its challenge and fake webhook.
    const ack = await fetchFixture(url, init);
    if (url !== 'https://fixture.invalid/delivery') return ack;
    fanout++;
    const payload = JSON.parse(init.body);
    for (const effect of initial) r.write(payload.website_lead_id + '/' + effect, 0, payload);
    if (transport === 'unknown') throw new DOMException('Lost reply', 'TimeoutError');
    return ack;
  });
  const post = (changes = {}, binding = r.db) => f.send(request, { ...details, ...changes }, { binding });
  if (receiver === 'rollback') {
    r.db.sql.exec("CREATE TRIGGER reject BEFORE INSERT ON website_intake BEGIN SELECT RAISE(ABORT,'fault'); END");
    refused(await post(), 503, false);
    r.reopen();
    for (const table of ['website_intake', 'website_intake_effects', 'website_intake_admission_v2',
      'quote_requests', 'website_intake_capacity']) assert.equal(f.rows(table, r.db).length, 0);
    assert.equal(fanout, 0);
    assert.equal(r.deliveries().length, 0);
    r.db.sql.exec('DROP TRIGGER reject');
  }
  if (receiver === 'lost') {
    const binding = { ...r.db, async batch(items) {
      await r.db.batch(items);
      throw Error('Lost receiver commit reply');
    } };
    refused(await post({}, binding), 503, false);
  } else {
    const first = await post();
    saved(first);
    assert(!first.data.delivery_verified && !first.data.notification_ack && !first.data.sheet_ack &&
      !first.data.crm_ack && !first.data.conversion_eligible && !first.data.conversion_permit);
  }
  r.reopen();
  const rows = name => f.rows(name, r.db);
  const receipts = rows('website_intake');
  assert.equal(receipts.length, 1);
  const { website_lead_id: id, canonical_payload_json: original, dispatch_state, dispatch_failure_code } = receipts[0];
  assert.equal(dispatch_state, receiver === 'lost' ? 'dispatching' : transport);
  assert.equal(dispatch_failure_code, transport === 'unknown' ? 'ack_unknown' : null);
  const calls = receiver === 'lost' ? 0 : 1;
  assert.equal(fanout, calls);
  assert.equal(r.deliveries().length, calls * initial.length);
  assert.equal(rows('website_intake_effects').length, 3);
  assert(rows('website_intake_effects').every(row => row.state === 'pending' && row.version === 0));
  assert.equal(rows('website_intake_evidence').length, 0);
  const payload = makeCandidate(JSON.parse(original));
  const key = effect => id + '/' + effect;
  const state = effect => rows('website_intake_effects').find(row => row.effect === effect);
  const target = (effect, expectedVersion = state(effect).version) => ({ websiteLeadId: id, effect, expectedVersion });
  const run = (effect, adapter = r.adapter(effect), action = 'observe') =>
    recover(r.db, target(effect), adapter, action);

  const snapshot = f.snapshot();
  async function replay(confirmed = []) {
    r.reopen();
    const reply = await post(granted());
    saved(reply, true);
    assert.equal(reply.data.lead_id, id);
    assert.equal(reply.data.delivery_verified, confirmed.length === 3);
    assert.equal(fanout, calls);
    assert(f.snapshot() === snapshot, 'Attribution sidecar or transport changed');
    assert.deepEqual(rows('website_intake'), receipts);
    assert.equal(rows('website_intake_capacity').length, 1);
    assert.equal(rows('website_intake_admission_v2').length, 0);
    assert.deepEqual(r.db.sql.prepare('PRAGMA foreign_key_check').all(), []);
    for (const table of ['web_conversion_handoffs_v1', 'stripe_payment_ledger_v1', 'stripe_writeback_outbox_v1',
      'google_ads_offline_conversion_outbox', 'slot_holds', 'booking_slot_links']) assert.equal(rows(table).length, 0);
    const legacy = rows('quote_requests');
    assert.equal(legacy.length, kind === 'quote' ? 1 : 0);
    for (const [effect, flag, field, column] of [
      ['owner', 'notification_ack', 'ownerNotificationSent', 'owner_notification_sent'],
      ['sheet', 'sheet_ack', 'sheetWritten', 'sheet_written'],
      ['crm', 'crm_ack', 'crmPosted', 'crm_posted'],
    ]) {
      const expected = confirmed.includes(effect);
      assert.equal(reply.data[flag], expected);
      assert.equal(reply.data[field], expected);
      assert.equal(state(effect).state === 'confirmed', expected);
      if (legacy.length) assert.equal(legacy[0][column], Number(expected));
    }
  }
  return { r, rows, key, target, state, run, replay, payload, tick: ms => t.mock.timers.tick(ms) };
}

// Compare recipient-visible data with the submitted choices, independently of
// the renderer. Quote alternatives must not promise a single staffing choice.
function verifyCopies(kind, { r, key, payload: p }) {
  const rows = r.deliveries();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(row => row.key)).size, 3);
  const get = effect => rows.find(row => row.key === key(effect)).record;
  const quote = kind === 'quote';
  const owner = get('owner');
  assert.equal(owner.to, 'owner@example.invalid');
  assert.equal(owner.replyTo, 'fixture@example.test');
  const pairs = [...owner.html.matchAll(/<th scope="row">([^<]+)<\/th><td>([^<]+)<\/td>/g)]
    .map(([, label, value]) => [label, value]);
  const selected = 'Serve everyone · 2 artists × 90 min · ends 16:30 PT · capacity 36';
  const limited = 'Limited coverage · 1 artist × 90 min · ends 16:30 PT · capacity 18';
  const expected = {
    'Customer request': 'birthday party · 2099-03-16', 'Requested window': '15:00 to 16:30 PT (90 min)',
    'Participating children': '24', Services: 'face painting', 'Package interest': 'Family &amp; friends',
    'Gallery choices': 'festival-stars', 'Event location': '=1+1, One &amp; Two, TestCity, CA, 01234',
    Notes: 'Bring &lt;stars&gt; &amp; gems', Reference: p.lead_id, Source: quote ? '/plan-my-party/' : '/contact/',
    Name: 'Synthetic Fixture', Email: 'fixture@example.test', Phone: details.phone, 'Contact preference': 'email',
    ...(quote ? { 'Quote each option separately': '2 options requested',
      'Selected option 1': selected, 'Selected option 2': limited } : { 'Option to quote': selected }),
  };
  for (const [label, value] of Object.entries(expected)) {
    assert.deepEqual(pairs.filter(([name]) => label === name), [[label, value]]);
  }
  assert.equal(pairs.filter(([name]) => /^Selected option |^Option to quote$/.test(name)).length, quote ? 2 : 1);

  const sheet = get('sheet');
  assert.equal(sheet.valueInputOption, 'RAW');
  assert.equal(sheet.values.length, 1);
  const cells = sheet.values[0];
  assert.equal(cells.length, 66);
  assert.deepEqual(cells, [
    p.created_at, p.lead_id, 'Synthetic', 'Fixture', details.phone, 'fixture@example.test', '2099-03-16',
    '15:00', 'TestCity', 'birthday-party', p.preferred_contact_method_label, '19-25', 'face-painting',
    p.budget_display_label, details.specialRequests, expected.Source, '', '', '', '', '', '', '', '',
    details.specialRequests, 90, '16:30', 24, p.child_count_confidence_label, 'not-sure',
    'event_zip', 'unknown', 'ZIP 01234 alone is enough to calculate any travel fee.', '', '',
    p.pricing_source, p.manual_review_reasons.join(', '),
    'Lead ' + [p.lead_id, 'birthday-party', '2099-03-16 15:00', 'TestCity', 'face-painting', '19-25',
      'not-sure', p.budget_display_label].join(' | '),
    'custom-quote-required', p.pricing_confidence, '', 'One & Two',
    '2', 'quote', 'full_address', 'One & Two', 'CA', '01234', '=1+1', '16:30', false, 'exact',
    24, 'yes', 'multi_skill', 'capacity-v2.1', 90, 90, 5, 18,
    quote ? 'recommended, limited' : 'recommended', quote ? '' : 36, true,
    quote ? 'quote_alternatives' : '', 2, quote ? '' : '16:30',
  ]);
  const crm = get('crm');
  const { owner_summary_html, ...fields } = p;
  assert.deepEqual(crm, JSON.parse(JSON.stringify(fields)));
  assert.deepEqual([crm.website_lead_id, crm.phone, crm.email, crm.selected_package, crm.gallery_slugs,
    crm.coverage_choice, crm.selected_capacity, crm.selected_end_time, crm.required_artist_count], [
    p.lead_id, details.phone, 'fixture@example.test', details.selectedPackage, ['festival-stars'],
    cells[60], quote ? null : 36, quote ? null : '16:30', quote ? null : 2,
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /TEST-Current|conversion_permit|cf-turnstile|wave4|callback_proof/);
}

for (const kind of kinds) {
  for (const [label, options] of [
    ['receiver rollback, first write on retry and accepted webhook', { receiver: 'rollback' }],
    ['lost webhook reply after destination commits', { transport: 'unknown' }],
  ]) test(kind + ' ' + label + ' requires three independent reads', async t => {
    const s = await start(t, kind, options);
    await s.replay();
    verifyCopies(kind, s);
    const confirmed = [];
    for (const effect of ['sheet', 'crm', 'owner']) {
      await s.run(effect);
      assert.equal(s.state(effect).state, 'confirmed');
      confirmed.push(effect);
      await s.replay(confirmed);
      await s.run(effect);
      assert.equal(s.state(effect).version, 1);
    }
    assert.equal(s.rows('website_intake_evidence').length, 3);
    assert.equal(s.r.calls.length, 0);
    verifyCopies(kind, s);
  });

  test(kind + ' lost receiver commit, fenced absence, concurrent isolated repair and readback', async t => {
    const s = await start(t, kind, { receiver: 'lost' });
    await s.replay();
    for (const effect of effects) assert.equal(s.r.closeAttempt(s.key(effect), 0), 1);
    s.tick(hour - 1);
    for (const effect of effects) await s.run(effect);
    assert.equal(s.rows('website_intake_evidence').length, 0);
    s.tick(1);
    for (const effect of effects) {
      await Promise.all([s.run(effect), s.run(effect)]);
      assert.equal(s.state(effect).failure_code, 'verified_absent');
      assert.equal(s.state(effect).version, 1);
      assert.equal(s.r.write(s.key(effect), 0, s.payload), 0, 'late original escaped cancellation');
      s.r.reopen();
      const adapter = s.r.adapter(effect);
      await Promise.all([s.run(effect, adapter, 'repair'), s.run(effect, adapter, 'repair')]);
      assert.equal(s.state(effect).state, 'pending');
      assert.equal(s.state(effect).version, 3);
      assert.equal(s.state(effect).failure_code, null);
      assert.equal(s.state(effect).attempt_count, 1);
      assert.equal(s.r.write(s.key(effect), 1, s.payload), 0, 'same destination key was duplicated');
    }
    assert.deepEqual(s.r.calls, effects.map(effect => ({ idempotencyKey: s.key(effect), attempt: 1 })));
    await s.replay();
    verifyCopies(kind, s);
    for (const effect of effects) await s.run(effect);
    await s.replay(effects);
    assert.equal(s.rows('website_intake_evidence').length, 6);
    assert(s.rows('website_intake_evidence').every(row => /^[0-9a-f]{64}$/.test(row.evidence_ref)));
  });

  test(kind + ' an empty search after 72 hours cannot exclude a late original', async t => {
    const s = await start(t, kind, { initial: ['sheet', 'crm'], transport: 'unknown' });
    s.tick(72 * hour);
    const adapter = s.r.adapter('owner');
    await s.run('owner');
    await s.run('owner', adapter, 'repair');
    await s.run('owner', { ...adapter, read: async () => { throw Error('Read timeout'); } });
    assert.equal(s.r.calls.length, 0);
    assert.equal(s.rows('website_intake_evidence').length, 0);
    assert.equal(s.r.write(s.key('owner'), 0, s.payload), 1);
    assert.equal(s.r.closeAttempt(s.key('owner'), 0), 0);
    await s.replay();
    for (const effect of effects) await s.run(effect);
    await s.replay(effects);
    verifyCopies(kind, s);
  });

  test(kind + ' stale reads, cross-target evidence and incomplete or misdirected copies stay unconfirmed', async t => {
    const s = await start(t, kind);
    for (const effect of effects) {
      const adapter = s.r.adapter(effect);
      const observation = s.r.read(s.key(effect), 0);
      s.tick(1);
      const bad = structuredClone(observation.record);
      if (effect === 'owner') bad.replyTo = 'different@example.invalid';
      if (effect === 'sheet') bad.values[0][60] = 'limited';
      if (effect === 'crm') delete bad.selected_package;
      for (const change of [
        observation, { observedAt: new Date(Date.now() + 1).toISOString() },
        { key: s.key(effect) + 'x' }, { address: 'other' }, { kind: 'other' },
        { attempt: 1 }, { reference: '' }, { record: bad }, { record: {} },
      ]) {
        await s.run(effect, { ...adapter, read: async () => ({ ...s.r.read(s.key(effect), 0), ...change }) });
        assert.equal(s.state(effect).version, 0);
      }
      const target = s.target(effect);
      await s.run(effect);
      const { kind: provider, reference } = observation;
      assert.equal(await reconcileEffect(s.r.db, { ...target, outcome: 'failed', evidence: {
        kind: provider, websiteLeadId: target.websiteLeadId, reference, observed: 'absent',
        observedAt: new Date().toISOString(),
      } }), false);
      await recover(s.r.db, target, adapter, 'repair');
      assert.equal(s.state(effect).version, 1);
    }
    await s.replay(effects);
    assert.equal(s.r.calls.length, 0);
  });

  test(kind + ' a lost repair reply after insertion leaves pending until the exact copy is reread', async t => {
    const s = await start(t, kind, { initial: ['owner', 'crm'] });
    const adapter = s.r.adapter('sheet');
    assert.equal(s.r.closeAttempt(s.key('sheet'), 0), 1);
    s.tick(hour);
    await s.run('sheet');
    const old = s.r.read(s.key('sheet'), 0);
    await s.run('sheet', { ...adapter, sendIdempotent: async input => {
      await adapter.sendIdempotent(input);
      throw new DOMException('Missing reply', 'TimeoutError');
    } }, 'repair');
    assert.equal(s.state('sheet').state, 'pending');
    assert.equal(s.state('sheet').failure_code, 'ack_unknown');
    await s.replay();
    s.tick(2 * hour);
    await s.run('sheet', { ...adapter, read: async () => ({ ...old, observedAt: new Date().toISOString() }) });
    await s.run('sheet', adapter, 'repair');
    assert.equal(s.state('sheet').version, 3);
    assert.equal(s.r.calls.length, 1);
    verifyCopies(kind, s);
    await s.run('sheet');
    await s.replay(['sheet']);
  });

  test(kind + ' an interrupted settlement remains quarantined until fresh proof at one hour', async t => {
    const s = await start(t, kind, { initial: ['owner', 'sheet'] });
    const adapter = s.r.adapter('crm');
    assert.equal(s.r.closeAttempt(s.key('crm'), 0), 1);
    s.tick(hour);
    await s.run('crm');
    s.r.db.sql.exec("CREATE TRIGGER fail_settle BEFORE UPDATE ON website_intake_effects " +
      "WHEN OLD.state='retrying' AND NEW.state='pending' BEGIN SELECT RAISE(ABORT,'fault'); END");
    await s.run('crm', adapter, 'repair');
    s.r.reopen();
    assert.equal(s.state('crm').state, 'retrying');
    s.tick(hour - 1);
    await s.run('crm');
    assert.equal(s.state('crm').state, 'retrying');
    s.tick(1);
    await s.run('crm');
    await s.replay(['crm']);
    assert.equal(s.r.calls.length, 1);
    verifyCopies(kind, s);
  });

  test(kind + ' pre-insert timeouts require fresh closure for every attempt and never exceed three repairs', async t => {
    const s = await start(t, kind, { initial: ['sheet', 'crm'] });
    const key = s.key('owner'), adapter = s.r.adapter('owner');
    let attempts = 0;
    const interrupted = { ...adapter, sendIdempotent: async () => {
      attempts++;
      throw new DOMException('Interrupted before commit', 'TimeoutError');
    } };
    for (let attempt = 0; attempt <= 3; attempt++) {
      s.tick(hour);
      await s.run('owner');
      assert.equal(s.state('owner').state, 'pending');
      assert.equal(s.r.closeAttempt(key, attempt), 1);
      await s.run('owner');
      assert.equal(s.state('owner').failure_code, 'verified_absent');
      const old = s.r.read(key, attempt);
      s.tick(1);
      await s.run('owner', { ...interrupted, read: async () => old }, 'repair');
      await s.run('owner', { ...interrupted, read: async () => ({
        ...old, observedAt: new Date().toISOString(), reference: 'unrelated-ref',
      }) }, 'repair');
      await s.run('owner', { ...adapter, sendIdempotent: undefined }, 'repair');
      assert.equal(attempts, attempt);
      assert.equal(s.state('owner').attempt_count, attempt);
      await s.run('owner', interrupted, 'repair');
      await s.replay();
      assert.equal(attempts, Math.min(attempt + 1, 3));
      assert.equal(s.state('owner').attempt_count, attempts);
    }
    assert.equal(s.rows('website_intake_evidence').length, 4);
    assert.equal(s.r.deliveries().length, 2);
    assert.equal(s.r.calls.length, 0);
  });
}
