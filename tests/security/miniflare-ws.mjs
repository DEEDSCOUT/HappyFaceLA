import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Miniflare resolves the reviewed ws override and registry archive', () => {
  const { overrides } = JSON.parse(readFileSync('package.json', 'utf8'));
  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const miniflare = packages['node_modules/miniflare'];
  assert.equal(packages['node_modules/wrangler'].dependencies.miniflare, miniflare.version);
  assert.ok(Object.hasOwn(miniflare.dependencies, 'ws'));
  const version = overrides['miniflare@' + miniflare.version].ws;
  assert.equal(version, '8.23.4');
  // A nested copy would take precedence over the reviewed root package.
  assert.deepEqual(Object.keys(packages).filter(path => path.endsWith('node_modules/ws')), ['node_modules/ws']);
  const ws = packages['node_modules/ws'];
  assert.equal(ws.version, version);
  assert.equal(ws.resolved, 'https://registry.npmjs.org/ws/-/ws-' + version + '.tgz');
  assert.equal(ws.integrity, 'sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==');
});
