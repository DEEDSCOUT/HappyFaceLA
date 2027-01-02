// Run the real inline programs with a single controlled clock. Script insertion
// is observed in memory, with no document loader or outgoing requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { measurementBuild } from '../../src/measurement/destination.mjs';
import { asJson, flags, origin, site } from '../wave4-browser-fixture.mjs';
import { explicitChoicePolicy } from '../c9-transport/measurement-policy-fixture.mjs';

const source = ['google-transport.js', 'consent.js'].map(file =>
  readFileSync(new URL('../../src/measurement/' + file, import.meta.url), 'utf8')).join('\n');
const build = measurementBuild({ HFLA_CPF_PRODUCTION_GOOGLE: 'approved' });
const preference = 'hfla_measurement_preference_v4', evidence = 'hfla_evidence_v4';
const tick = Date.UTC(2026, 11, 30, 12);
const contact = '/contact/', planner = '/plan-my-party/';
const incoming = '?gclid=TEST-Next&service=painting';
const echo = '#%54EST-CURRENT%CC%87';
const touch = (params, at = tick) => ({ at, params });
const ambiguous = { latest: touch({ gclid: 'TEST-Current', utm_source: 'reddit' }), latestPath: contact };
const clean = { latest: touch({ gclid: 'TEST-Current', utm_source: 'google' }), latestPath: contact };

function browser(protectedCapture, pair, consent = flags('granted')) {
  const { localStorage, sessionStorage } = site();
  const choice = { at: tick - 100, period: 1, generation: '00000000-0000-4000-8000-000000000001' };
  localStorage.setItem(preference, JSON.stringify({ ...choice, consent }));
  // Profile 2 requires both slots, even when no separate first touch was supplied.
  const record = protectedCapture ? { ...choice, version: 2, pair: { first: null, ...pair } } : pair;
  localStorage.setItem(evidence, JSON.stringify(record));

  return function open(url, elapsed = 0) {
    const location = new URL(url, origin), scripts = [], events = {};
    const history = { state: null, replaceState(state, _, next) {
      this.state = state;
      if (next) location.href = new URL(next, location).href;
    } };
    const window = { location, history, localStorage, sessionStorage, fetch: explicitChoicePolicy, navigator: {},
      addEventListener() {}, clearTimeout() {}, setTimeout: () => 1 };
    const dataset = { ...build, cpfMode: build.mode, pagePath: location.pathname,
      ...(protectedCapture ? { captureProfile: '2' } : {}) };
    const document = { currentScript: { dataset }, defaultView: window, cookie: '',
      getElementById: () => null, addEventListener(name, fn) { events[name] = fn; },
      createElement: () => ({ remove() {} }), head: { appendChild(node) { scripts.push(node); } } };
    runInNewContext(source, { ...window, window, document, URL, AbortController, Response,
      Date: class extends Date { static now() { return tick + elapsed; } } }, { microtaskMode: 'afterEvaluate' });
    events.DOMContentLoaded();
    const m = window.hflaMeasure;
    return { snapshot: asJson(m.snapshot()), paths: asJson(m.landingPaths()),
      saved: localStorage.getItem(evidence), scripts: scripts.length, location };
  };
}

for (const protectedCapture of [false, true]) {
  const mode = protectedCapture ? 'protected' : 'legacy';
  for (const elapsed of [0, 1]) {
    test(mode + ' fresh click after a discarded marker at +' + elapsed + 'ms', () => {
      const open = browser(protectedCapture, ambiguous);
      const page = open(planner + incoming + echo, elapsed);
      assert.equal(page.scripts, 0);
      assert.equal(page.location.search, '?service=painting');
      assert.doesNotMatch(page.saved, /TEST-Current/i);
      const current = touch({ gclid: 'TEST-Next' }, tick + elapsed);
      assert.deepEqual(page.snapshot.latest, current);
      assert.deepEqual(page.snapshot.first, elapsed ? touch({ utm_source: 'reddit' }) : current);
      assert.equal(page.paths.first_landing_page, elapsed ? contact : planner);
      assert.equal(page.paths.landing_page, planner);
      const later = open('/hire/', elapsed + 1);
      assert.deepEqual(later.snapshot, page.snapshot);
      assert.deepEqual(later.paths, page.paths);
    });
  }

  test(mode + ' a genuine earlier first click survives a later ambiguous touch and a fresh landing', () => {
    const first = touch(clean.latest.params, tick - 1);
    const page = browser(protectedCapture, { ...ambiguous, first, firstPath: '/hire/' })(planner + incoming);
    assert.deepEqual(page.snapshot.first, first);
    assert.deepEqual(page.snapshot.latest, touch({ gclid: 'TEST-Next' }));
    assert.equal(page.paths.first_landing_page, '/hire/');
    assert.equal(page.paths.landing_page, planner);
  });

  test(mode + ' a saved denial cannot admit the new click or revive old data', () => {
    const page = browser(protectedCapture, ambiguous, flags())(planner + incoming);
    assert.deepEqual(page.snapshot, { consent: flags(), first: null, latest: null });
    assert.equal(page.scripts, 0);
    assert.equal(page.saved, null);
  });

  for (const [name, previous, url] of [
    ['two different stored clicks', { ...clean, first: touch({ gclid: 'TEST-Other' }) }, planner],
    ['a real prior click and a new incompatible click', clean, planner + incoming],
    ['a conflicting incoming click', ambiguous, planner + incoming + '&wbraid=TEST-Other'],
  ]) {
    test(mode + ' equal time does not resolve ' + name, () => {
      const open = browser(protectedCapture, previous);
      for (const page of [open(url), open('/hire/', 1)]) {
        assert.equal(page.snapshot.attributionConflict, true);
        assert.equal(page.snapshot.first, null);
        assert.equal(page.snapshot.latest, null);
        assert.deepEqual(page.paths, {});
      }
    });
  }
}
