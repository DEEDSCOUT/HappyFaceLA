// The active graph may change. Neither a package nor an updated manifest can
// deauthorize an older in-flight browser request.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import catalog from '../../.astro/release-manifest.mjs';
import { recoveryPins } from './recovery-pins.mjs';
import { pins } from '../../scripts/retained-bridge.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const release = JSON.parse(catalog);
const active = JSON.parse(readFileSync('scripts/current-assets.json'));
const paths = dir => readdirSync(join(dir, '_astro')).map(name => '/_astro/' + name).sort();
const read = (dir, path) => readFileSync(join(dir, path));
const fileSet = paths('dist');
const base = new Set([...Object.keys(pins.union), ...active.v1, ...active.v2]);
if (process.env.HFLA_QUOTE_UI === 'previous') for (const path of active.previous) base.add(path);
const scratch = t => {
  const dir = mkdtempSync(join('.astro', 'test-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the built catalog and physical files retain every previously rehearsed byte', () => {
  assert.deepEqual(fileSet, Object.keys(release.assets).sort());
  assert.deepEqual(Object.keys(recoveryPins).filter(path => !fileSet.includes(path)), [], 'missing rehearsed assets');
  for (const [path, hash] of Object.entries(recoveryPins)) {
    assert.equal(digest(read('dist', path)), hash, 'disk drift ' + path);
    assert.equal(release.assets[path], hash, 'manifest drift ' + path);
  }
});

test('recovery adds no active graph entry or substitution', () => {
  const v2 = process.env.HFLA_QUOTE_UI === 'previous' ? active.previous : active.v2;
  assert.deepEqual(release.graphs.v2, v2);
  assert.deepEqual(release.graphs.v1, [...new Set([...pins.prior, ...active.v1])].sort());
  for (const path of base) {
    const bytes = read('dist', path);
    if (Object.hasOwn(pins.union, path)) assert.equal(digest(bytes), pins.union[path]);
    if (Object.hasOwn(active.assets, path)) {
      assert.equal('sha256-' + createHash('sha256').update(bytes).digest('base64'), active.assets[path]);
    }
  }
});

test('a missing, changed or extra recovery file or hash collision stops assembly', async t => {
  const { loadRecoveryAssets } = await import('../../scripts/recovery-assets.mjs');
  const available = new Map([...base].map(path => [path, read('dist', path)]));
  const required = fileSet.filter(path => !base.has(path));
  assert.ok(required.length >= 2);
  const dir = scratch(t);
  cpSync('scripts/recovery-assets', dir, { recursive: true });
  const additions = loadRecoveryAssets(available, dir);
  assert.deepEqual([...additions.keys()].sort(), required);
  for (const [path, bytes] of additions) {
    assert.deepEqual(bytes, read('dist', path));
    const file = join(dir, basename(path));
    rmSync(file);
    assert.throws(() => loadRecoveryAssets(available, dir), /inventory/);
    writeFileSync(file, Buffer.concat([bytes, Buffer.from('!')]));
    assert.throws(() => loadRecoveryAssets(available, dir), /digest/);
    writeFileSync(file, bytes);
  }
  const collision = new Map(available);
  collision.set('/_astro/BaseLayout.CptmjOby.css', Buffer.from('other'));
  assert.throws(() => loadRecoveryAssets(collision, dir), /collision/);
  writeFileSync(join(dir, 'extra.js'), 'not approved');
  assert.throws(() => loadRecoveryAssets(available, dir), /inventory/);
});

test('only a complete reviewed build can supply assets to a staged fallback', async t => {
  const { overlayRecoveryAssets } = await import('../../scripts/recovery-assets.mjs');
  const dir = scratch(t), host = join(dir, 'host'), source = join(dir, 'source');
  mkdirSync(join(host, '_astro'), { recursive: true });
  cpSync('dist/_astro', join(source, '_astro'), { recursive: true });
  writeFileSync(join(host, 'index.html'), 'original fallback');
  const path = '/_astro/PlannerV2.C-YKbvYq.css';
  const target = join(host, path), original = join(source, path);
  copyFileSync(original, target);
  rmSync(original);
  assert.throws(() => overlayRecoveryAssets(host, source), /inventory/);
  writeFileSync(original, 'altered');
  assert.throws(() => overlayRecoveryAssets(host, source), /digest/);
  copyFileSync(target, original);
  writeFileSync(target, 'collision');
  assert.throws(() => overlayRecoveryAssets(host, source), /collision/);
  assert.deepEqual(paths(host), [path], 'wrote before validating the whole target');
  copyFileSync(original, target);
  writeFileSync(join(host, '_astro/unknown.js'), 'extra');
  assert.throws(() => overlayRecoveryAssets(host, source), /unexpected/i);
  rmSync(join(host, '_astro/unknown.js'));
  for (let i = 0; i < 2; i++) {
    overlayRecoveryAssets(host, source);
    assert.deepEqual(paths(host), fileSet);
    for (const name of fileSet) assert.deepEqual(read(host, name), read('dist', name));
    assert.deepEqual(readdirSync(host).sort(), ['_astro', 'index.html']);
    assert.equal(read(host, 'index.html').toString(), 'original fallback');
  }
});
