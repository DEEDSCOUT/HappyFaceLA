// Offline only. A consented web event is not evidence of paid attribution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { site } from '../wave4-browser-fixture.mjs';
import { measurementBuild } from '../../src/measurement/destination.mjs';

const scripts = ['google-transport.js', 'consent.js'].map(file =>
  readFileSync(new URL('../../src/measurement/' + file, import.meta.url), 'utf8')).join('\n');
const preview = measurementBuild({ HFLA_CPF_PREVIEW_ORIGIN: 'https://hfla-staging-preview.pages.dev' });
const campaignId = 'TEST-campaign';
const auto = '&gad_source=1&gad_campaignid=' + campaignId;
const paid = 'utm_source=google&utm_medium=cpc';
const equal = 'gclid=TEST-ClickA&gbraid=TEST-ClickA';
const mixed = 'gclid=TEST-ClickA&wbraid=TEST-BraidB&' + paid;
const distinct = 'gclid=TEST-ClickA&gbraid=TEST-BraidB';

// Inspect the true config path without loading a remote script or making a claim.
// The basic site fixture records first-party signals but has no campaign sink.
function configuration(query) {
  const location = new URL('https://abcdfabc.hfla-staging-preview.pages.dev/plan-my-party/?' + query);
  const { localStorage, sessionStorage } = site();
  const commands = [], handlers = {};
  const navigator = {};
  const window = { location, navigator, localStorage, sessionStorage,
    addEventListener() {}, setTimeout: () => 1, clearTimeout() {} };
  Object.defineProperty(window, 'hflaGoogleCapture', {
    value: Object.freeze((...args) => { commands.push(args); return true; }),
  });
  const panel = { querySelector: key => ({ addEventListener: (_, fn) => { handlers[key] = fn; } }) };
  const document = {
    currentScript: { dataset: { ...preview, cpfMode: preview.mode, pagePath: location.pathname, campaignId } },
    cookie: '', getElementById: key => key === 'hfla-choice' ? panel : null,
    querySelector: () => null, addEventListener(type, fn) { handlers[type] = fn; },
  };
  runInNewContext(scripts, { ...window, window, document, URL });
  handlers.DOMContentLoaded();
  handlers['[data-accept]']();
  assert.doesNotMatch(JSON.stringify(commands), /TEST-ClickA|TEST-BraidB/);
  return commands.filter(row => row[0] === 'config').map(row => row[2]);
}

function observation(query) {
  const browser = site();
  const page = browser.open('/plan-my-party/?' + query);
  page.accept();
  page.m.planner('hfla_planner_step', { planner_step: 2, planner_steps: 4, viewport_group: 'mobile' });
  const flags = browser.calls().filter(row => row.name === 'hfla_planner_step').map(row => row.click_evidence);
  const snapshot = page.m.snapshot();
  const params = [snapshot.first, snapshot.latest].map(touch => touch?.params || {});
  return {
    flags,
    clicks: params.some(p => !!(p.gclid || p.gbraid || p.wbraid)),
    paidTouch: params.some(p => p.utm_source === 'google' && p.utm_medium === 'cpc'),
    campaign: configuration(query).some(p => p.campaign_source === 'google' || p.campaign_medium === 'cpc'),
  };
}

for (const [name, query] of [
  ['a single value cannot supply both GCLID and GBRAID', equal + auto],
  ['GCLID with WBRAID cannot retain Google paid attribution via UTMs', mixed],
]) {
  test(name, () => {
    const actual = observation(query);
    // Suppression is acceptable. If a web-only signal remains, it must be unknown.
    assert.deepEqual({ ...actual, flags: actual.flags.filter(value => value !== 'unknown') },
      { flags: [], clicks: false, paidTouch: false, campaign: false });
  });
}

test('a distinct supported pair retains its consented marker and approved session campaign', () => {
  assert.deepEqual(observation(distinct + auto),
    { flags: ['google_marker'], clicks: true, paidTouch: false, campaign: true });
});

test('uncontested paid UTMs remain labels without inventing a click', () => {
  assert.deepEqual(observation(paid),
    { flags: ['unknown'], clicks: false, paidTouch: true, campaign: true });
});
