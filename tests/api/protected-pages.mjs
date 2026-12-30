// Execute the installed Pages dispatch template with real route modules.
// No deployment setting is supplied. Middleware and adapters see distinct
// request clones, a common data object, and one immutable env across requests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { consent, current, denied, endpoints, message, ordinary, previous, setup, visit } from './protected-fixture.mjs';

const template = new URL('templates/pages-template-worker.ts', import.meta.resolve('wrangler/package.json'));
const { outputFiles } = await build({
  stdin: { contents: readFileSync(template, 'utf8'), loader: 'ts', resolveDir: fileURLToPath(new URL('.', template)) },
  format: 'esm', bundle: true, write: false, define: { __FALLBACK_SERVICE__: '"ASSETS"' },
  banner: { js: 'let routes; export function mount(list) { routes = list; }' },
});
const { default: pages, mount } = await import('data:text/javascript;base64,' +
  Buffer.from(outputFiles[0].contents).toString('base64'));
const modules = [];
for (const routePath of [...endpoints, '/api/conversion-handoff']) {
  const { onRequest } = await import('../../functions' + routePath + '.ts');
  modules.push({ routePath, mountPath: routePath, modules: [onRequest], middlewares: [] });
}
const path = new URL('../../functions/api/_middleware.ts', import.meta.url);
const middleware = existsSync(path) ? await import(path.href) : {};
const chain = [middleware.onRequestPost, middleware.onRequest].flat().filter(Boolean);
mount([{ routePath: '/api', mountPath: '/api', modules: [], middlewares: chain, method: 'POST' }, ...modules]);

test('Pages has an API entry point for the protected request profile', () => {
  assert.ok(chain.length > 0 && chain.every(fn => typeof fn === 'function'));
});

const legacy = { type: previous, pages };
const recognized = { type: current, pages };
function clean(f, state, receipt, key) {
  const auxiliary = JSON.stringify([state.capture, state.inserts, state.permits, f.logs,
    f.db.sql.prepare('SELECT * FROM slot_audit_log').all()]);
  for (const value of [message, 'fixture@example.test', '3105550124', 'WestLAPark',
    'Community Hall', 'Synthetic Fixture', key, receipt.conversion_permit]) {
    if (value) assert.ok(!auxiliary.includes(value), 'Private customer or request data in optional storage');
  }
  assert.ok(!JSON.stringify([receipt, f.owners, f.deliveries, f.logs]).includes('TEST-Paid'));
}

for (const route of endpoints) for (const version of [1, 2]) {
  const name = 'Pages ' + route + ' V' + version;
  test(name + ' with no deployment flag still quarantines unversioned evidence', async t => {
    const f = setup(t, route, version);
    const key = ordinary();
    const receipt = await f.send(key, { wave4: visit(), captureProfile: 2, HFLA_CAPTURE_CUTOVER: '2' },
      { ...legacy, headers: { 'x-hfla-capture': '2' } });
    assert.ok(receipt.status === 200 && receipt.persisted && receipt.ownerNotificationQueued);
    const state = f.verified();
    clean(f, state, receipt, key);
    assert.ok(!receipt.conversion_eligible && !receipt.conversion_permit);
    assert.equal(state.capture.length + state.inserts.length + state.permits.length, 0);
    const saved = JSON.parse(state.receipts[0].canonical_payload_json);
    assert.deepEqual(saved.wave4, { consent, first: null, latest: null });
    assert.equal(saved.sourceConfidence, 'manual_review');
    assert.ok(!JSON.stringify(state).includes('TEST-Paid'));
  });

  test(name + ' accepts compatible paid evidence and only the matching current claim', async t => {
    const f = setup(t, route, version);
    const key = ordinary();
    const receipt = await f.send(key, { wave4: visit() }, recognized);
    assert.ok(receipt.status === 200 && receipt.persisted && receipt.conversion_permit && receipt.conversion_eligible);
    const state = f.verified();
    clean(f, state, receipt, key);
    assert.equal(state.permits.length, 1);
    assert.equal(state.capture.length, 1);
    assert.equal(state.capture[0].gclid, 'TEST-Paid');
    assert.equal(JSON.parse(state.receipts[0].canonical_payload_json).sourceConfidence, 'gclid');
    assert.equal((await f.redeem(receipt, legacy)).accepted, false);
    assert.ok(JSON.stringify(f.state()) === JSON.stringify(state));
    const result = await f.redeem(receipt, recognized);
    assert.ok(result.accepted && result.lead_id === receipt.lead_id);
    assert.equal((await f.redeem(receipt, recognized)).accepted, false);
    const stored = f.verified();
    assert.equal(stored.permits[0].permit_sha256, null);
    clean(f, stored, receipt, key);
  });

  test(name + ' refuses a pre-switch permit even with the new media parameter', async t => {
    const f = setup(t, route, version);
    const key = ordinary();
    const receipt = await f.send(key, { wave4: visit() }, { type: previous, protectedMode: false });
    assert.ok(receipt.conversion_permit);
    const before = f.verified();
    assert.equal((await f.redeem(receipt, recognized)).accepted, false);
    assert.equal((await f.redeem(receipt, legacy)).accepted, false);
    assert.ok(JSON.stringify(f.verified()) === JSON.stringify(before));
    clean(f, before, receipt, key);
  });

  test(name + ' site-wide privacy signal still vetoes compatible evidence', async t => {
    const f = setup(t, route, version);
    const key = ordinary();
    const receipt = await f.send(key, { wave4: visit() }, { ...recognized, headers: { 'sec-gpc': '1' } });
    assert.ok(receipt.status === 200 && receipt.persisted && !receipt.conversion_eligible && !receipt.conversion_permit);
    const state = f.verified();
    clean(f, state, receipt, key);
    assert.equal(state.capture.length + state.inserts.length + state.permits.length, 0);
  });

  if (version === 2) test(name + ' does not admit a custom-key replay of a stored inquiry', async t => {
    const f = setup(t, route);
    const key = ordinary();
    const receipt = await f.send(key, { wave4: visit() }, recognized);
    assert.ok(receipt.persisted && receipt.ownerNotificationQueued);
    const previousState = f.verified();
    const replay = await f.send('custom_' + crypto.randomUUID(), { wave4: visit(denied) }, legacy);
    assert.equal(replay.status, 409);
    assert.equal(replay.error, 'check_request');
    assert.ok(!replay.lead_id && !replay.conversion_permit && !replay.received);
    assert.ok(JSON.stringify(f.verified()) === JSON.stringify(previousState));
    clean(f, previousState, receipt, key);
  });
}
