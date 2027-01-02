// Run the exact previous capture program and today's source in separate tabs.
// No loaders execute. All intake and handoff calls terminate in memory here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { setImmediate as drain } from 'node:timers/promises';
import { explicitChoicePolicy, shadowDestination } from './measurement-policy-fixture.mjs';
import { submitOutcomeMeasurementBrowserRoute } from '../../src/lib/outcome-measurement/browser-route.ts';
import { measurementBuild } from '../../src/measurement/destination.mjs';
import { asJson, flags, granted, origin, site } from '../wave4-browser-fixture.mjs';

const old = 'e677864b0fbe10904778dcce5ed0bfd74f5b031a';
const scripts = ['google-transport.js', 'consent.js'];
const previous = scripts.map(file => execFileSync('git', ['-c', 'core.autocrlf=false', 'show',
  old + ':src/measurement/' + file], { encoding: 'utf8' })).join('\n');
const current = scripts.map(file => readFileSync(new URL('../../src/measurement/' + file, import.meta.url), 'utf8')).join('\n');
const destination = measurementBuild({ HFLA_CPF_PRODUCTION_GOOGLE: 'approved' });
const preference = 'hfla_measurement_preference_v4';
const evidence = 'hfla_evidence_v4';
const automatic = 'hfla_auto_entry_v1';
const version = 'application/json; hfla-capture=2';
const tagged = 'utm_source=google&utm_medium=cpc';
const landing = '/contact/?gclid=TEST-STALE&' + tagged;
const conflict = landing + '&utm_source_platform[fbclid]=reddit';
const direct = '/contact/';
const guided = '/plan-my-party/';
const auto = '/?gad_campaignid=' + destination.campaignId + '&gad_source=1&gclid=TEST-STALE';
const id = 'lead_' + 'a'.repeat(28);
const receipt = Object.freeze({ ok: true, persisted: true, received: true, duplicate: false, lead_id: id,
  leadId: id, website_lead_id: id, conversion_eligible: true, conversion_permit: crypto.randomUUID() });

function browser() {
  const { localStorage } = site();
  // Browser clocks can report exactly the same instant for different decisions.
  const tick = Date.now() - 200;
  async function open(path, { legacy = false, session = site().sessionStorage, gpc = false, reply } = {}) {
    const location = new URL(path, origin);
    const history = { state: null, replaceState(state, _, url) {
      this.state = state;
      if (url) location.href = new URL(url, location).href;
    } };
    const controls = {}, events = new Map(), loaders = [], claims = [];
    const listen = (key, fn) => events.set(key, [...(events.get(key) ?? []), fn]);
    const signal = (key, event) => (events.get(key) ?? []).forEach(fn => fn(event));
    const panel = { querySelector: key => ({ addEventListener: (_, fn) => { controls[key] = fn; } }),
      querySelectorAll: () => [] };
    const window = { location, history, navigator: { globalPrivacyControl: gpc }, localStorage, sessionStorage: session,
      addEventListener: listen, setTimeout: () => 1, clearTimeout() {},
      async fetch(url, options) {
        if (url === '/api/measurement-policy') return explicitChoicePolicy(url, options);
        assert.equal(url, '/api/conversion-handoff');
        claims.push(options);
        return reply ? reply.promise : Response.json(granted(id));
      } };
    const dataset = { ...destination, cpfMode: destination.mode, pagePath: location.pathname,
      ...(!legacy && { captureProfile: '2' }) };
    const document = { currentScript: { dataset }, defaultView: window, cookie: '', addEventListener: listen,
      querySelector: () => null, getElementById: key => key === 'hfla-choice' ? panel : null,
      createElement: () => ({ remove() { this.isConnected = false; } }),
      head: { appendChild(node) { node.isConnected = true; loaders.push(node); } } };
    runInNewContext(legacy ? previous : current, { ...window, window, document, URL, AbortController, Response,
      crypto, Date: class extends Date { static now() { return tick; } } });
    signal('DOMContentLoaded');
    await drain();
    const m = window.hflaMeasure;
    const routeId = location.pathname === guided ? 'PLAN_MY_PARTY' : 'QUOTE_FORM';
    const queue = () => Array.from(window[destination.queue] ?? [], row => Array.from(row));
    return { m, window, claims, session, loaders, queue,
      accept: () => controls['[data-accept]'](), reject: () => controls['[data-reject]'](),
      restore: () => signal('pageshow', { persisted: true }),
      storage: (key = preference) => signal('storage', { key, newValue: localStorage.getItem(key), storageArea: localStorage }),
      load: () => loaders.forEach(target => target.onload({ target, isTrusted: true })),
      config: () => queue().find(row => row[0] === 'config')?.[2],
      finish: snapshot => m.finish(routeId, receipt, 'hfla_quote_submit', snapshot),
      async submit(snapshot) {
        const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
        globalThis.window = window;
        try {
          let wire;
          await submitOutcomeMeasurementBrowserRoute({ routeId,
            basePayload: { wave4: snapshot, source_page: location.pathname, inquiryType: 'quote' },
            fetchImpl: async (url, init) => {
              assert.equal(url, routeId === 'PLAN_MY_PARTY' ? '/api/quote-request' : '/api/lead');
              wire = { body: JSON.parse(init.body), type: new Headers(init.headers).get('content-type') };
              return Response.json(receipt);
            } });
          assert.equal(wire.body.inquiryType, 'quote');
          assert.equal(wire.body.source_page, location.pathname);
          return wire;
        } finally {
          if (saved) Object.defineProperty(globalThis, 'window', saved);
          else delete globalThis.window;
        }
      } };
  }
  return { open, localStorage, tick };
}

function noPriorEvidence(page) {
  const snapshot = page.m.snapshot();
  assert.equal(snapshot.first, null, 'stale first touch');
  assert.equal(snapshot.latest, null, 'stale latest touch');
  page.load();
  assert.equal(page.config()?.campaign_source, undefined, 'paid configuration survived');
  assert.doesNotMatch(JSON.stringify(page.queue()), /TEST-STALE|TEST-ECHO|google_marker/);
  return snapshot;
}

async function unverifiable(page) {
  const snapshot = noPriorEvidence(page);
  assert.deepEqual(asJson(snapshot.consent), flags('granted'));
  const { body, type } = await page.submit(snapshot);
  assert.ok(type !== version || body.wave4.attributionConflict === true, 'unverified evidence received a current grant');
  assert.equal(await page.finish(snapshot), false, 'an outstanding old permit cannot authorize an unverified visit');
  assert.equal(page.claims.length, 0);
}

for (const restore of ['storage', 'restore']) {
  test('a sleeping unselected tab cannot reuse its initial URL after delayed ' + restore, async () => {
    const b = browser();
    const sleeping = await b.open(landing);
    assert.equal(sleeping.loaders.length, 0);
    assert.equal(sleeping.window.location.search, '');
    const active = await b.open(guided);
    active.accept();
    active.reject();
    active.accept();
    sleeping[restore]();
    noPriorEvidence(sleeping);
    assert.doesNotMatch(JSON.stringify([...b.localStorage.rows]), /TEST-STALE/);
    noPriorEvidence(await b.open(guided));
  });
}

for (const url of [landing, auto]) {
  test('failed evidence removal never restores a prior grant / ' + (url === auto ? 'auto' : 'paid'), async () => {
    const b = browser();
    const page = await b.open(url);
    page.accept();
    assert.equal(page.m.snapshot().latest.params.gclid, 'TEST-STALE');
    for (const area of [b.localStorage, page.session]) {
      const remove = area.removeItem;
      area.removeItem = key => {
        if (key === evidence || key === automatic) throw Error('storage unavailable');
        remove(key);
      };
    }
    page.reject();
    assert.deepEqual(asJson(page.m.snapshot().consent), flags());
    page.accept();
    const next = await b.open(guided, { session: page.session });
    assert.deepEqual(asJson(noPriorEvidence(next).consent), flags('granted'));
  });
}

for (const [label, query] of [
  ['duplicate direct', '/?gclid=TEST-STALE&gclid=TEST-OTHER'],
  ['duplicate paid', landing + '&gclid=TEST-OTHER'],
  ['shadowed platform', conflict],
  ['secondary campaign echo', landing + '&utmSourceFBCLID=TEST-ECHO&utm_campaign=Spring_TEST-ECHO'],
  ['inferred campaign', auto],
]) {
  test('an old unversioned grant cannot supply ' + label, async () => {
    const b = browser();
    const prior = await b.open(query, { legacy: true });
    prior.accept();
    prior.m.snapshot();
    assert.equal(JSON.parse(b.localStorage.getItem(preference)).consent.analytics_storage, 'granted');
    await unverifiable(await b.open(guided, { session: prior.session }));
    await unverifiable(await b.open(direct));
  });
}

for (const route of [direct, guided]) {
  for (const [name, path] of [['labels', conflict], ['no labels', '/?gclid=TEST-STALE&gclid=TEST-OTHER']]) {
    test('a concurrent old writer cannot clear a current veto / ' + route + ' ' + name, async () => {
      const b = browser();
      const oldPage = await b.open(direct, { legacy: true });
      oldPage.accept();
      const newPage = await b.open(path);
      assert.equal(newPage.m.snapshot().attributionConflict, true);
      oldPage.storage(evidence);
      oldPage.m.snapshot();
      await unverifiable(await b.open(route));
    });
  }
}

test('a pending loader cannot restore an old write before the storage event', async () => {
  const b = browser();
  const page = await b.open(direct);
  page.accept();
  assert.equal(page.loaders.length, 1);
  const prior = await b.open(conflict, { legacy: true });
  prior.m.snapshot();
  assert.ok(b.localStorage.getItem(evidence)?.includes('TEST-STALE'));
  page.load();
  assert.equal(page.config()?.campaign_source, undefined);
  page.storage(evidence);
  assert.equal(page.m.snapshot().latest, null);
});

test('a delayed claim cannot release evidence after an old tab replaces the grant at the same instant', async () => {
  const b = browser();
  const reply = Promise.withResolvers();
  const active = await b.open(landing, { reply });
  active.accept();
  active.load();
  const pending = active.finish(active.m.snapshot());
  assert.equal(active.claims.length, 1);
  const prior = await b.open(direct, { legacy: true });
  prior.reject();
  prior.accept();
  reply.resolve(Response.json(granted(id)));
  assert.equal(await pending, false);
  assert.ok(!active.queue().some(row => row[1] === 'hfla_quote_submit' || row[1] === 'conversion'));
});

test('GPC overrides a legacy grant before optional measurement or loading', async () => {
  const b = browser();
  (await b.open(landing, { legacy: true })).accept();
  const page = await b.open(guided, { gpc: true });
  const snapshot = noPriorEvidence(page);
  assert.deepEqual(asJson(snapshot.consent), flags());
  assert.equal(page.loaders.length, 0);
  assert.equal(b.localStorage.getItem(evidence), null);
  assert.equal(await page.finish(snapshot), false);
});

test('a new current campaign under a valid legacy grant never imports an old first touch', async () => {
  const b = browser();
  (await b.open(conflict, { legacy: true })).accept();
  const next = await b.open('/?gclid=TEST-CURRENT&' + tagged);
  const result = next.m.snapshot();
  assert.equal(result.first?.params.gclid, 'TEST-CURRENT');
  assert.equal(result.latest?.params.gclid, 'TEST-CURRENT');
  assert.equal(result.attributionConflict, undefined);
  assert.doesNotMatch(JSON.stringify([...b.localStorage.rows]), /TEST-STALE/);
});

test('the protected campaign remains available after navigation and is erased on withdrawal', async () => {
  const b = browser();
  const a = await b.open('/?gclid=TEST-CURRENT&gbraid=TEST-SECOND&' + tagged);
  a.accept();
  const p = await b.open(guided);
  p.load();
  assert.equal(p.config().campaign_source, 'google');
  assert.equal(p.config().campaign_medium, 'cpc');
  assert.equal(p.m.snapshot().latest.params.gclid, 'TEST-CURRENT');
  assert.equal(p.m.snapshot().latest.params.gbraid, 'TEST-SECOND');
  assert.doesNotMatch(JSON.stringify(p.queue()), /TEST-CURRENT|TEST-SECOND/);
  p.reject();
  assert.doesNotMatch(JSON.stringify([...b.localStorage.rows]), /TEST-CURRENT|TEST-SECOND/);
});

test('a protected automatic campaign is limited to its session', async () => {
  const b = browser();
  const first = await b.open(auto);
  first.accept();
  const own = await b.open(guided, { session: first.session });
  const other = await b.open(direct);
  own.load();
  other.load();
  assert.equal(own.config().campaign_source, 'google');
  assert.equal(own.config().campaign_medium, 'cpc');
  assert.equal(other.config()?.campaign_source, undefined);
});

for (const [label, path, expected] of [['direct', direct, 'unknown'], ['clean marker', guided + '?gclid=TEST-CURRENT&' + tagged, 'google_marker']]) {
  test('a fresh protected ' + label + ' keeps both the receipt and claim versions', async () => {
    const b = browser();
    const p = await b.open(path);
    p.accept();
    p.load();
    const snapshot = p.m.snapshot();
    const wire = await p.submit(snapshot);
    assert.deepEqual(wire.body.wave4, asJson(snapshot));
    assert.equal(await p.finish(snapshot), true);
    const [web, shadow] = p.queue().slice(-2);
    assert.equal(web[1], 'hfla_quote_submit');
    assert.equal(web[2].click_evidence, expected);
    assert.deepEqual(asJson(shadow), ['event', 'conversion', { send_to: shadowDestination, transaction_id: id }]);
    assert.equal(p.claims.length, 1);
    assert.deepEqual(JSON.parse(p.claims[0].body), { lead_id: id, conversion_permit: receipt.conversion_permit });
    assert.equal(wire.type, version);
    assert.equal(new Headers(p.claims[0].headers).get('content-type'), version);
    assert.equal(await p.finish(snapshot), false);
    assert.equal(p.claims.length, 1);
    for (const name of ['hfla_quote_submit', 'conversion']) {
      assert.equal(p.queue().filter(row => row[0] === 'event' && row[1] === name).length, 1);
    }
  });
}

test('a copied payload or marker cannot create a new protected grant', async () => {
  const b = browser();
  const p = await b.open(direct);
  const forged = { consent: flags('granted'), first: null, latest: null, captureProfile: '2' };
  assert.notEqual((await p.submit(forged)).type, version);
  assert.equal(await p.finish(forged), false);
  assert.equal(p.loaders.length, 0);
  p.accept();
  const snapshot = p.m.snapshot();
  assert.notEqual((await p.submit(asJson(snapshot))).type, version);
  p.reject();
  p.accept();
  assert.notEqual((await p.submit(snapshot)).type, version);
  assert.equal(await p.finish(snapshot), false);
});

test('a denied grant and blocked evidence writes cannot rebind an old touch', async () => {
  const b = browser();
  const p = await b.open(landing);
  p.accept();
  assert.equal(p.m.snapshot().latest.params.gclid, 'TEST-STALE');
  const { setItem, removeItem } = b.localStorage;
  b.localStorage.setItem = (k, v) => {
    if (k === evidence) throw Error('evidence write failed');
    setItem(k, v);
  };
  b.localStorage.removeItem = k => {
    if (k === evidence) throw Error('evidence removal failed');
    removeItem(k);
  };
  p.reject();
  p.accept();
  b.localStorage.setItem = setItem;
  b.localStorage.removeItem = removeItem;
  const next = await b.open(direct);
  noPriorEvidence(next);
  assert.doesNotMatch(JSON.stringify([...b.localStorage.rows]), /TEST-STALE/);
});

test('an old page cannot read protected evidence and an old withdrawal still erases it', async () => {
  const b = browser();
  const fresh = await b.open(landing);
  fresh.accept();
  assert.equal(fresh.m.snapshot().latest.params.gclid, 'TEST-STALE');
  const prior = await b.open(guided, { legacy: true });
  noPriorEvidence(prior);
  prior.reject();
  assert.equal(b.localStorage.getItem(evidence), null);
  assert.doesNotMatch(JSON.stringify([...b.localStorage.rows]), /TEST-STALE/);
  assert.deepEqual(asJson(fresh.m.snapshot().consent), flags());
});
