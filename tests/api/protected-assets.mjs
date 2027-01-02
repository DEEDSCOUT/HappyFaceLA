// Both roots are independent clean V2 builds, as in the guarded Pages tests.
// Read only. The approved variants come from tracked review files, never from
// either generated manifest. Follow lazy imports as well as document URLs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pins } from '../../scripts/retained-bridge.mjs';
import { checkNavigation } from './current-continuity.mjs';
import { protectedAssets } from './protected-asset-pins.mjs';

const sha = (bytes, format = 'hex') => createHash('sha256').update(bytes).digest(format);
const sorted = paths => [...new Set(paths)].sort();
const git = (root, ...args) => execFileSync('git', [
  '--no-lazy-fetch', '--no-optional-locks', '--no-replace-objects', ...args,
], {
  cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' },
}).trim();

function read(root, name) {
  const path = join(root, name);
  assert.equal(realpathSync(path), path, 'unexpected asset link');
  assert(lstatSync(path).isFile(), 'not an ordinary file');
  return readFileSync(path);
}

function checkout(name, variable) {
  const input = process.env[variable];
  assert(input && !/^(?:[\\/]{2}|[a-z]+:\/{2})/i.test(input), 'supply local checkout ' + variable);
  const root = realpathSync(input);
  assert.equal(resolve(git(root, 'rev-parse', '--show-toplevel')), root);
  assert.equal(git(root, 'status', '--porcelain'), '', 'dirty ' + name + ' checkout');
  const revision = git(root, 'rev-parse', 'HEAD');
  const file = 'scripts/current-assets.json';
  const reviewed = JSON.parse(read(root, file));
  assert.deepEqual(reviewed, JSON.parse(git(root, 'show', 'HEAD:' + file)));
  const dist = join(root, 'dist');
  const paths = readdirSync(join(dist, '_astro')).map(n => '/_astro/' + n);
  const assets = new Map(paths.map(path => [path, read(dist, path)]));
  const hashes = Object.fromEntries([...assets].map(([path, bytes]) => [path, sha(bytes)]));
  const pages = new Map();
  for (const name of readdirSync(dist, { recursive: true }).filter(p => p.endsWith('.html'))) {
    const route = '/' + name.replaceAll('\\', '/').replace(/(^|\/)index\.html$/, '$1');
    assert(!pages.has(route), 'duplicate page route');
    pages.set(route, read(dist, name).toString());
  }
  return { name, root, revision, reviewed, assets, hashes, pages };
}

function reviewedUnion(roots) {
  const all = { ...protectedAssets };
  for (const { reviewed } of roots) {
    for (const graph of [reviewed.v1, reviewed.v2]) {
      assert.deepEqual(graph, sorted(graph), 'duplicate or unsorted graph');
      for (const path of graph) {
        assert.match(path, /^\/_astro\/[\w.-]+\.(?:js|css|webp)$/);
        const sri = reviewed.assets[path];
        assert.match(sri, /^sha256-[A-Za-z0-9+/]{43}=$/);
        const bytes = Buffer.from(sri.slice(7), 'base64');
        assert.equal('sha256-' + bytes.toString('base64'), sri);
        const hash = bytes.toString('hex');
        if (Object.hasOwn(all, path)) assert.equal(all[path], hash, 'conflicting pin ' + path);
        all[path] = hash;
      }
    }
  }
  return all;
}

function exact(actual, expected) {
  const missing = Object.keys(expected).filter(path => !Object.hasOwn(actual, path));
  const extra = Object.keys(actual).filter(path => !Object.hasOwn(expected, path));
  assert.deepEqual(missing, [], 'missing reviewed assets');
  assert.deepEqual(extra, [], 'unexpected assets');
  for (const [path, hash] of Object.entries(expected)) assert.equal(actual[path], hash, 'wrong digest ' + path);
}

function catalog(host) {
  const module = read(host.root, '.astro/release-manifest.mjs').toString().trim();
  const literal = /^export default ("(?:[^"\\]|\\.)*");$/.exec(module);
  assert(literal, 'invalid catalog literal');
  const body = JSON.parse(JSON.parse(literal[1]));
  assert.equal(body.revision, host.revision);
  assert.equal(body.sourceRevision, host.revision);
  assert.equal(body.stage, 2);
  assert.equal(body.mode, 'v2');
  assert.deepEqual(body.graphs.v1, sorted([...pins.prior, ...host.reviewed.v1]));
  assert.deepEqual(body.graphs.v2, host.reviewed.v2);
  exact(body.assets, host.hashes);
  return body;
}

const current = checkout('active', 'HFLA_ACTIVE_BUILD_ROOT');
const fallback = checkout('recovery', 'HFLA_RECOVERY_BUILD_ROOT');
const hosts = [current, fallback];
const expected = reviewedUnion(hosts);
// Keep the historical policy and scanner exclusive to the original replay.
const originalPair = current.revision === 'f033d3bf4291ef9f347f119dbafe3f67d21272d1' &&
  fallback.revision === '267869d293fbaf58639c707ca9f02dd2f0aec109';

test('the 37-file recovery checks, navigation tracer and policy compiler stay pinned', () => {
  for (const host of hosts) {
    for (const [file, digest] of [
      ['tests/api/recovery-assets.mjs', 'SKUDPK+yVJ0+Y9bT6al3xVLZaeKYxZJAQXYCkDMcPcg='],
      ['tests/api/recovery-pins.mjs', 'lKHEk5TLvYXxHE+EbfBCzygYYNKT1837e7ZiGdjSxXo='],
      ['tests/api/current-continuity.mjs', '+tBcngm33bhZ8GwO9drCbUv2q7nHItYVipOSAYnurEw='],
      ['scripts/compile-csp.mjs', originalPair
        ? 'oRB5LoisDEfzcwj8J/yhziXUwEPJH9i99aKTa6zdXGs='
        : '0N9aJ+Jc308nNRX+YvV4qmkiXtdYgR9KD0D+oiXk9ck='],
      ['scripts/scan-outcome-measurement-slice1-security.mjs', originalPair
        ? '17hEobCytDbiSLET1XWKUdMfA1VPDNi+ydhcaL7cx0E='
        : 'Gwdas3RywoSaRThgtII8uYE3VmAQECWPorUrl5YA9vE='],
      ['public/_headers', 'bp/WwwgXY6VEnaihVhioPcOy7e3v9odjADzsW9VOdWc='],
    ]) assert.equal(sha(read(host.root, file), 'base64'), digest, file);
  }
});

test('separate builds share the protected form logic, including changes during a retry', () => {
  assert.notEqual(current.root, fallback.root);
  assert.notEqual(current.revision, fallback.revision);
  for (const path of ['src/lib', 'src/measurement', 'src/components/intake/mount.ts',
    'src/components/intake/recovery.ts', 'functions', 'migrations', 'package-lock.json']) {
    const object = host => git(host.root, 'rev-parse', 'HEAD:' + path);
    assert.equal(object(current), object(fallback), 'shared code changed in recovery ' + path);
  }
});

test('review pins include both distinct V2 client graph selections', () => {
  assert.notDeepEqual(current.reviewed.v2, fallback.reviewed.v2);
  for (const host of hosts) {
    const bundle = host.reviewed.v2.filter(path => /^\/_astro\/IntakeV2\..+\.js$/.test(path));
    assert.equal(bundle.length, 1);
    assert(host.pages.get('/plan-my-party/').includes('src="' + bundle[0] + '"'), 'wrong planner script');
  }
});

test('one omitted or changed file, an unreviewed addition or a conflicting graph is rejected', () => {
  assert.equal(Object.keys(protectedAssets).length, 55);
  exact(expected, expected);
  for (const path of Object.keys(expected)) {
    const omitted = { ...expected };
    delete omitted[path];
    assert.throws(() => exact(omitted, expected), /missing reviewed/);
    assert.throws(() => exact({ ...expected, [path]: sha('altered') }, expected), /wrong digest/);
  }
  assert.throws(() => exact({ ...expected, '/_astro/more.js': sha('extra') }, expected), /unexpected/);
  const changed = structuredClone(fallback.reviewed);
  changed.assets[changed.v2[0]] = 'sha256-' + sha('changed', 'base64');
  assert.throws(() => reviewedUnion([fallback, { reviewed: changed }]), /conflicting pin/);
});

for (const host of hosts) {
  test(host.name + ' has exactly the 55 historical files plus both reviewed current compilations', () => {
    exact(host.hashes, expected);
  });
  test(host.name + ' catalog binds the served graph to this checkout and every physical asset', () => {
    exact(catalog(host).assets, expected);
  });
  for (const client of hosts) {
    test(client.name + ' documents and transitive imports use approved bytes on ' + host.name, () => {
      checkNavigation({
        variant: 'v2', demo: false, graph: client.reviewed.v2, hashes: expected, pages: client.pages,
      }, host.assets);
    });
  }
}
