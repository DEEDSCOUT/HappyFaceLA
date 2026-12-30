import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { evaluateOfflineConversionOutboxEvents } from '../../src/lib/quote-request/offline-conversion-outbox.ts';
import { consent, current, denied, endpoints, message, ordinary, origin, previous, setup, visit } from './protected-fixture.mjs';

// Replay the actual pre-cutover capture code from the pinned Git object. No
// DOM scripts or measurement host are installed. Only in-memory storage exists.
function oldPage(query) {
  const runtime = execFileSync('git', ['-c', 'core.autocrlf=false', 'show',
    'e677864b0fbe10904778dcce5ed0bfd74f5b031a:src/measurement/consent.js'], { encoding: 'utf8' });
  const memory = () => {
    const rows = new Map();
    return { getItem: k => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, v), removeItem: k => rows.delete(k) };
  };
  const localStorage = memory();
  localStorage.setItem('hfla_measurement_preference_v4', JSON.stringify({ at: Date.now() - 1000, consent }));
  const window = { localStorage, sessionStorage: memory(), location: new URL('/contact/?' + query, origin),
    clearTimeout() {}, setTimeout() {}, addEventListener() {}, history: { replaceState() {} } };
  const document = { cookie: '', getElementById: () => null, addEventListener() {} };
  runInNewContext(runtime, { window, document, URL }, { timeout: 2000 });
  return JSON.parse(JSON.stringify(window.hflaMeasure.snapshot()));
}
const query = 'gclid=TEST-Paid&utm_source=google&utm_medium=cpc&utm_campaign=Winter';
const stale = oldPage(query + '&utm_source%5Bfbclid%5D=TEST-Other');
test('the old page produces indistinguishable click fields for a competing and a clean visit', () => {
  const clean = oldPage(query);
  assert.equal(stale.latest.params.gclid, 'TEST-Paid');
  assert.deepEqual(stale.latest.params, clean.latest.params);
  assert.deepEqual(stale.first.params, clean.first.params);
  assert.equal(stale.attributionConflict, undefined);
  assert.deepEqual(stale.consent, consent);
});

const neutral = { type: previous, protectedMode: false };
const ambiguous = 'application/json; hfla-capture=2; hfla-capture=1';
const clicked = /TEST-(?:Paid|Other)|Winter|unproven-landing/i;
function accepted(receipt) {
  assert.equal(receipt.status, 200);
  assert.ok(receipt.received && receipt.persisted && !receipt.duplicate && receipt.ownerNotificationQueued);
}
function noGrant(receipt) {
  assert.equal(receipt.conversion_eligible, false);
  assert.equal(receipt.conversion_permit, undefined);
}
function withheld(f, receipt, choice, expected) {
  accepted(receipt);
  const state = f.verified();
  const saved = JSON.parse(state.receipts[0].canonical_payload_json);
  assert.ok(f.owners[0].notes.endsWith(expected));
  assert.equal(saved.notes, f.owners[0].notes);
  assert.deepEqual(saved.wave4.consent, choice);
  noGrant(receipt);
  assert.equal(saved.sourceConfidence, 'manual_review');
  assert.equal(f.owners[0].source_confidence, 'manual_review');
  assert.equal(state.permits.length + state.capture.length + state.inserts.length, 0);
  assert.deepEqual(saved.wave4, { consent: choice, first: null, latest: null });
  for (const key of ['gclid', 'gbraid', 'wbraid', 'firstGclid', 'submitGclid', 'utmSource', 'utmMedium',
    'utmCampaign', 'firstUtmCampaign', 'submitUtmCampaign', 'landingPage', 'firstLandingPage', 'submitLandingPage']) {
    assert.equal(saved[key], null, key);
  }
  assert.ok(evaluateOfflineConversionOutboxEvents(saved, { qualifiedStatus: 'qualified', quoteSentStatus: 'sent',
    bookedStatus: 'booked', bookedRevenueCents: 50000 }).every(stage => !stage.eligible));
  for (const surface of [state, f.owners, f.deliveries, f.logs, receipt]) {
    assert.ok(!clicked.test(JSON.stringify(surface)), 'Unexpected optional evidence');
  }
}

for (const route of endpoints) for (const version of [1, 2]) {
  const name = route + ' V' + version;
  for (const [reason, type, wave4] of [
    ['ambiguous old visit', previous, stale],
    ['old grant without a touch', previous, { consent, first: null, latest: null }],
    ['old partial choice', previous, visit({ ...consent, ad_storage: 'denied' })],
    ['old refusal', previous, visit(denied)],
    ['unknown capture version', 'application/json; hfla-capture=3', stale],
    ['competing version parameters', ambiguous, stale],
    ['combined media types', current + ', ' + previous, stale],
    ['header substring', 'application/json; x-hfla-capture=2', stale],
  ]) {
    test(name + ' keeps intake and withholds unproven evidence, ' + reason, async t => {
      const f = setup(t, route, version);
      const key = ordinary();
      const receipt = await f.send(key, { wave4, landing_page: '/unproven-landing/',
        first_landing_page: '/unproven-landing/', submit_landing_page: '/unproven-landing/' }, { type });
      withheld(f, receipt, wave4.consent, message);
      const before = f.state();
      const retry = await f.send(key, { wave4: visit() });
      assert.ok(retry.duplicate && retry.lead_id === receipt.lead_id);
      noGrant(retry);
      assert.deepEqual(f.verified(), before);
    });
  }
  test(name + ' uses the original evidence to redact copies before dropping old touches', async t => {
    const f = setup(t, route, version);
    const notes = message + ' TEST-Paid';
    const receipt = await f.send(ordinary(), { wave4: stale,
      ...(version === 1 && route === '/api/lead' ? { message: notes } : { specialRequests: notes }) }, { type: previous });
    withheld(f, receipt, consent, message + ' [redacted]');
  });

  for (const [reason, wave4, headers] of [
    ['no preference', undefined, {}], ['refused tracking', visit(denied), {}],
    ['global privacy control', visit(), { 'sec-gpc': '1' }],
    ['existing conflict', { ...visit(), attributionConflict: true }, {}],
  ]) {
    test(name + ' version alone cannot authorize measurement, ' + reason, async t => {
      const f = setup(t, route, version);
      const receipt = await f.send(ordinary(), { wave4 }, { headers });
      accepted(receipt);
      noGrant(receipt);
      const state = f.verified();
      assert.equal(state.permits.length, 0);
      assert.ok(!JSON.stringify(state).includes('TEST-Paid'));
      if (reason !== 'existing conflict') assert.equal(state.capture.length + state.inserts.length, 0);
    });
  }

  for (const [mode, options] of [['neutral', neutral], ['protected', { type: current }]]) {
    test(name + ' valid ' + mode + ' submission and one-time claim', async t => {
      const f = setup(t, route, version);
      const receipt = await f.send(ordinary(), { wave4: visit() }, options);
      accepted(receipt);
      assert.ok(receipt.conversion_eligible && receipt.conversion_permit);
      const state = f.verified();
      assert.equal(state.permits.length, 1);
      assert.equal(state.capture.length, 1);
      assert.equal(state.capture[0].gclid, 'TEST-Paid');
      assert.equal(JSON.parse(state.receipts[0].canonical_payload_json).sourceConfidence, 'gclid');
      assert.ok(!JSON.stringify([f.owners, f.deliveries, f.logs]).includes('TEST-Paid'));
      const withdrawn = await f.redeem(receipt, { ...options, headers: { 'sec-gpc': '1' } });
      assert.equal(withdrawn.accepted, false);
      assert.deepEqual(f.state(), state);
      const claims = await Promise.all([f.redeem(receipt, options), f.redeem(receipt, options)]);
      assert.equal(claims.filter(claim => claim.accepted).length, 1);
      assert.equal((await f.redeem(receipt, options)).accepted, false);
      assert.equal(f.verified().permits[0].permit_sha256, null);
    });
  }

  for (const [reason, original, later] of [
    ['old permit, old header', neutral, { type: previous }],
    ['old permit, new header', neutral, { type: current }],
    ['new permit, old header', { type: current }, { type: previous }],
    ['new permit, conflicting versions', { type: current }, { type: ambiguous }],
    ['new permit, rollback', { type: current }, neutral],
  ]) {
    test(name + ' incompatible claim cannot consume or expose a pending permit, ' + reason, async t => {
      const f = setup(t, route, version);
      const receipt = await f.send(ordinary(), { wave4: visit() }, original);
      accepted(receipt);
      assert.ok(receipt.conversion_permit);
      const before = f.verified();
      const refused = await f.redeem(receipt, later);
      assert.equal(refused.accepted, false);
      assert.equal(refused.lead_id, undefined);
      assert.deepEqual(f.verified(), before);
    });
  }
}
