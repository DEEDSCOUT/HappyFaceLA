// Run with node --permission --allow-fs-read=. tests/api/p0-email-only.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { validReceipt } from '../../src/lib/forms/receipt.ts';
import { submitOutcomeMeasurementBrowserRoute as submit } from '../../src/lib/outcome-measurement/browser-route.ts';
import { validateStep } from '../../src/lib/wizard/validation.ts';

const email = ['fixture', 'example.invalid'].join('@');
const number = ['202', '555', '01', '09'].join('');
const planner = {
  source_page: '/plan-my-party/', wizardVersion: 'guided-wizard-v1',
  firstName: 'Synthetic', lastName: 'Fixture', email, preferredContactMethod: 'email',
  consentAcknowledgement: true, eventType: 'birthday-party', services: ['face-painting'],
  kidsCountBucket: '11-18', kidsCountActual: 12, designStyle: 'standard-party',
  eventDate: '2099-01-01', eventTime: '13:00', eventCity: 'Fixture', venueName: null,
  selectedDurationMinutes: 'custom', recommendedDurationMinutes: 'custom',
  branch: 'custom-quote', quoteOutcome: 'manual-approval-required', travelMiles: null,
};
const direct = {
  source_page: '/contact/', first_name: 'Synthetic', last_name: 'Fixture',
  email, consent_to_contact: true,
};
const fix = readFileSync(new URL('../../migrations/d1/0008_quote_projection_key.sql', import.meta.url), 'utf8');
const migrate = sql => sql.exec('BEGIN;\n' + fix + '\nCOMMIT;');

function setup(t) {
  const db = createDb();
  t.after(() => db.sql.close());
  // The empty in-memory table created by 0007 lacks the pre-existing key constraint.
  // Recreate only that table, leaving the original intake triggers in place.
  const ddl = db.sql.prepare("SELECT sql FROM sqlite_schema WHERE name='quote_requests'").get().sql;
  const check = "CHECK (idempotency_key GLOB 'qrq_*')";
  const legacy = ddl.replace('idempotency_key TEXT NOT NULL UNIQUE', '$& ' + check);
  assert.ok(legacy.includes(check));
  db.sql.exec('DROP TABLE quote_requests');
  db.sql.exec(legacy);

  // Capture only the SQLite constraint diagnosis swallowed by the public 503 handler.
  const failures = [];
  const prepare = db.prepare;
  db.prepare = query => {
    const stmt = prepare(query);
    if (!query.startsWith('INSERT INTO website_intake ')) return stmt;
    const bind = stmt.bind;
    stmt.bind = (...args) => {
      const bound = bind(...args);
      const first = bound.first;
      bound.first = async (...params) => {
        try { return await first(...params); }
        catch (error) {
          failures.push([error.errcode, error.message.includes("idempotency_key GLOB 'qrq_*'")]);
          throw error;
        }
      };
      return bound;
    };
    return stmt;
  };

  const env = { QUOTE_REQUESTS_D1: db, PHASE2A_DISPATCH_ENABLED: 'true',
    QUOTE_REQUEST_MAKE_WEBHOOK_URL: 'https://receiver.invalid' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_target, init) => {
    calls.push(JSON.parse(init.body));
    return new Response(null, { status: 202 });
  });

  async function post(routeId, basePayload) {
    const { response } = await submit({
      routeId, basePayload, selectedGoogleTouch: null,
      fetchImpl: (path, init) => {
        const handler = routeId === 'PLAN_MY_PARTY' ? quote : lead;
        assert.equal(path, handler === quote ? '/api/quote-request' : '/api/lead');
        const request = new Request('https://fixture.invalid' + path, {
          ...init, headers: { ...init.headers, 'cf-connecting-ip': crypto.randomUUID() },
        });
        return handler({ request, env });
      },
    });
    return { status: response.status, body: await response.json() };
  }

  const counts = () => [
    db.sql.prepare('SELECT count(*) AS n FROM website_intake').get().n,
    db.sql.prepare('SELECT count(*) AS n FROM website_intake_effects').get().n,
    db.sql.prepare('SELECT count(*) AS n FROM quote_requests').get().n,
    calls.length,
  ];
  return { sql: db.sql, post, counts, calls, failures };
}

for (const [label, selected, choice, reason] of [
  ['legacy combined choice', 'custom', undefined, 'duration_unknown'],
  ['missing duration', undefined, undefined, 'duration_unknown'],
  ['undecided', null, 'undecided', 'duration_unknown'],
  ['longer than eight hours', null, 'over-8', 'duration_over_eight_hours'],
]) {
  test('planner preserves ' + label + ' without substituting a recommendation', async t => {
    const { sql, post, calls } = setup(t);
    migrate(sql);
    const result = await post('PLAN_MY_PARTY', { ...planner,
      selectedDurationMinutes: selected, durationChoice: choice, recommendedDurationMinutes: 120,
      quoteOutcome: 'instant-quote-eligible', quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() });
    assert.equal(result.status, 200);
    assert.equal(calls.length, 1);
    for (const key of ['duration_minutes', 'selected_duration_minutes', 'recommended_duration_minutes',
      'estimated_service_end_time', 'service_window_minutes', 'required_artist_count', 'system_estimated_total_cents']) {
      assert.equal(calls[0][key], null, key);
    }
    assert.equal(calls[0].duration_source, 'manual_review');
    assert.equal(calls[0].quote_classification, 'custom-quote-required');
    assert.ok(calls[0].manual_review_reasons.includes(reason));
    if (choice === 'over-8') assert.equal(calls[0].duration_source_label, 'More than 8 hours');
  });
}

for (const [label, overrides, artists, reviewReason] of [
  ['unknown attendance', { kidsCountBucket: 'not-sure', kidsCountActual: null }, null, 'child_count_unknown'],
  ['unknown attendance at 5.5 hours',
    { kidsCountBucket: 'not-sure', kidsCountActual: null, selectedDurationMinutes: 330 }, null, 'child_count_unknown'],
  ['legacy hourly request', { selectedDurationMinutes: 60 }, null, 'duration_below_minimum'],
  ['multiple full services', { services: ['face-painting', 'balloon-twisting'], kidsCountActual: 35 }, null],
  ['undecided services', { services: ['not-sure'] }, null],
  ['five hours', { selectedDurationMinutes: 300 }, 1],
  ['eight hours', { selectedDurationMinutes: 480 }, 1],
  ['ending at midnight', { selectedDurationMinutes: 480, eventTime: '16:00' }, 1],
  ['gems at exactly 90 minutes', { services: ['face-painting', 'face-gems'], kidsCountActual: 18 }, 1],
  ['one more child', { services: ['face-painting', 'face-gems'], kidsCountActual: 19 }, 2],
]) {
  test('custom quote preserves the full window for ' + label, async t => {
    const { sql, post, calls } = setup(t);
    migrate(sql);
    const payload = { ...planner, selectedDurationMinutes: 90, recommendedDurationMinutes: 120,
      quoteOutcome: 'custom-quote-required', ...overrides, quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() };
    const result = await post('PLAN_MY_PARTY', payload);
    assert.equal(result.status, 200);
    assert.equal(calls.length, 1);
    const notification = calls[0];
    const saved = JSON.parse(sql.prepare('SELECT canonical_payload_json FROM website_intake').get().canonical_payload_json);
    assert.equal(saved.serviceWindowMinutes, payload.selectedDurationMinutes);
    assert.equal(saved.requiredArtistCount, artists);
    assert.equal(notification.service_window_minutes, saved.serviceWindowMinutes);
    assert.equal(notification.required_artist_count, artists);
    if (label === 'ending at midnight') assert.equal(notification.estimated_service_end_time, null);
    assert.equal(notification.quote_classification, 'custom-quote-required');
    assert.equal(notification.system_estimated_total_cents, null);
    assert.equal(notification.system_retainer_cents, null);
    assert.equal(notification.manual_review_required, true);
    if (reviewReason) assert.ok(notification.manual_review_reasons.includes(reviewReason));
    if (artists === null || payload.selectedDurationMinutes > 240) {
      assert.equal(notification.recommended_duration_minutes, null);
    }
  });
}

test('contradictory and malformed time choices fail before persistence', async t => {
  const { sql, post, counts } = setup(t);
  migrate(sql);
  for (const [selected, choice] of [[90, 'undecided'], [null, 'other'], [481], [0], ['long'], [60.5], [30], [89], [95], [301]]) {
    const result = await post('PLAN_MY_PARTY', { ...planner, selectedDurationMinutes: selected,
      durationChoice: choice, quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() });
    assert.equal(result.status, 400);
  }
  assert.deepEqual(counts(), [0, 0, 0, 0]);
});

test('V1 Text requires a usable number even with email, before any receipt or delivery', async t => {
  const { sql, post, counts } = setup(t);
  migrate(sql);
  for (const phone of [undefined, '', ' ', '123', 'letters' + number]) {
    const result = await post('PLAN_MY_PARTY', { ...planner, preferredContactMethod: 'text',
      phone, quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() });
    assert.equal(result.status, 400);
  }
  assert.deepEqual(counts(), [0, 0, 0, 0]);
  const accepted = await post('PLAN_MY_PARTY', { ...planner, preferredContactMethod: 'text',
    phone: number, quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() });
  assert.ok(validReceipt(accepted.body));
  assert.deepEqual(counts(), [1, 3, 1, 1]);
});

test('the planner requires a phone only for Text or Call when an email is provided', () => {
  for (const preferredContactMethod of ['email', 'any', 'phone', 'text']) {
    const answers = { ...planner, preferredContactMethod };
    assert.equal(validateStep(8, { ...answers, phone: '' }).valid, ['email', 'any'].includes(preferredContactMethod));
    assert.equal(validateStep(8, { ...answers, phone: number }).valid, true);
  }
});

for (const [label, phone] of [['null', null], ['empty', ''], ['omitted', undefined], ['provided', number]]) {
  test('planner with email and phone ' + label + ' recovers from the 0007 key conflict exactly once', async t => {
    const { sql, post, counts, calls, failures } = setup(t);
    const payload = { ...planner, phone, quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() };
    const before = await post('PLAN_MY_PARTY', payload);
    assert.equal(before.status, 503);
    assert.equal(before.body.persisted, false);
    assert.deepEqual(failures, [[275, true]]); // SQLITE_CONSTRAINT_CHECK on the legacy key.
    assert.deepEqual(counts(), [0, 0, 0, 0]);

    migrate(sql);
    const first = await post('PLAN_MY_PARTY', payload);
    assert.equal(first.status, 200);
    assert.ok(validReceipt(first.body) && first.body.duplicate === false);
    const retry = await post('PLAN_MY_PARTY', payload);
    assert.equal(retry.status, 200);
    assert.ok(validReceipt(retry.body) && retry.body.duplicate && retry.body.leadId === first.body.leadId);
    assert.deepEqual(counts(), [1, 3, 1, 1]);
    assert.ok(calls[0].email === email && calls[0].phone === (phone || null));
    assert.equal(calls[0].preferred_contact_method, 'email');
    const saved = sql.prepare('SELECT lead_id, idempotency_key, customer_email, customer_phone FROM quote_requests').get();
    assert.ok(saved.lead_id === first.body.leadId && saved.customer_email === email);
    const intake = sql.prepare('SELECT idempotency_key FROM website_intake').get();
    assert.ok(/^request_[a-f0-9]{64}$/.test(intake.idempotency_key));
    assert.ok(saved.idempotency_key === 'qrq_' + intake.idempotency_key);
    assert.ok(saved.customer_phone === (phone || null));
    for (const { body } of [first, retry]) {
      assert.deepEqual([body.ownerNotificationSent, body.sheetWritten, body.crmPosted], [false, false, false]);
    }
  });
}

test('contact JSON with email bypasses the quote projection and preserves retries across migration', async t => {
  const { sql, post, counts, failures } = setup(t);
  const prior = { ...direct, phone: '', quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() };
  const before = await post('QUOTE_FORM', prior);
  assert.equal(before.status, 200);
  assert.ok(validReceipt(before.body) && !before.body.duplicate);
  assert.deepEqual(counts(), [1, 3, 0, 1]);
  migrate(sql);
  const retry = await post('QUOTE_FORM', prior);
  assert.equal(retry.status, 200);
  assert.ok(validReceipt(retry.body) && retry.body.duplicate && retry.body.leadId === before.body.leadId);
  for (const phone of ['', number]) {
    const fresh = await post('QUOTE_FORM', { ...direct, phone, quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID() });
    assert.equal(fresh.status, 200);
    assert.ok(validReceipt(fresh.body) && !fresh.body.duplicate);
  }
  assert.deepEqual(counts(), [3, 9, 0, 3]);
  assert.deepEqual(failures, []);
});
