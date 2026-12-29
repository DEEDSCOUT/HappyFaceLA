import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import test from 'node:test';
import { onRequest } from '../../functions/release-manifest.json.js';

const url = 'https://example.invalid/release-manifest.json';
import catalog from '../../.astro/release-manifest.mjs';

test('the hosted build keeps the catalog out of static assets and pins its revision', () => {
  assert.equal(existsSync('dist/asset-manifest.json'), false);
  const data = JSON.parse(catalog);
  assert.equal(data.revision, JSON.parse(readFileSync('dist/build-manifest.json')).gitCommit);
  const frozen = JSON.parse(readFileSync('scripts/retained-assets.json')).union;
  const moved = Object.values(JSON.parse(readFileSync('scripts/intake-assets.json')).moves);
  assert.deepEqual(Object.fromEntries(Object.keys(frozen).map(k=>[k,data.assets[k]])), frozen);
  assert.equal(Object.keys(data.assets).length,25);
  assert.deepEqual(data.assets,{...frozen,...Object.fromEntries(moved.map(m=>[m.path,m.sha256]))});
  if (process.env.CF_PAGES === '1') assert.equal(existsSync('dist/release-manifest.json'), false);
  else assert.equal(readFileSync('dist/release-manifest.json', 'utf8'), catalog);
});

test('GET serves the exact built catalog without static fallback or environment access', async () => {
  const response = await onRequest({ request: new Request(url) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), catalog);
  assert.equal(response.headers.get('x-hfla-manifest'), 'function-v1');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(response.headers.get('age'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('cdn-cache-control'), 'no-store');
});

test('HEAD returns no body and other methods cannot fall through', async () => {
  for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
    const response = await onRequest({ request: new Request(url, { method }) });
    assert.equal(response.status, method === 'HEAD' ? 200 : 405);
    assert.equal(response.body, null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (method !== 'HEAD') assert.equal(response.headers.get('allow'), 'GET, HEAD');
  }
});
