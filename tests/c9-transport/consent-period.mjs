import { test } from 'node:test';
import assert from 'node:assert/strict';
import { granted, site } from '../wave4-browser-fixture.mjs';

const route = 'PLAN_MY_PARTY';
const event = 'hfla_quote_submit';
const planner = { planner_steps: 4, planner_step: 2, viewport_group: 'mobile' };
const id = 'lead_' + 'a'.repeat(28);
const receipt = Object.freeze({
  ok: true, received: true, persisted: true, duplicate: false,
  lead_id: id, leadId: id, website_lead_id: id,
  conversion_eligible: true, conversion_permit: crypto.randomUUID(),
});

for (const [keys, expected] of [
  [[], 'unknown'],
  [['gclid'], 'google_marker'],
  [['gbraid'], 'google_marker'],
  [['wbraid'], 'google_marker'],
  [['gclid', 'gbraid'], 'google_marker'],
  [['gclid', 'wbraid'], 'unknown'],
  [['gbraid', 'wbraid'], 'unknown'],
  [['gclid', 'gbraid', 'wbraid'], 'unknown'],
]) {
  test('planner and claim classify the same touch: ' + (keys.join('+') || 'direct'), async () => {
    const query = new URLSearchParams(keys.map(key => [key, 'TEST-' + key]));
    const browser = site();
    const page = browser.open('/plan-my-party/?' + query);
    page.accept();
    const wave4 = page.m.snapshot();
    assert(page.m.planner('hfla_planner_step', planner));
    // An issued web permit authorizes a web signal only. Click credit is independent.
    assert(await page.m.finish(route, receipt, event, wave4));
    const signals = browser.calls().filter(row => row.name !== 'page_view');
    assert.deepEqual(signals.map(row => row.click_evidence), [expected, expected]);
    assert.doesNotMatch(JSON.stringify(signals), /TEST-|conversion_permit/);
  });
}

test('a different touch arriving during a claim cannot promote the submitted evidence', async () => {
  const pending = Promise.withResolvers();
  const browser = site(undefined, () => pending.promise);
  const page = browser.open('/plan-my-party/?gclid=TEST-A&wbraid=TEST-B');
  page.accept();
  const claim = page.m.finish(route, receipt, event, page.m.snapshot());
  browser.open('/?gclid=TEST-OTHER');
  page.listener.storage({key: 'hfla_evidence_v4'});
  pending.resolve(Response.json(granted(id)));
  assert(await claim);
  assert.equal(browser.calls().find(row => row.name === event).click_evidence, 'unknown');
});

test('a consent change during the intake POST invalidates its snapshot before any claim', async () => {
  let claims = 0;
  const browser = site(undefined, () => { claims++; return Response.json(granted(id)); });
  const page = browser.open('/plan-my-party/?gclid=TEST-EARLIER');
  page.accept();
  const old = page.m.snapshot();
  page.reject();
  page.accept();
  assert.equal(await page.m.finish(route, receipt, event, old), false);
  assert.equal(await page.m.finish(route, receipt, event), false);
  assert.equal(claims, 0);
  assert.equal(page.m.snapshot().latest, null);
  assert.equal(page.m.snapshot().first, null);
});

test('a pending claim cannot dispatch or replay across withdrawal and re-grant', async () => {
  const pending = Promise.withResolvers();
  const requests = [];
  const browser = site(undefined, (_, options) => { requests.push(options); return pending.promise; });
  const page = browser.open('/plan-my-party/?gclid=TEST-EARLIER');
  page.accept();
  const old = page.m.snapshot();
  const attempt = page.m.finish(route, receipt, event, old);
  assert.equal(requests.length, 1);
  page.reject();
  page.accept();
  assert(requests[0].signal.aborted);
  pending.resolve(Response.json(granted(id)));
  assert.equal(await attempt, false);
  assert.equal(await page.m.finish(route, receipt, event, old), false);
  assert.equal(requests.length, 1);
  assert(!browser.calls().some(row => row.name === event));
});
