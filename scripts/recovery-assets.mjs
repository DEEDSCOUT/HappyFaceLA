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
assert.equal(digest(JSON.stringify(sources), 'base64'), 'kG1tPb19kfdc80UUiQmRzdqQqFlgoFIdMTueYeE8tvA=',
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

function inventory(dir) {
  assert(lstatSync(dir).isDirectory(), 'Invalid recovery directory');
  return readdirSync(dir).map(name => '/_astro/' + name).sort();
}

function readAsset(dir, path) {
  const file = join(dir, basename(path)), stat = lstatSync(file);
  assert(stat.isFile() && stat.size <= 1536 * 1024, 'Invalid recovery file');
  return readFileSync(file);
}

// The two shared styles still come from the compiler. On a branch where
// an old script is also active, require identical bytes and emit it once.
export function loadRecoveryAssets(available, directory = fixtures) {
  const files = [...retained.keys()].filter(path => !sources.compiled.includes(path));
  assert.deepEqual(inventory(directory), files.sort(), 'Recovery fixture inventory changed');
  const missing = new Map();
  for (const [path, hash] of retained) {
    if (available.has(path)) assert.equal(digest(available.get(path)), hash, 'Recovery collision ' + path);
    if (sources.compiled.includes(path)) {
      assert(available.has(path), 'Missing shared recovery style ' + path);
      continue;
    }
    const bytes = readAsset(directory, path);
    assert.equal(digest(bytes), hash, 'Recovery digest changed ' + path);
    if (!available.has(path)) missing.set(path, bytes);
  }
  return missing;
}

// Local rehearsal only. Validate both inventories before adding anything to
// the isolated host. The fallback's original HTML and metadata stay intact.
export function overlayRecoveryAssets(host, release) {
  assert(resolve(host) !== resolve(release) && lstatSync(host).isDirectory() && lstatSync(release).isDirectory());
  const expected = new Map([...Object.entries(pins.union), ...retained]);
  const active = JSON.parse(readFileSync(new URL('./current-assets.json', import.meta.url)));
  const previous = process.env.HFLA_QUOTE_UI === 'previous' ? active.previous : [];
  for (const path of [...active.v1, ...active.v2, ...previous]) {
    assert.match(path, /^\/_astro\/[\w.-]+\.(?:js|css|webp)$/);
    const hash = Buffer.from(active.assets[path].slice(7), 'base64').toString('hex');
    if (expected.has(path)) assert.equal(hash, expected.get(path), 'Reviewed asset collision');
    expected.set(path, hash);
  }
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
