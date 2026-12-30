// Independent expectations for the active compiler and the private Pages input.
// Never learn a digest, graph or file list from the release being tested.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { parse } from 'parse5';
import { retiredPath } from '../../scripts/owner-baseline/campaign-retirement.mjs';
import { pins } from '../../scripts/retained-bridge.mjs';
import { checkNavigation } from './current-continuity.mjs';
import { recoveryPins } from './recovery-pins.mjs';
import { protectedAssets } from './protected-asset-pins.mjs';

const previous = '6c5aac53556ba6b35e97ed3e165a29571f1f7e87';
const revision = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sorted = paths => [...new Set(paths)].sort();
const names = obj => Object.keys(obj).sort();
const html = names(pins.legacyHTML).filter(file => '/' + file !== retiredPath + '/index.html');
const stubs = ['api/lead', 'api/meta-capi', 'api/quote-request'];
const localCatalog = 'release-manifest.json';

function inventory(root) {
  const files = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    assert.ok(entry.isDirectory() || entry.isFile(), 'unexpected link or special file ' + entry.name);
    if (entry.isFile()) files.push(relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
  }
  return files.sort();
}

function reviewed() {
  const active = JSON.parse(readFileSync('scripts/current-assets.json', 'utf8'));
  assert.deepEqual(names(active), ['assets', 'previous', 'v1', 'v2']);
  const graphs = [active.v1, active.v2, active.previous];
  for (const graph of graphs) {
    assert.deepEqual(graph, sorted(graph));
    assert.ok(graph.some(path => path.endsWith('.js') && !Object.hasOwn(pins.union, path)));
    assert.deepEqual(graph.filter(path => path.endsWith('.webp')), pins.prior.filter(path => path.endsWith('.webp')));
  }
  assert.deepEqual(names(active.assets), sorted(graphs.flat()));
  for (const [path, sri] of Object.entries(active.assets)) {
    assert.match(path, /^\/_astro\/[\w.-]+\.(?:m?js|css|webp)$/);
    assert.match(sri, /^sha256-[A-Za-z0-9+/]{43}=$/);
    const bytes = Buffer.from(sri.slice(7), 'base64');
    assert.equal('sha256-' + bytes.toString('base64'), sri);
    const hash = bytes.toString('hex');
    active.assets[path] = hash;
    if (Object.hasOwn(pins.union, path)) assert.equal(hash, pins.union[path], 'overwritten historical pin ' + path);
  }
  assert.equal(names(pins.union).length, 25);
  assert.equal(pins.prior.length, 9);
  assert.notDeepEqual(active.previous, active.v2);
  return active;
}

function expectedCatalog(active, variant) {
  assert.ok(['v1', 'v2', 'previous'].includes(variant));
  const stage = variant === 'v1' ? 1 : 2;
  const selected = new Set([...active.v1, ...active.v2]);
  if (variant === 'previous') for (const path of active.previous) selected.add(path);
  const assets = { ...pins.union };
  for (const path of selected) assets[path] = active.assets[path];
  // Commit 104d4365 supplies one additional compiled entry for the client
  // that can distinguish explicitly separate inquiries after a lost reply.
  const bridge = '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.Cp0y_YCB.js';
  assert(!Object.hasOwn(recoveryPins, bridge));
  const recovery = { ...recoveryPins, [bridge]: Buffer.from('i63cnLcS5JVbpmJSPpIGbSaKmJ7n4bOxmUn8VEdAJN0=', 'base64').toString('hex') };
  // fe0d1bf7 keeps the five-step client with the current receipt and attribution code.
  const compatible = {
    '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.pSJ3IEPq.js': 'EBuMmOcWzh388mtV8oZuqhL2nE93S80KgMLevPc6vYQ=',
    '/_astro/QuoteForm.astro_astro_type_script_index_0_lang.DnoFKdGI.js': 'OBz+fD3wR60GfAZUEytjCntLKHgnVPZRKz2lzbHZIBs=',
    '/_astro/WizardShell.astro_astro_type_script_index_0_lang.ByQ1z6cO.js': '1EAW2Cl7tX9uHR2KvPgSqycjKMTGfYIo4a+8jsndqyM=',
    '/_astro/hire-face-painter-los-angeles.astro_astro_type_script_index_0_lang.BZ8iY4wE.js': 'BPUo5fKwbIGc7cCxlyiDH5uRHaZzyk23KUvtnMIWNdY=',
    '/_astro/packages.astro_astro_type_script_index_0_lang.BPWyEwaf.js': 'UXyFvycfgxO5iJ3i2NwMULi5AZQmyP4tMdi4ShMaMQs=',
    '/_astro/receipt.DjW_w-zt.js': 'Bpe6F+H9ytrANzHome5lJ608EO1yE3Zbm93Zeh0fg6c=',
  };
  assert.equal(Object.keys(compatible).length, 6);
  for (const [path, hash] of Object.entries(compatible)) {
    assert(!Object.hasOwn(recovery, path));
    recovery[path] = Buffer.from(hash, 'base64').toString('hex');
  }
  for (const [path, hash] of Object.entries(recovery)) {
    if (Object.hasOwn(assets, path)) assert.equal(assets[path], hash, 'recovery collision ' + path);
    assets[path] = hash;
  }
  // Keep the original expectations above. A new client can add names only.
  const peer = JSON.parse(readFileSync('scripts/peer-assets.json', 'utf8'));
  assert.deepEqual(names(peer), ['assets', 'previous', 'v1', 'v2']);
  assert.notDeepEqual(peer.v2, active.v2);
  assert.deepEqual(peer.previous, active.previous);
  assert.deepEqual(names(peer.assets), sorted([...peer.v1, ...peer.v2, ...peer.previous]));
  for (const [path, hash] of Object.entries(protectedAssets)) {
    if (Object.hasOwn(assets, path)) assert.equal(assets[path], hash, 'protected collision ' + path);
    assets[path] = hash;
  }
  for (const graph of [peer.v1, peer.v2]) {
    assert.deepEqual(graph, sorted(graph));
    for (const path of graph) {
      assert.match(path, /^\/_astro\/[\w.-]+\.(?:js|css|webp)$/);
      const sri = peer.assets[path];
      assert.match(sri, /^sha256-[A-Za-z0-9+/]{43}=$/);
      const bytes = Buffer.from(sri.slice(7), 'base64');
      assert.equal('sha256-' + bytes.toString('base64'), sri);
      const hash = bytes.toString('hex');
      if (Object.hasOwn(assets, path)) assert.equal(assets[path], hash, 'peer collision ' + path);
      assets[path] = hash;
    }
  }
  return {
    version: 1, revision, stage, mode: stage === 1 ? 'v1' : 'v2',
    sourceRevision: variant === 'previous' ? previous : revision,
    legacy: pins.prior, assets,
    graphs: { v1: sorted([...pins.prior, ...active.v1]), v2: variant === 'previous' ? active.previous : active.v2 },
  };
}

function checkAssets(expected, assets) {
  assert.deepEqual([...assets.keys()].sort(), names(expected), 'incomplete or unexpected assets');
  for (const [path, bytes] of assets) assert.equal(digest(bytes), expected[path], 'wrong bytes ' + path);
}

// A saved V1 directory has its own offline catalog. Only the current build owns
// the generated Function module. Neither can substitute for the other.
export function readRelease(dir, variant, demo, privateBody) {
  const active = reviewed();
  const expected = expectedCatalog(active, variant);
  const read = file => readFileSync(join(dir, file));
  const hosted = privateBody !== undefined && process.env.CF_PAGES === '1';
  const publicFiles = inventory('public');
  const expectedFiles = [
    ...publicFiles, ...html, ...stubs, 'sitemap-index.xml', 'sitemap-0.xml', 'build-manifest.json',
    ...names(expected.assets).map(path => path.slice(1)),
  ];
  if (!hosted) expectedFiles.push(localCatalog);
  assert.deepEqual(inventory(dir), expectedFiles.sort(), 'unexpected or missing release file');
  assert.equal(html.length, 32);
  for (const file of publicFiles) {
    assert.doesNotMatch(file, /\.(?:m?js|css|html|map)$/i, 'unreviewed public code');
    if (file !== '_headers') assert.ok(read(file).equals(readFileSync(join('public', file))), 'public file drift ' + file);
  }
  for (const file of stubs) {
    const error = file === 'api/meta-capi' ? 'Method not allowed' : 'Method not allowed.';
    assert.deepEqual(JSON.parse(read(file)), { ok: false, error }, file);
  }

  const body = hosted ? privateBody : read(localCatalog).toString();
  if (privateBody !== undefined) assert.equal(body, privateBody, 'Function and offline catalog differ');
  assert.match(revision, /^[a-f0-9]{40}$/);
  assert.deepEqual(JSON.parse(body), expected, 'unreviewed release catalog');
  const build = JSON.parse(read('build-manifest.json'));
  assert.equal(build.gitCommit, revision);
  assert.equal(build.homepageHtmlSha256, digest(read('index.html')));
  const assets = new Map(names(expected.assets).map(path => [path, read(path)]));
  checkAssets(expected.assets, assets);
  const pages = new Map(html.map(file => ['/' + file.replace(/(^|\/)index\.html$/, '$1'), read(file).toString()]));
  for (const text of [...pages.values(), ...assets.values()].map(value => value.toString())) {
    assert.doesNotMatch(text, /(?:asset|release)-manifest\.json/i, 'static reference to release catalog');
  }
  return { variant, demo, pages, assets, graph: active[variant], hashes: expected.assets };
}

if (import.meta.main) {
  const env = process.env;
  const isolated = env.CF_PAGES === '1' && env.CF_PAGES_BRANCH === 'event-platform/release-candidate-1230';
  const variant = env.HFLA_QUOTE_UI === 'previous' ? 'previous' :
    isolated || env.HFLA_INTAKE_V2_ENABLED === 'true' ? 'v2' : 'v1';
  const demo = env.HFLA_LOCAL_DEMO === '1';
  const active = reviewed();
  const { default: body } = await import('../../.astro/release-manifest.mjs');
  const { onRequest } = await import('../../functions/release-manifest.json.js');
  const release = readRelease('dist', variant, demo, body);

  test('every emitted route uses the requested form mode and reviewed assets', () => {
    checkNavigation(release, release.assets);
  });

  if (isolated) test('isolated Pages branch selects keyed V2 with measurement disabled', () => {
    assert.ok(env.PUBLIC_TURNSTILE_SITE_KEY === 'test-qualification', 'expected the offline test widget');
    assert.deepEqual(Object.keys(env).filter(name => name.startsWith('HFLA_')), []);
    assert.equal(release.variant, 'v2');
    assert.equal(release.demo, false);
    for (const [route, html] of release.pages) {
      const modes = [];
      function visit(node) {
        const attrs = Object.fromEntries((node.attrs ?? []).map(({ name, value }) => [name, value]));
        if ('data-cpf-mode' in attrs) {
          assert.equal(node.tagName, 'script', route);
          assert.ok(!('data-script' in attrs || 'data-queue' in attrs), route + ' measurement destination');
          modes.push(attrs['data-cpf-mode']);
        }
        for (const child of node.childNodes ?? []) visit(child);
      }
      visit(parse(html));
      assert.deepEqual(modes, route === '/booking-confirmed/' ? [] : ['off'], route);
    }
  });

  test('every historical and active file is required even if unused by this build', () => {
    const expected = expectedCatalog(active, variant);
    const files = new Map(release.assets);
    for (const [path, bytes] of release.assets) {
      files.delete(path);
      assert.throws(() => checkAssets(expected.assets, files), /incomplete/);
      files.set(path, Buffer.from('truncated'));
      assert.throws(() => checkAssets(expected.assets, files), /wrong bytes/);
      const changed = JSON.parse(body);
      changed.assets[path] = digest(files.get(path));
      assert.notDeepEqual(changed, expected);
      files.set(path, bytes);
    }
    files.set('/_astro/unreviewed.js', Buffer.alloc(0));
    assert.throws(() => checkAssets(expected.assets, files), /unexpected/);
  });

  test('only the exact-path Function serves the private catalog with no cache or method fallback', async () => {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const request = new Request('https://example.invalid/release-manifest.json', { method });
      const response = await onRequest({ request });
      const allowed = ['GET', 'HEAD'].includes(method);
      assert.equal(response.status, allowed ? 200 : 405);
      if (method === 'GET') assert.equal(await response.text(), body);
      else assert.equal(response.body, null);
      assert.equal(response.headers.get('allow'), allowed ? null : 'GET, HEAD');
      assert.equal(response.headers.get('x-hfla-manifest'), 'function-v1');
      assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(response.headers.get('age'), null);
      for (const key of ['cache-control', 'cdn-cache-control']) assert.equal(response.headers.get(key), 'no-store');
    }
  });
}
