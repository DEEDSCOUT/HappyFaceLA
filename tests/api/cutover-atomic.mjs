import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, granted, ordinary, refused, saved, separate } from './cutover-fixture.mjs';
import { activate } from './cutover-rehearsal.mjs';
import { inspectIntakeAdmission, recentInquirySql, recentInquiryValues } from '../../src/lib/quote-request/cutover-admission.ts';

test('a failed activation rolls back both definitions and leaves existing receipts untouched', async t => {
  const f = fixture(t, 'quote');
  saved(await f.send(ordinary(), {}, { profile: 'old' }));
  const before = f.state(1);
  const batch = f.db.batch.bind(f.db);
  f.db.batch = items => batch([...items, f.db.prepare(
    "INSERT INTO slot_audit_log VALUES('fault',NULL,NULL,NULL,'abort','invalid','{}','none')")]);
  await assert.rejects(activate(f.db), /constraint/i);
  assert.equal((await inspectIntakeAdmission(f.db)).status, 'absent');
  assert(f.state(1) === before);
});

test('an invalid transaction rolls back admission, rejection and all new effects', async t => {
  const f = fixture(t, 'quote');
  await activate(f.db);
  const a = ordinary(), b = ordinary();
  saved(await f.send(a));
  const before = f.state(1);
  const batch = f.db.batch.bind(f.db);
  f.db.batch = items => batch([...items, f.db.prepare('INSERT INTO website_intake_admission_v2 VALUES(NULL)')]);
  for (const key of [b, separate()]) refused(await f.send(key), 503, false);
  assert.equal(f.rows('website_intake_admission_v2').length, 0);
  assert.equal(f.rows('slot_audit_log').length, 0);
  assert(f.state(1) === before);
  f.db.batch = batch;
  refused(await f.send(b));
  assert.equal(f.rows('slot_audit_log').length, 1);
  assert.equal(f.rows('website_intake_admission_v2').length, 0);
  assert(f.state(1) === before);
});

test('a lost commit acknowledgement never authorizes a second initial dispatch', async t => {
  const f = fixture(t, 'lead'), key = ordinary();
  await activate(f.db);
  const batch = f.db.batch.bind(f.db);
  f.db.batch = async items => { await batch(items); throw Error('Synthetic acknowledgement loss'); };
  refused(await f.send(key), 503, false);
  f.db.batch = batch;
  assert.equal(f.rows('website_intake').length, 1);
  assert.equal(f.rows('website_intake_effects').length, 3);
  assert.equal(f.rows('website_intake')[0].dispatch_state, 'dispatching');
  assert.equal(f.rows('website_intake_admission_v2').length, 0);
  const before = f.snapshot();
  const replay = await f.send(key);
  saved(replay, true);
  assert(!replay.data.delivery_verified);
  assert(f.snapshot() === before);
});

test('a missing or modified barrier is distinguishable from the original schema', async t => {
  const f = fixture(t, 'lead');
  await activate(f.db);
  f.db.sql.exec('DROP TRIGGER website_intake_require_admission_v2');
  assert.equal((await inspectIntakeAdmission(f.db)).status, 'drift');
  refused(await f.send(ordinary()), 503, false);
  f.db.sql.exec('CREATE TRIGGER website_intake_require_admission_v2 BEFORE INSERT ON website_intake BEGIN SELECT 1; END');
  assert.equal((await inspectIntakeAdmission(f.db)).status, 'drift');
  refused(await f.send(separate()), 503, false);
  f.state(0);
});

test('removing the trigger after inspection aborts the same batch', async t => {
  const f = fixture(t, 'lead');
  await activate(f.db);
  const batch = f.db.batch.bind(f.db);
  f.db.batch = items => {
    f.db.sql.exec('DROP TRIGGER website_intake_require_admission_v2');
    return batch(items);
  };
  refused(await f.send(ordinary()), 503, false);
  assert.equal(f.rows('website_intake_admission_v2').length, 0);
  f.state(0);
});

test('recent fallback uses the receipt time index and does not merge changed service requests', async t => {
  const f = fixture(t, 'quote');
  await activate(f.db);
  saved(await f.send(ordinary(), granted()));
  const row = f.rows('website_intake')[0];
  const values = recentInquiryValues(JSON.parse(row.canonical_payload_json), row.route, row.received_at, '', '', '');
  const plan = f.db.sql.prepare('EXPLAIN QUERY PLAN ' + recentInquirySql).all(...values);
  assert(plan.some(r => /SEARCH earlier USING INDEX website_intake_received_idx/.test(r.detail)));
  saved(await f.send(ordinary(), { specialRequests: 'A different synthetic request' }));
  f.state(2);
  assert.equal(f.rows('website_intake_admission_v2').length, 0);
});
