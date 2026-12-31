// Exercise actual browser sanitization and serialization without a network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asJson, day, site } from '../wave4-browser-fixture.mjs';
import { buildOutcomeMeasurementBrowserPayload, OUTCOME_MEASUREMENT_BROWSER_ROUTES }
  from '../../src/lib/outcome-measurement/browser-route.ts';

const storage = 'hfla_evidence_v4';
const tagged = 'utm_source=Google&utm_medium=PAID_SEARCH&utm_source_platform=Google+Ads';
const campaign = 'utm_campaign=Winter';
const step = { planner_steps: 4, planner_step: 2, viewport_group: 'mobile' };
function assertVeto(page, expected) {
  const snapshot = page.m.snapshot();
  assert.equal(snapshot.attributionConflict, true);
  assert.deepEqual(asJson(snapshot.latest?.params ?? null), expected);
  assert(page.m.planner('hfla_planner_step', step));
  assert.equal(page.queue.at(-1).signal.click_evidence, 'unknown');
  for (const { id } of OUTCOME_MEASUREMENT_BROWSER_ROUTES) {
    const payload = buildOutcomeMeasurementBrowserPayload({
      routeId: id, basePayload: { wave4: snapshot, inquiryType: 'quote' },
    });
    assert.equal(payload.inquiryType, 'quote');
    assert.equal(payload.wave4.attributionConflict, true);
    assert.deepEqual(payload.wave4.latest?.params ?? null, expected);
    assert.doesNotMatch(JSON.stringify(payload), /TEST-Current|TEST-Companion/);
  }
}

for (const [name, markers] of [
  ['one token in two families', 'gclid=TEST-Current&gbraid=TEST-%43urrent'],
  ['incompatible braid', 'wbraid=TEST-Current&gbraid=TEST-Companion'],
  ['incompatible click', 'wbraid=TEST-Current&gclid=TEST-Companion'],
  ['duplicate click', 'gclid=TEST-Current&gclid=TEST-Companion'],
  ['malformed companion', 'gclid=TEST-Current&wbraid='],
  ['competing network', 'gclid=TEST-Current&fbclid=TEST-Companion'],
  ['encoded selector', 'gclid=TEST-Current&filters%255Bgbraid%255D=TEST-Companion'],
  ['placeholder', 'gclid=placeholder'],
  ['short identifier', 'gbraid=TEST-A'],
]) {
  test(name + ' cannot fall through to a paid campaign on navigation', () => {
    for (const query of [markers + '&' + tagged, tagged + '&' + markers]) {
      const browser = site();
      const page = browser.open('/?service=painting&' + query + '&' + campaign);
      page.accept();
      assert.equal(page.url, '/?service=painting');
      assertVeto(page, { utm_campaign: 'Winter' });
      assertVeto(browser.open('/contact/'), { utm_campaign: 'Winter' });
      assert.doesNotMatch(browser.localStorage.getItem(storage), /TEST-Current|TEST-Companion/);
    }
  });
}

test('a structured channel conflict preserves independent labels without restoring paid eligibility', () => {
  const browser = site();
  const page = browser.open('/?gclid=TEST-Current&' + tagged + '&utm_source_platform[fbclid]=reddit');
  page.accept();
  assertVeto(page, { utm_source: 'Google', utm_medium: 'PAID_SEARCH' });
  assertVeto(browser.open('/contact/'), { utm_source: 'Google', utm_medium: 'PAID_SEARCH' });
});

test('custom channel labels remain usable without a competing Google click', () => {
  const page = site().open('/?gclid=TEST-Current&utm_source=Partner&utm_medium=Newsletter');
  page.accept();
  assertVeto(page, { utm_source: 'Partner', utm_medium: 'Newsletter' });
});

test('a previously saved same-token pair cannot be reclassified on a clean page', () => {
  const browser = site();
  const landing = browser.open('/?gclid=TEST-Current&' + tagged + '&' + campaign);
  landing.accept();
  const saved = JSON.parse(browser.localStorage.getItem(storage));
  for (const touch of [saved.first, saved.latest]) touch.params.gbraid = touch.params.gclid;
  browser.localStorage.setItem(storage, JSON.stringify(saved));
  assertVeto(browser.open('/contact/'), { utm_campaign: 'Winter' });
  assertVeto(browser.open('/plan-my-party/'), { utm_campaign: 'Winter' });
});

test('a previous click cannot replace an ambiguous entry without any surviving labels', () => {
  const browser = site();
  browser.open('/?gclid=TEST-Prior').accept();
  browser.advance(20);
  const page = browser.open('/?gclid=TEST-Current&gbraid=TEST-Current');
  assertVeto(page, null);
  assert.equal(page.m.snapshot().first, null);
  assertVeto(browser.open('/contact/'), null);
  browser.advance(30 * day);
  assert.equal(browser.open('/contact/').m.snapshot().attributionConflict, undefined);
});

test('withdrawal and re-grant discard both the veto and original evidence', () => {
  const browser = site();
  const page = browser.open('/?gclid=TEST-Current&wbraid=TEST-Companion&' + tagged);
  page.accept();
  assertVeto(page, null);
  const prior = page.m.snapshot();
  page.reject();
  page.accept();
  assert.equal(page.m.currentSubmission(prior), false);
  assert.equal(browser.localStorage.getItem(storage), null);
  assert.equal(page.m.snapshot().attributionConflict, undefined);
  assert.equal(page.m.snapshot().latest, null);
});

test('a distinct fresh campaign can supersede a quarantined visit', () => {
  const browser = site();
  browser.open('/?gclid=TEST-Current&wbraid=TEST-Companion&' + campaign).accept();
  browser.advance(12);
  const page = browser.open('/?gclid=TEST-Fresh&gbraid=TEST-NewBraid&' + tagged);
  const snapshot = page.m.snapshot();
  assert.equal(snapshot.attributionConflict, undefined);
  assert.deepEqual(asJson(snapshot.first.params), { utm_campaign: 'Winter' });
  assert.equal(snapshot.latest.params.gclid, 'TEST-Fresh');
  assert.equal(snapshot.latest.params.gbraid, 'TEST-NewBraid');
  assert(page.m.planner('hfla_planner_step', step));
  assert.equal(page.queue.at(-1).signal.click_evidence, 'google_marker');
});

test('ordinary labels without a click do not cause a veto', () => {
  for (const query of [tagged, 'utm_source=Partner&utm_medium=Newsletter']) {
    const page = site().open('/?' + query);
    page.accept();
    assert.equal(page.m.snapshot().attributionConflict, undefined);
    assert.deepEqual(asJson(page.m.snapshot().latest.params), Object.fromEntries(new URLSearchParams(query)));
  }
});
