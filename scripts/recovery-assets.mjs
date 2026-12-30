// The recovery rehearsal uses two client generations with the same receiver.
// Only reviewed immutable browser bytes can cross that boundary. Never copy
// documents, headers, runtime settings or Functions from the other release.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { emitAsset } from './release-assets.mjs';
import { pins } from './retained-bridge.mjs';

const digest = (bytes, format = 'hex') => createHash('sha256').update(bytes).digest(format);
const fixtures = join(import.meta.dirname, 'recovery-assets');
const sources = JSON.parse(readFileSync(new URL('./recovery-assets.json', import.meta.url)));
assert.equal(digest(JSON.stringify(sources), 'base64'), 'ixqCrtbt4cx5Bps6SBDJV+SOnzaj/I4igThGdM7CrW4=',
  'Unreviewed recovery inventory');
const retained = new Map();
for (const group of Object.values(sources.groups)) {
  for (const [path, sri] of Object.entries(group)) {
    assert.match(path, /^\/_astro\/[\w.-]+\.[\w-]+\.(?:js|css)$/);
    assert.match(sri, /^sha256-[A-Za-z0-9+/]{43}=$/);
    assert(!Object.hasOwn(pins.union, path) && !retained.has(path), 'Duplicate recovery pin');
    retained.set(path, Buffer.from(sri.slice(7), 'base64').toString('hex'));
  }
}
assert.equal(retained.size + Object.keys(pins.union).length, 55);

// Review both sides, even for variants that only render one side. Reject
// ambiguous paths before selecting bytes from the compiler or local fixtures.
export function reviewedInventory() {
  const expected = new Map([...Object.entries(pins.union), ...retained]);
  const active = JSON.parse(readFileSync(new URL('./current-assets.json', import.meta.url)));
  const peer = JSON.parse(readFileSync(new URL('./peer-assets.json', import.meta.url)));
  assert.notDeepEqual(active.v2, peer.v2);
  assert.deepEqual(active.previous, peer.previous);
  for (const path of active.previous) assert.equal(active.assets[path], peer.assets[path]);
  for (const review of [active, peer]) {
    assert.deepEqual(Object.keys(review).sort(), ['assets', 'previous', 'v1', 'v2']);
    const graphs = [review.v1, review.v2, review.previous];
    for (const graph of graphs) assert.deepEqual(graph, [...new Set(graph)].sort());
    assert.deepEqual(Object.keys(review.assets).sort(), [...new Set(graphs.flat())].sort());
    const previous = process.env.HFLA_QUOTE_UI === 'previous' ? review.previous : [];
    for (const path of [...review.v1, ...review.v2, ...previous]) {
      assert.match(path, /^\/_astro\/[\w.-]+\.(?:js|css|webp)$/);
      const sri = review.assets[path];
      assert.match(sri, /^sha256-[A-Za-z0-9+/]{43}=$/);
      const bytes = Buffer.from(sri.slice(7), 'base64');
      assert.equal('sha256-' + bytes.toString('base64'), sri);
      const hash = bytes.toString('hex');
      if (expected.has(path)) assert.equal(hash, expected.get(path), 'Reviewed asset collision ' + path);
      expected.set(path, hash);
    }
  }
  return expected;
}

function inventory(dir) {
  assert(lstatSync(dir).isDirectory(), 'Invalid recovery directory');
  return readdirSync(dir).map(name => '/_astro/' + name).sort();
}

function readAsset(dir, path) {
  const file = join(dir, basename(path)), stat = lstatSync(file);
  assert(stat.isFile() && stat.size <= 1536 * 1024, 'Invalid recovery file');
  return readFileSync(file);
}

// Production supplies both compiled graphs. An independent package check
// supplies the selected graph and the peer files in its temporary fixture.
export function loadRecoveryAssets(available, directory = fixtures) {
  const expected = reviewedInventory();
  for (const [path, bytes] of available) {
    assert(expected.has(path), 'Unexpected compiled asset ' + path);
    assert.equal(digest(bytes), expected.get(path), 'Recovery collision ' + path);
  }
  const files = [...retained.keys()].filter(path => !sources.compiled.includes(path));
  if (directory === fixtures) {
    for (const path of sources.compiled) assert(available.has(path), 'Missing shared recovery style ' + path);
  } else {
    for (const path of expected.keys()) if (!available.has(path)) files.push(path);
  }
  assert.deepEqual(inventory(directory), [...new Set(files)].sort(), 'Recovery fixture inventory changed');
  const missing = new Map();
  for (const path of new Set(files)) {
    const bytes = readAsset(directory, path);
    assert.equal(digest(bytes), expected.get(path), 'Recovery digest changed ' + path);
    if (!available.has(path)) missing.set(path, bytes);
  }
  assert.equal(missing.size + available.size, expected.size, 'Incomplete recovery inventory');
  return missing;
}

// Local rehearsal only. Validate both inventories before adding anything to
// the isolated host. The fallback's original HTML and metadata stay intact.
export function overlayRecoveryAssets(host, release) {
  assert(resolve(host) !== resolve(release) && lstatSync(host).isDirectory() && lstatSync(release).isDirectory());
  const expected = reviewedInventory();
  const src = join(release, '_astro'), dest = join(host, '_astro');
  assert.deepEqual(inventory(src), [...expected.keys()].sort(), 'Unexpected source inventory');
  const files = new Map();
  for (const [path, hash] of expected) {
    const bytes = readAsset(src, path);
    assert.equal(digest(bytes), hash, 'Release digest changed ' + path);
    files.set(path, bytes);
  }
  for (const path of inventory(dest)) {
    assert(files.has(path), 'Unexpected fallback file ' + path);
    assert(files.get(path).equals(readAsset(dest, path)), 'Fallback collision ' + path);
  }
  for (const [path, bytes] of files) emitAsset(host, path, bytes);
  assert.deepEqual(inventory(dest), [...expected.keys()].sort());
}
