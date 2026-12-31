// Disposable SQLite files and synthetic requests only. Before this module exists,
// use the actual receiver verifier to reproduce what it permits after drift.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fixture, key } from './continuity-fixture.mjs';
import { verifiedReceipt } from '../../src/lib/quote-request/intake-continuity.ts';
import { reconcileEffect, retryEffect } from '../../src/lib/quote-request/intake-effects.ts';

const modulePath = new URL('../../src/lib/quote-request/intake-projections.ts', import.meta.url);
const expression = existsSync(modulePath) ? (await import(modulePath.href)).projectionSQL : null;

async function example(t, kind, changes = {}, enabled = true) {
  const f = fixture(t, kind);
  const reply = await f.send(key(), changes, { env: { PHASE2A_DISPATCH_ENABLED: String(enabled) } });
  assert.equal(reply.status, 200, 'the synthetic submission must be admitted');
  f.restart();
  const db = f.stores.receiver, { sql } = db;
  const [original] = f.receipts();
  const id = original.website_lead_id;
  const saved = {
    route: original.route, canonical: JSON.parse(original.canonical_payload_json),
    identity: { key: original.idempotency_key, currentHash: original.request_fingerprint },
  };
  const statement = expression === null ? null : sql.prepare(
    'SELECT ' + expression + ' FROM website_intake AS i WHERE i.website_lead_id=?',
  );
  async function consistent() {
    if (statement) return statement.get(id).consistent;
    try {
      return Number(Boolean(await verifiedReceipt(db, saved, id)));
    } catch {
      return 0;
    }
  }
  assert.equal(await consistent(), 1, 'intact submission');
  async function rejects(mutations) {
    const missed = [];
    for (const [label, query] of Object.entries(mutations)) {
      sql.exec('SAVEPOINT projection_drift');
      try {
        assert.equal(sql.prepare(query).run().changes, 1, 'fixture mutation did not apply: ' + label);
        if (await consistent() !== 0) missed.push(label);
      } finally {
        sql.exec('ROLLBACK TO projection_drift; RELEASE projection_drift');
      }
    }
    assert.equal(await consistent(), 1, 'rollback restores the valid readback');
    assert.deepEqual(missed, [], 'accepted inconsistent projections');
  }
  return { db, sql, id, consistent, rejects };
}

test('projection expression is a single aliased column', () => {
  assert.equal(typeof expression, 'string');
  assert(!expression.trim().startsWith(','));
  assert(expression.endsWith(' AS consistent'));
});

for (const kind of ['lead', 'quote']) {
  test(kind + ' checks receipt identity and transport metadata', async t => {
    const { rejects } = await example(t, kind);
    await rejects({
      source: "UPDATE website_intake SET source_page='/changed/'",
      time: "UPDATE website_intake SET received_at='2000-01-01T00:00:00.000Z'",
      key: "UPDATE website_intake SET key_kind='content'",
      dispatch: "UPDATE website_intake SET dispatch_failure_code='configuration'",
    });
  });

  test(kind + ' checks exact effects and initial state', async t => {
    const { rejects } = await example(t, kind);
    await rejects({
      missing: "DELETE FROM website_intake_effects WHERE effect='owner'",
      attempt: "UPDATE website_intake_effects SET attempt_count=1 WHERE effect='sheet'",
      version: "UPDATE website_intake_effects SET version=1 WHERE effect='crm'",
      failure: "UPDATE website_intake_effects SET failure_code='ack_unknown' WHERE effect='owner'",
      updated: "UPDATE website_intake_effects SET updated_at='2000-01-01T00:00:00.000Z' WHERE effect='sheet'",
      evidence: "INSERT INTO website_intake_evidence SELECT lower(hex(randomblob(32))),website_lead_id," +
        "'crm',1,'failed',received_at FROM website_intake",
    });
  });

  test(kind + ' checks all capacity inputs, projections and alternatives', async t => {
    const { rejects } = await example(t, kind);
    const fields = {
      policy_version: "'capacity-v2.0'",
      location_mode: "'full_address'", travel_review: '1-travel_review',
      requested_start_time: "'14:30'", requested_end_time: "'17:00'", count_mode: "'approximate'",
      participating_children: '22', all_services: "'no'", staffing_model: "'dedicated_stations'",
      requested_minutes: '120', booking_minutes: '120', minutes_per_child: '7',
      children_per_artist: '30', recommended_artists: '3', options_json: "'[]'",
      ...(kind === 'lead' ? {
        coverage_choice: "'limited'", selected_artists: '3', selected_minutes: '60',
        selected_capacity: '48', selected_end_time: "'17:00'", review_reason: "'wrong'",
      } : { coverage_choices_json: "'[\"recommended\",\"flexible\"]'" }),
    };
    // A v2.1 alternatives row cannot be downgraded with the alternatives still present.
    if (kind === 'quote') delete fields.policy_version;
    await rejects({
      missing: 'DELETE FROM website_intake_capacity',
      timing: 'UPDATE website_intake_capacity SET time_unsure=1, requested_minutes=NULL,' +
        " coverage_choice='manual', coverage_choices_json=NULL, review_reason='time_unsure'," +
        ' selected_artists=NULL, selected_minutes=NULL, selected_capacity=NULL, selected_end_time=NULL',
      ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, 'UPDATE website_intake_capacity SET ' + k + '=' + v])),
    });
  });

  test(kind + ' verified absence, interrupted retry, lost reply, confirmation and evidence history', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { db, sql, id, consistent, rejects } = await example(t, kind);
    const target = { websiteLeadId: id, effect: 'owner' };
    async function observe(version, present) {
      const evidence = {
        websiteLeadId: id, kind: 'gmail', reference: 'reference-' + version,
        observed: present ? 'present' : 'absent', observedAt: new Date().toISOString(),
      };
      assert.equal(await reconcileEffect(db, { ...target, expectedVersion: version, evidence,
        outcome: present ? 'confirmed' : 'failed' }), true);
      assert.equal(await consistent(), 1);
    }
    t.mock.timers.tick(3_600_001);
    await observe(0, false);
    await rejects({
      absent: "UPDATE website_intake_effects SET failure_code=NULL WHERE effect='owner'",
      stale: "UPDATE website_intake_evidence SET version=99 WHERE effect='owner'",
      lost: "DELETE FROM website_intake_evidence WHERE effect='owner'",
    });
    let claimed;
    await retryEffect(db, { ...target, expectedVersion: 1 }, async () => {
      claimed = await consistent();
      return false;
    });
    assert.equal(claimed, 1, 'legitimate retry claim');
    assert.equal(await consistent(), 1, 'unknown acknowledgment');
    await rejects({ attempts: "UPDATE website_intake_effects SET attempt_count=3 WHERE effect='owner'" });
    await observe(3, true);
    await rejects({
      missing: "DELETE FROM website_intake_evidence WHERE version=4",
      history: "DELETE FROM website_intake_evidence WHERE version=1",
      reference: "UPDATE website_intake_evidence SET evidence_ref='unrelated' WHERE version=4",
      wrongEffect: "UPDATE website_intake_evidence SET effect='crm' WHERE version=4",
      wrongState: "UPDATE website_intake_evidence SET state='failed' WHERE version=4",
      wrongTime: "UPDATE website_intake_evidence SET recorded_at='2000-01-01T00:00:00.000Z' WHERE version=4",
      ...(kind === 'quote' ? { flag: 'UPDATE quote_requests SET owner_notification_sent=0' } : {}),
    });
    sql.exec("UPDATE website_intake_effects SET state='confirmed',version=1,evidence_ref=lower(hex(randomblob(32)))" +
      " WHERE effect='sheet'");
    assert.equal(await consistent(), 1, 'independent sheet confirmation');
  });
}

test('general questions must have neither a capacity nor a legacy quote record', async t => {
  const { sql, rejects } = await example(t, 'lead', { inquiryType: 'general', coverageChoice: undefined });
  assert.equal(sql.prepare('SELECT count(*) n FROM website_intake_capacity').get().n, 0);
  await rejects({
    capacity: 'INSERT INTO website_intake_capacity(website_lead_id,policy_version,location_mode,travel_review,' +
      'time_unsure,count_mode,all_services,staffing_model,review_reason,options_json) SELECT website_lead_id,' +
      "'capacity-v2.1','zip_only',0,1,'unsure','yes','multi_skill','time_unsure','[]' FROM website_intake",
    quote: 'INSERT INTO quote_requests(lead_id,idempotency_key,source,received_at,updated_at,event_type,event_city,' +
      'travel_band,services_json,kids_count_bucket,design_style,quote_outcome,customer_first_name,customer_last_name,' +
      'customer_email,consent_acknowledgement,lookbook_inspirations_json,wizard_version,delivery_status,' +
      'source_confidence,qualified_status,quote_sent_status,booked_status,booked_revenue_currency) SELECT ' +
      "website_lead_id,'other','test',received_at,received_at,'test','test','test','[]','test','test','test'," +
      "'test','test','test@example.test','test','[]','2','test','test','test','test','test','USD' FROM website_intake",
  });
});

test('flexible coverage uses the actual selected duration and end time', async t => {
  const { rejects } = await example(t, 'lead', { coverageChoice: 'flexible' });
  await rejects({ duration: 'UPDATE website_intake_capacity SET booking_minutes=booking_minutes+30' });
});

test('manual review preserves unanswered timing and staffing', async t => {
  const { rejects } = await example(t, 'lead', { coverageChoice: 'manual', timeUnsure: true, startTime: '', endTime: '' });
  await rejects({ reason: "UPDATE website_intake_capacity SET review_reason='other'" });
});

test('legacy quote columns match contact, event, travel, budget, timing, notes and effect flags', async t => {
  const { sql, rejects } = await example(t, 'quote');
  const unchanged = new Set(['updated_at', 'owner_notification_queued', 'qualified_status', 'quote_sent_status',
    'quote_sent_at_utc', 'booked_status', 'booked_revenue_cents', 'booked_revenue_currency', 'lost_reason',
    'duplicate_of_lead_id', 'owner_review_notes', 'owner_reviewed_at_utc', 'owner_reviewed_by']);
  const saved = sql.prepare('SELECT * FROM quote_requests').get();
  const changes = { missing: 'DELETE FROM quote_requests' };
  for (const column of Object.keys(saved)) {
    if (unchanged.has(column)) continue;
    assert.match(column, /^[a-z_]+$/);
    changes[column] = 'UPDATE quote_requests SET ' + column + '=' +
      (typeof saved[column] === 'number' ? column + '+1' : "'drift'");
  }
  await rejects(changes);
});

test('only protected disabled quote records require a clear queued flag', async t => {
  const { sql, consistent, rejects } = await example(t, 'quote', {}, false);
  for (const protectedIntake of [false, true]) {
    const payload = protectedIntake ? "json_set(canonical_payload_json,'$.protectedIntake',1)"
      : "json_remove(canonical_payload_json,'$.protectedIntake')";
    sql.exec('UPDATE website_intake SET canonical_payload_json=' + payload);
    sql.exec('UPDATE quote_requests SET canonical_payload_json=(SELECT canonical_payload_json FROM website_intake),' +
      'owner_notification_queued=' + Number(!protectedIntake));
    assert.equal(await consistent(), 1);
  }
  await rejects({ queued: 'UPDATE quote_requests SET owner_notification_queued=1' });
});
