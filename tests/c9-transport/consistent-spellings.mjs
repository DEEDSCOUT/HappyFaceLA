// Run the approved adapter with an inert script element and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { asJson, flags, origin, site } from '../wave4-browser-fixture.mjs';
import { explicitChoicePolicy } from './measurement-policy-fixture.mjs';
import { measurementBuild } from '../../src/measurement/destination.mjs';
import { buildOutcomeMeasurementBrowserPayload } from '../../src/lib/outcome-measurement/browser-route.ts';

const inline = ['google-transport.js', 'consent.js'].map(name =>
  readFileSync(new URL('../../src/measurement/' + name, import.meta.url), 'utf8')).join('\n');
const active = measurementBuild({ HFLA_CPF_PRODUCTION_GOOGLE: 'approved' });
const key = 'hfla_evidence_v4';
const paid = { utm_source: 'Google', utm_medium: 'cpc', utm_campaign: 'Spring' };
const padded = { ...paid, utm_source: 'Google ', utm_medium: 'cpc ' };
const control = { ...paid, gclid: 'TEST-Current' };
const touch = (params, at) => ({ params, at });

function visit(fields, stored) {
  const { localStorage, sessionStorage } = site();
  const location = new URL('/contact/?' + new URLSearchParams({ service: 'painting', ...fields }), origin);
  localStorage.setItem('hfla_measurement_preference_v4', JSON.stringify({ at: Date.now(), consent: flags('granted') }));
  if (stored) localStorage.setItem(key, JSON.stringify(stored));
  const scripts = [];
  const history = { state: null, replaceState(state, _, url) {
    this.state = state;
    if (url) location.href = new URL(url, location).href;
  } };
  const window = { location, history, navigator: {}, localStorage, sessionStorage, fetch: explicitChoicePolicy,
    addEventListener() {}, clearTimeout() {}, setTimeout: () => 1 };
  const document = { currentScript: { dataset: { ...active, cpfMode: active.mode, pagePath: location.pathname } },
    defaultView: window, cookie: '', addEventListener() {}, getElementById: () => null,
    createElement: () => ({ remove() {} }), head: { appendChild(script) { scripts.push(script); } } };
  runInNewContext(inline, { ...window, window, document, URL }, { microtaskMode: 'afterEvaluate' });
  for (const node of scripts) node.onload({ target: node, isTrusted: true });
  const queue = window[active.queue] ?? [];
  const wave4 = window.hflaMeasure.snapshot();
  const wire = buildOutcomeMeasurementBrowserPayload({ routeId: 'QUOTE_FORM', basePayload: { wave4 } });
  assert.equal(location.searchParams.get('service'), 'painting');
  return { scripts, queue, cfg: queue.find(row => row[0] === 'config')?.[2], wire, wave4,
    saved: JSON.parse(localStorage.getItem(key)) };
}

for (const [name, fields] of [
  ['incompatible IDs', { ...padded, gclid: 'TEST-Current', wbraid: 'TEST-Other' }],
  ['platform conflict', { ...padded, utm_source_platform: 'Other' }],
  ['duplicate identity', { ...padded, gclid: 'TEST-Other', gbraid: 'TEST-Other' }],
]) {
  test(name + ' cannot retain a paid channel after whitespace normalization', () => {
    const page = visit(fields);
    for (const observed of [page, visit({}, page.saved)]) {
      assert.equal(observed.wire.wave4.attributionConflict, true);
      assert.equal(observed.cfg?.campaign_source, undefined);
      assert.equal(observed.cfg?.campaign_medium, undefined);
      assert.equal(observed.wave4.latest.params.utm_campaign, 'Spring');
      assert.equal(observed.wave4.latest.params.utm_source, undefined);
      assert.equal(observed.wave4.latest.params.utm_medium, undefined);
    }
  });
}

const padding = [['plain', ' '], ['encoded', '%20'], ['double encoded', '%2520'],
  ['tab', '%09'], ['encoded plus', '%2B']];
for (const field of ['gclid', 'utm_source[fbclid]', 'utmSourceFBCLID']) {
  for (const [name, pad] of padding) {
    test(field + ' cannot copy a marker with ' + name + ' padding', () => {
      const fields = { [field]: pad + 'TEST-Other' + pad, utm_campaign: 'Spring_TEST-Other', utm_content: 'hero' };
      const at = Date.now() - 50;
      for (const page of [visit(fields), visit({}, { first: touch(fields, at), latest: touch(fields, at) })]) {
        assert.equal(page.wire.wave4.attributionConflict, true);
        assert.deepEqual(asJson(page.wave4.latest.params), { utm_content: 'hero' });
        assert.doesNotMatch(JSON.stringify([page.queue, page.wire, page.saved]), /TEST-Other/i);
        assert.doesNotMatch(JSON.stringify(visit({}, page.saved).wave4), /TEST-Other/i);
      }
    });
  }
}

for (const [name, first, latest, offset] of [
  ['disagreeing identities', control, { ...paid, gclid: 'TEST-Other' }, 0],
  ['split family', control, { ...paid, gbraid: 'TEST-Other' }, 0],
  ['conflicting first platform', { ...control, utm_source_platform: 'Other' }, control, 0],
  ['inverted time', control, { ...paid, gclid: 'TEST-Other' }, 20],
]) {
  test('saved disagreement is never promoted to a clean visit / ' + name, () => {
    const at = Date.now() - 100;
    const page = visit({}, { first: touch(first, at + offset), latest: touch(latest, at) });
    for (const observed of [page, visit({}, page.saved)]) {
      assert.equal(observed.wire.wave4.attributionConflict, true);
      assert.doesNotMatch(JSON.stringify([observed.wire, observed.saved]), /TEST-Other|TEST-Current/);
      assert.equal(observed.cfg?.campaign_source, undefined);
      assert.equal(observed.cfg?.campaign_medium, undefined);
    }
  });
}

test('address echoes of trimmed markers stop the loader before and after storage', () => {
  const visible = { filter: 'TEST-Other' };
  for (const [, pad] of padding) {
    const fields = { gclid: pad + 'TEST-Other' + pad };
    for (const page of [visit({ ...fields, ...visible }), visit(visible, { latest: touch(fields, Date.now() - 10) })]) {
      assert.equal(page.scripts.length, 0);
      assert.equal(page.queue.length, 0);
    }
  }
});

test('distinct visits retain approved campaign config and individual clicks in their own touch', () => {
  const at = Date.now() - 100;
  const next = { ...paid, gbraid: 'TEST-Other' };
  const page = visit({}, { first: touch(control, at - 20), latest: touch(next, at) });
  assert.deepEqual(asJson(page.wave4.first.params), control);
  assert.deepEqual(asJson(page.wave4.latest.params), next);
  assert.equal(page.wire.wave4.attributionConflict, undefined);
  assert.equal(page.cfg.campaign_source, 'Google');
  assert.equal(page.cfg.campaign_medium, 'cpc');
  assert.doesNotMatch(JSON.stringify(page.queue), /TEST-Other|TEST-Current/);
});
