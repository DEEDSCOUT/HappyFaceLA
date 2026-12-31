import { test } from 'node:test';
import assert from 'node:assert/strict';
import { granted, site } from '../wave4-browser-fixture.mjs';

const id = 'lead_' + 'c'.repeat(28);
const result = Object.freeze({ok:true,received:true,persisted:true,duplicate:false,
  lead_id:id,leadId:id,website_lead_id:id,conversion_eligible:true,conversion_permit:crypto.randomUUID()});
const pref = 'hfla_measurement_preference_v4';
for (const method of ['storage', 'pageshow', 'pending notification']) {
  test('missed withdrawal and re-grant in one clock tick: ' + method, async () => {
    const browser = site();
    const active = browser.open('/?gclid=TEST-FORGOTTEN');
    active.accept();
    const sleeping = browser.open('/plan-my-party/');
    const before = sleeping.m.snapshot();
    assert.equal(before.latest.params.gclid, 'TEST-FORGOTTEN');
    active.reject();
    active.accept();
    if (method === 'pageshow') sleeping.listener.pageshow({persisted:true});
    if (method === 'storage') sleeping.listener.storage({key:pref});
    assert.equal(sleeping.m.event('phone_click'), false);
    assert.equal(sleeping.m.snapshot().latest, null);
    assert.equal(await sleeping.m.finish('PLAN_MY_PARTY', result, 'hfla_quote_submit', before), false);
    assert.doesNotMatch(JSON.stringify([...browser.localStorage.rows]), /TEST-FORGOTTEN/);
  });
}

test('re-confirming the same choices does not discard a valid pending claim', async () => {
  const pending = Promise.withResolvers();
  const browser = site(undefined, () => pending.promise);
  const tab = browser.open('/?gclid=TEST-ELIGIBLE');
  tab.accept();
  const call = tab.m.finish('PLAN_MY_PARTY', result, 'hfla_quote_submit', tab.m.snapshot());
  browser.advance(100);
  tab.accept();
  tab.listener.pageshow({persisted:true});
  pending.resolve(Response.json(granted(id)));
  assert.equal(await call, true);
  assert.equal(browser.calls().filter(row => row.name === 'hfla_quote_submit').length, 1);
});

test('a pre-existing v4 consent record still supports a fresh submission', async () => {
  const browser = site();
  const tab = browser.open('/');
  tab.accept();
  const {at, consent} = JSON.parse(browser.localStorage.getItem(pref));
  browser.localStorage.setItem(pref, JSON.stringify({at, consent}));
  const form = browser.open('/contact/?gclid=TEST-RECENT');
  assert(await form.m.finish('QUOTE_FORM', result, 'generate_lead', form.m.snapshot()));
  assert.equal(browser.calls().at(-1).click_evidence, 'google_marker');
});
