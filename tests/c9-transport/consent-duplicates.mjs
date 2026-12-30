import assert from 'node:assert/strict';
import { test } from 'node:test';
import { site } from '../wave4-browser-fixture.mjs';

const id = 'lead_' + 'd'.repeat(28);
const result = {ok:true,received:true,persisted:true,duplicate:false,conversion_eligible:true,
  lead_id:id,leadId:id,website_lead_id:id,conversion_permit:crypto.randomUUID()};
const planner = { planner_steps:4, planner_step:2, viewport_group:'mobile' };

for (const [label, query] of Object.entries({
  'duplicate wbraid': 'gclid=TEST-A&wbraid=TEST-B&wbraid=TEST-C',
  'duplicate gclid': 'gclid=TEST-A&gclid=TEST-B&wbraid=TEST-C',
  'duplicate gbraid': 'gbraid=TEST-A&gbraid=TEST-B&wbraid=TEST-C',
  'only duplicates': 'gclid=TEST-A&gclid=TEST-B',
  'mixed valid and malformed': 'gclid=TEST-A&wbraid=',
  'supported pair with a repeated member': 'gclid=TEST-A&gbraid=TEST-B&gbraid=TEST-B',
})) {
  for (const prior of [false,true]) {
    test(label + (prior ? ' after a previous marker' : ' on entry'), async () => {
      const browser = site();
      if (prior) browser.open('/?gclid=TEST-OLDER').accept();
      const page = browser.open('/plan-my-party/?' + query);
      if (!prior) page.accept();
      const snapshot = page.m.snapshot();
      assert(page.m.planner('hfla_planner_step', planner));
      assert(await page.m.finish('PLAN_MY_PARTY', result, 'hfla_quote_submit', snapshot));
      const signals = browser.calls().filter(row => row.click_evidence);
      assert.deepEqual(signals.map(row => row.click_evidence), ['unknown','unknown']);
      assert.doesNotMatch(JSON.stringify(snapshot.latest), /TEST-OLDER/);
      assert.doesNotMatch(JSON.stringify(signals), /TEST-|conversion_permit/);
    });
  }
}
