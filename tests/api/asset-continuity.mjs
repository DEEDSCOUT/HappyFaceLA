// Read two complete builds, keeping cached HTML and the asset host independent.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { parse as parseCss, walk } from 'css-tree';
import { parse } from 'parse5';
import ts from 'typescript';

const origin = 'https://happyfacesla.com';
const planner = '/plan-my-party/';
const intakeRoutes = new Set([
  planner, '/contact/', '/packages/', '/pricing/', '/hire-face-painter-los-angeles/',
  '/corporate-event-face-painting-los-angeles/', '/school-festival-face-painting-los-angeles/',
  '/kids-birthday-party-entertainment-los-angeles/', '/soccer-fan-face-painting-los-angeles/',
]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const uniqueSorted = paths => [...new Set(paths)].sort();

function build(dir, mode) {
  assert.ok(dir, 'Set V1_DIST to the saved V1 dist directory');
  const json = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  const manifest = json('asset-manifest.json');
  const assets = new Map(), pages = new Map();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = '/' + relative(dir, file).replaceAll('\\', '/');
    if (path.startsWith('/_astro/')) assets.set(path, readFileSync(file));
    else if (path.endsWith('.html')) pages.set(path.replace(/\/index\.html$/, '/'), readFileSync(file, 'utf8'));
  }
  return { mode, manifest, assets, pages, revision: json('build-manifest.json').gitCommit };
}

const v1 = build(process.env.V1_DIST, 'v1');
const v2 = build(process.env.V2_DIST || 'dist', 'v2');

test('same revision, both complete graphs and exactly the same asset bytes', () => {
  for (const { mode, manifest, assets, pages, revision } of [v1, v2]) {
    assert.equal(manifest.version, 1);
    assert.equal(manifest.mode, mode);
    assert.match(manifest.revision, /^[a-f0-9]{40}$/);
    assert.equal(manifest.revision, revision);
    assert.equal(pages.size, 33);
    const graphs = manifest.graphs;
    for (const graph of [graphs.v1, graphs.v2]) assert.deepEqual(graph, uniqueSorted(graph));
    const union = uniqueSorted([...graphs.v1, ...graphs.v2]);
    assert.deepEqual(Object.keys(manifest.assets).sort(), union);
    assert.deepEqual([...assets.keys()].sort(), union);
    for (const [path, bytes] of assets) assert.equal(digest(bytes), manifest.assets[path], path);
  }
  assert.equal(v1.revision, v2.revision);
  assert.deepEqual(v1.manifest.graphs, v2.manifest.graphs);
  assert.deepEqual(v1.manifest.assets, v2.manifest.assets);
  assert.deepEqual([...v1.pages.keys()].sort(), [...v2.pages.keys()].sort());
});

function imports(code, add) {
  assert.ok(!code.includes('__vite__mapDeps'), 'unverified Vite preload table');
  const source = ts.createSourceFile('asset.js', code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  assert.equal(source.parseDiagnostics.length, 0, 'invalid JavaScript');
  function visit(node) {
    if (ts.isNewExpression(node) && node.expression.getText(source) === 'URL' &&
        node.arguments?.[1]?.getText(source) === 'import.meta.url') {
      assert.ok(ts.isStringLiteralLike(node.arguments[0]), 'computed asset URL');
      add(node.arguments[0].text, true);
    }
    const dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    if (dynamic || ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      const specifier = dynamic ? node.arguments[0] : node.moduleSpecifier;
      assert.ok(ts.isStringLiteralLike(specifier), 'cannot verify computed module import');
      add(specifier.text, true);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function styles(code, add) {
  walk(parseCss(code), node => {
    if (node.type === 'Url') add(node.value);
    if (node.type === 'Atrule' && node.name === 'import') {
      const first = node.prelude?.children?.first;
      if (first?.type === 'String') add(first.value, true);
    }
  });
}

// Resolve references relative to each importer. A growing Set follows transitive
// imports once per route, including cycles, without executing the built scripts.
function trace(route, cached, host) {
  const paths = new Set(), forms = [];
  let mount = false, styled = false;
  const from = base => (ref, required = false) => {
    const url = new URL(ref, origin + base);
    if (url.origin === origin && url.pathname.startsWith('/_astro/')) paths.add(url.pathname);
    else assert.ok(!required, route + ' module outside the asset graph in ' + base);
  };
  function script(code, base) {
    mount ||= code.includes('form[data-intake-v2]');
    imports(code, from(base));
  }
  function css(code, base) {
    styled ||= code.includes('.iv2');
    styles(code, from(base));
  }
  function visit(node) {
    const attrs = Object.fromEntries((node.attrs || []).map(a => [a.name, a.value]));
    if (attrs.src) from(route)(attrs.src, node.tagName === 'script');
    if (attrs.href) from(route)(attrs.href, attrs.rel === 'modulepreload');
    if (node.tagName === 'astro-island') {
      for (const key of ['component-url','renderer-url','before-hydration-url'])
        if (attrs[key]) from(route)(attrs[key], true);
    }
    if (attrs.srcset) {
      for (const item of attrs.srcset.split(',')) from(route)(item.trim().split(/\s+/)[0]);
    }
    if (node.tagName === 'form' && ['/api/lead', '/api/quote-request'].includes(attrs.action)) {
      assert.equal(attrs.method, 'post', route);
      assert.equal('data-intake-v2' in attrs, cached.mode === 'v2', route);
      forms.push(attrs.action);
    }
    if (node.tagName === 'script' && !attrs.src && (!attrs.type || attrs.type === 'module')) {
      script(node.childNodes.map(n => n.value).join(''), route);
    }
    if (node.tagName === 'style') css(node.childNodes.map(n => n.value).join(''), route);
    for (const child of node.childNodes || []) visit(child);
  }
  visit(parse(cached.pages.get(route)));
  const { assets, graphs } = cached.manifest;
  for (const path of paths) {
    const bytes = host.get(path);
    assert.ok(bytes, route + ' missing asset ' + path);
    assert.equal(digest(bytes), assets[path], route + ' corrupt asset ' + path);
    assert.ok(graphs[cached.mode].includes(path), route + ' wrong graph ' + path);
    if (/\.m?js$/.test(path)) script(bytes.toString(), path);
    if (path.endsWith('.css')) css(bytes.toString(), path);
  }
  // The standalone booking utility has only inline CSS and a public favicon.
  if (route !== '/booking-confirmed/') assert.ok(paths.size, route + ' has no Astro assets');
  const expected = route === planner ? 2 : Number(intakeRoutes.has(route));
  assert.equal(forms.length, expected, route);
  if (cached.mode === 'v2' && expected) {
    assert.ok(mount, route + ' missing V2 mount script');
    assert.ok(styled, route + ' missing V2 styles');
  }
  return { paths, count: forms.length };
}

for (const [cached, host] of [[v1, v2], [v2, v1]]) {
  const overlap = cached.mode + ' HTML on ' + host.mode + ' assets';
  test(overlap + ' resolves all 33 routes and 10 intake forms on 9 routes', () => {
    let count = 0;
    for (const route of cached.pages.keys()) count += trace(route, cached, host.assets).count;
    assert.equal(count, 10);
  });

  test(overlap + ' rejects missing or corrupted planner scripts', () => {
    const { paths } = trace(planner, cached, host.assets);
    const path = [...paths].find(p => /\.m?js$/.test(p) && !host.manifest.graphs[host.mode].includes(p));
    assert.ok(path, 'expected a mode-specific planner script');
    const damaged = new Map(host.assets);
    damaged.delete(path);
    assert.throws(() => trace(planner, cached, damaged), /missing asset/);
    damaged.set(path, Buffer.from('/* truncated */'));
    assert.throws(() => trace(planner, cached, damaged), /corrupt asset/);
  });
}

test('losing the shared V2 plannerFunnel import is fatal on each of the nine intake routes', () => {
  const damaged = new Map(v1.assets);
  const chunk = [...damaged.keys()].filter(path => /^\/_astro\/plannerFunnel\.[\w-]+\.js$/.test(path));
  assert.equal(chunk.length, 1);
  damaged.delete(chunk[0]);
  for (const path of intakeRoutes) assert.throws(() => trace(path, v2, damaged), /missing asset/);
});

test('recognize static, re-export, lazy and CSS dependencies and reject opaque imports', () => {
  const refs = [];
  imports('import "./a.js"; export * from "./b.js"; import("./c.js");', ref => refs.push(ref));
  styles('@import "./more.css"; a{background:url(./art.svg)}', ref => refs.push(ref));
  assert.deepEqual(refs, ['./a.js', './b.js', './c.js', './more.css', './art.svg']);
  assert.throws(() => imports('import(variable)', () => {}), /computed module import/);
});
