import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import { measurementBuild } from '../../src/measurement/destination.mjs';

const binding = { HFLA_CPF_PRODUCTION_GOOGLE: 'approved', CF_PAGES: '1' };

test('the public campaign is independently confirmed and never activated for previews',()=>{
  const confirmation=JSON.parse(readFileSync(new URL(
    '../../artifacts/google_ads_launch_confirmation_live_2026-05-31.json',import.meta.url),'utf8'));
  const production=measurementBuild({...binding,CF_PAGES_BRANCH:'main'});
  assert.equal(confirmation.campaign_name,'HFL | Search | Birthday Party LA');
  assert.equal(production.campaignId,confirmation.campaign_id);
  assert.match(production.campaignId,/^\d+$/);
  assert.equal(measurementBuild({...binding,CF_PAGES_BRANCH:'draft'}).campaignId,undefined);
  assert.equal(measurementBuild({}).campaignId,undefined);
});

test('the approved main build keeps its production destination', () => {
  const build = measurementBuild({ ...binding, CF_PAGES_BRANCH: 'main' });
  assert.equal(build.mode, 'production');
  assert.ok(build.script && build.queue && build.collector);
});

for (const [label, metadata] of [
  ['a branch preview', { CF_PAGES_BRANCH: 'event-platform/test' }],
  ['incomplete Pages metadata', {}],
]) {
  test(label + ' suppresses a copied production binding', () => {
    const build = measurementBuild({ ...binding, ...metadata });
    assert.equal(build.mode, 'off');
    assert.deepEqual([build.script, build.queue, build.collector], [undefined, undefined, undefined]);
  });
}
