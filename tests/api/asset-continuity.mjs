// Each switch can serve a document and its dependencies from opposite sides.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { parse as parseCss, walk } from 'css-tree';
import { parse } from 'parse5';
import ts from 'typescript';
import { policyForHtml } from '../../scripts/compile-csp.mjs';

const origin = 'https://happyfacesla.com';
const planner = '/plan-my-party/';
const soccer = '/soccer-fan-face-painting-los-angeles/';
const legacySource = '6872e8f4f0aca7067a4b6c05d30afb72dbb3a166';
const pairedSource = '03cfd5b221e49d5abcc460508e1124945a7d3a09';
const revision = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
const frozen = JSON.parse(readFileSync(new URL('../../scripts/retained-assets.json', import.meta.url), 'utf8'));
const update = JSON.parse(readFileSync(new URL('../../scripts/intake-assets.json', import.meta.url),'utf8'));
const names = new Map(Object.entries(update.moves).map(([old, next]) => [next.path, old]));
const current = set => set.map(path=>update.moves[path]?.path ?? path).sort();
const pins = {...frozen, v1:current(frozen.v1), v2:current(frozen.v2),
  union:{...frozen.union,...Object.fromEntries(Object.values(update.moves).map(x=>[x.path,x.sha256]))}};
const intakeRoutes = new Set([
  planner, '/contact/', '/packages/', '/pricing/', '/hire-face-painter-los-angeles/',
  '/corporate-event-face-painting-los-angeles/', '/school-festival-face-painting-los-angeles/',
  '/kids-birthday-party-entertainment-los-angeles/',
]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const uniqueSorted = paths => [...new Set(paths)].sort();

const inventory = Object.keys(pins.union).sort();
const graphs = { v1: uniqueSorted([...pins.prior, ...pins.v1]), v2: uniqueSorted(pins.v2) };
const routeFor = file => ('/' + file).replace(/\/index\.html$/, '/');

function build(dir, stage) {
  const read = name => readFileSync(join(dir, name), 'utf8');
  const manifest = JSON.parse(read('release-manifest.json'));
  const buildManifest = JSON.parse(read('build-manifest.json'));
  const assets = new Map(), pages = new Map();
  const html = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), 'unexpected symlink in build');
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = '/' + relative(dir, file).replaceAll('\\', '/');
    assert.notEqual(path, '/asset-manifest.json', 'stale release path in output');
    if (/\.(?:html|xml|m?js|css|txt|webmanifest)$/i.test(path)) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:asset|release)-manifest\.json/i, path);
    }
    if (path.startsWith('/_astro/')) assets.set(path, readFileSync(file));
    else if (path.endsWith('.html')) {
      const bytes = readFileSync(file);
      html[path.slice(1)] = digest(bytes);
      pages.set(routeFor(path.slice(1)), bytes.toString());
    }
  }
  const graph = ['prior', 'v1', 'v2'][stage];
  const mode = stage === 2 ? 'v2' : 'v1';
  return { name: 'stage ' + stage, stage, graph, mode, manifest, buildManifest, assets, pages, html, read };
}

const pre = build(process.env.PRE_DIST || 'dist', 0);
const v1 = build(process.env.V1_DIST || 'dist', 1);
const v2 = build(process.env.V2_DIST || 'dist', 2);
// Stage 0 must match every old HTML pin. Model the old host with only its
// original nine files so a new dependency cannot accidentally pass the test.
const original = {
  name: 'b7407e14', graph: 'prior', mode: 'v1', pages: pre.pages,
  assets: new Map(pins.prior.map(path => [path, pre.assets.get(path)])),
};

function checkInventory({ assets, manifest, stage, mode, buildManifest, html }) {
  assert.equal(buildManifest.gitCommit, revision);
  assert.equal(buildManifest.homepageHtmlSha256, html['index.html']);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.mode, mode);
  assert.equal(manifest.stage, stage);
  assert.equal(manifest.revision, revision);
  assert.equal(manifest.sourceRevision, stage === 0 ? legacySource : pairedSource);
  assert.deepEqual(manifest.legacy, uniqueSorted(pins.prior));
  assert.deepEqual(manifest.graphs, graphs);
  assert.deepEqual(manifest.assets, pins.union, 'unrecognized asset pins');
  assert.deepEqual([...assets.keys()].sort(), inventory, 'incomplete or unexpected inventory');
  for (const [path, bytes] of assets) assert.equal(digest(bytes), pins.union[path], 'wrong bytes ' + path);
}

test('all three releases retain the exact original 19 files plus six individually pinned assets', () => {
  assert.match(revision, /^[a-f0-9]{40}$/);
  const oldNames = Object.keys(frozen.union).sort();
  assert.equal(digest(JSON.stringify(frozen.union, oldNames)),
    'dff72eb7f2c2911f7b5735804f7c889129feb7ceeddd0012fc5ae1316b655281');
  assert.deepEqual([frozen.prior.length, frozen.v1.length, frozen.v2.length, oldNames.length], [9, 9, 12, 19]);
  assert.deepEqual(uniqueSorted([...frozen.prior,...frozen.v1,...frozen.v2]), oldNames);
  assert.equal(update.source,pairedSource);
  assert.equal(digest(JSON.stringify(update)),'e39fdf35fa4fcee2cba3e393827e64b7ceea97ce6891235579e8f09b409b6bdc');
  assert.equal(names.size,6);
  assert.equal(inventory.length,25);
  for(const path of oldNames)assert.equal(pins.union[path],frozen.union[path]);
  assert.deepEqual(uniqueSorted([...graphs.v1, ...graphs.v2, ...Object.keys(update.moves)]), inventory);
  assert.equal(graphs.v1.length, 15);
  assert.equal(graphs.v2.length, 12);
  for (const release of [pre, v1, v2]) checkInventory(release);
});

test('original HTML remains byte-identical until the two retirement redirects ship', () => {
  assert.deepEqual(pre.html, pins.legacyHTML);
  assert.equal(pre.pages.size, 33);
  assert.ok(pre.pages.has(soccer));
  const current = [...pre.pages.keys()].filter(path => path !== soccer).sort();
  for (const { stage, pages, read } of [pre, v1, v2]) {
    if (stage !== 0) assert.deepEqual([...pages.keys()].sort(), current);
    const rules = read('_redirects').split(/\r?\n/).map(line => line.trim())
      .filter(line => line && !line.startsWith('#')).map(line => line.split(/\s+/));
    const bare = soccer.slice(0, -1);
    assert.deepEqual(rules, stage === 0 ? [[bare, soccer, '301']] :
      [[bare, '/services/', '301'], [soccer, '/services/', '301']]);
    const locations = file => [...read(file).matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    assert.deepEqual(locations('sitemap-index.xml'), [origin + '/sitemap-0.xml']);
    const indexed = locations('sitemap-0.xml');
    assert.equal(indexed.length, stage === 0 ? 20 : 19);
    assert.equal(new Set(indexed).size, indexed.length);
    assert.equal(indexed.includes(origin + soccer), stage === 0);
    for (const url of indexed) assert.ok(url.startsWith(origin + '/') && pages.has(url.slice(origin.length)));
  }
});

function checkHeaders(text, pages) {
  const rules = new Map();
  let headers;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      assert.ok(!rules.has(line), 'duplicate header rule ' + line);
      headers = new Map();
      rules.set(line, headers);
      continue;
    }
    const [key, ...parts] = line.trim().split(':');
    const name = key.toLowerCase();
    assert.ok(headers && parts.length && !headers.has(name), 'invalid or duplicate header ' + key);
    headers.set(name, parts.join(':').trim());
  }
  assert.equal(rules.has('/asset-manifest.json'), false);
  assert.equal(rules.get('/release-manifest.json')?.get('x-robots-tag'), 'noindex, nofollow', 'release robots');
  for (const file of ['/build-manifest.json', '/release-manifest.json']) {
    for (const key of ['cache-control', 'cdn-cache-control']) {
      assert.equal(rules.get(file)?.get(key), 'no-store', file + ' ' + key);
    }
  }
  for (const [route, html] of pages) {
    const csp = policyForHtml(html);
    for (const path of route === '/404.html' ? [route, '/404'] : [route]) {
      assert.equal(rules.get(path)?.get('x-hfla-release'), revision, path + ' release');
      assert.equal(rules.get(path)?.get('content-security-policy'), csp, path + ' CSP');
    }
  }
}

test('all documents carry the release and exact CSP, both manifests forbid browser and CDN storage', () => {
  for (const { read, pages } of [pre, v1, v2]) checkHeaders(read('_headers'), pages);
  const headers = pre.read('_headers');
  assert.throws(() => checkHeaders(headers.replace(/CDN-Cache-Control:\s*no-store/i, 'CDN-Cache-Control: public'), pre.pages),
    /cdn-cache-control/);
  assert.throws(() => checkHeaders(headers.replaceAll(revision, legacySource), pre.pages), /release/);
});

test('all stages retire the previous catalog and forbid indexing the internal path', () => {
  for (const { read, pages } of [pre, v1, v2]) {
    const headers = read('_headers');
    assert.throws(() => checkHeaders(headers.replace('noindex, nofollow', 'noindex'), pages), /release robots/);
    assert.throws(() => checkHeaders(headers.replace('/release-manifest.json', '/asset-manifest.json'), pages));
  }
});

test('even unused files must be present, intact and independently pinned', () => {
  for (const path of inventory) {
    const assets = new Map(v1.assets);
    assets.delete(path);
    assert.throws(() => checkInventory({ ...v1, assets }), /incomplete/);
    assets.set(path, Buffer.from('truncated'));
    assert.throws(() => checkInventory({ ...v1, assets }), /wrong bytes/);
    const manifest = structuredClone(v1.manifest);
    manifest.assets[path] = digest(assets.get(path));
    assert.throws(() => checkInventory({ ...v1, assets, manifest }), /unrecognized asset pins/);
  }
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
  let mount = false, styled = false, posts = 0;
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
    if (node.tagName === 'form') {
      assert.equal(attrs.method, 'post', route);
      posts++;
      if (attrs.action === '/api/testimonial') {
        assert.equal(route, '/share-your-experience/');
        assert.ok(!('data-intake-v2' in attrs));
      } else {
        assert.ok(['/api/lead', '/api/quote-request'].includes(attrs.action), route);
        assert.equal('data-intake-v2' in attrs, cached.mode === 'v2', route);
        forms.push(attrs.action);
      }
    }
    if (node.tagName === 'script' && !attrs.src && (!attrs.type || attrs.type === 'module')) {
      script(node.childNodes.map(n => n.value).join(''), route);
    }
    if (node.tagName === 'style') css(node.childNodes.map(n => n.value).join(''), route);
    for (const child of node.childNodes || []) visit(child);
  }
  visit(parse(cached.pages.get(route)));
  for (const path of paths) {
    const bytes = host.get(path);
    assert.ok(bytes, route + ' missing asset ' + path);
    assert.equal(digest(bytes), pins.union[path], route + ' corrupt asset ' + path);
    assert.ok(pins[cached.graph].includes(path), route + ' wrong graph ' + path);
    if (/\.m?js$/.test(path)) script(bytes.toString(), path);
    if (path.endsWith('.css')) css(bytes.toString(), path);
  }
  // The standalone booking utility has only inline CSS and a public favicon.
  if (route !== '/booking-confirmed/') assert.ok(paths.size, route + ' has no Astro assets');
  const expected = route === planner ? 2 : Number(intakeRoutes.has(route) ||
    (cached.graph === 'prior' && route === soccer));
  assert.equal(forms.length, expected, route);
  if (cached.mode === 'v2' && expected) {
    assert.ok(mount, route + ' missing V2 mount script');
    assert.ok(styled, route + ' missing V2 styles');
  }
  return { paths, posts, count: forms.length };
}

// Independent audit pins from phase2c-71 inventory.graphs: sorted pairs of
// [route, sorted transitive closure of direct paths via importedByFile].
// This detects lost or swapped dependencies even when all bytes still exist.
const routePins = {
  prior: '54262b87a18ff9a651bb4836c0c613c3afaa54b2200487fd61c99e942b5e705f',
  v1: '8bd7d1f46897847d01b8b7a5251dd127319997dcabb53063122e05a15e5713ec',
  v2: '22b7d756d60798a3e9760aa04d449d4aada05ab88de68ed8c96060edda63bebc',
};
const switches = [[original, pre], [pre, v1], [v1, v2]];
for (const [cached, host] of switches.flatMap(([a, b]) => [[a, b], [b, a]])) {
  const overlap = cached.name + ' HTML on ' + host.name + ' assets';
  test(overlap + ' resolves every direct and transitive dependency and all POST forms', () => {
    let intake = 0, posts = 0, routes = 0;
    const dependencies = [];
    for (const route of cached.pages.keys()) {
      const result = trace(route, cached, host.assets);
      intake += result.count;
      posts += result.posts;
      if (result.count) routes++;
      // Normalize only the six pinned filenames after trace has verified actual bytes.
      const priorNames=[...result.paths].map(p=>names.get(p) ?? p).sort();
      assert.equal(new Set(priorNames).size,result.paths.size);
      dependencies.push([route === '/404.html' ? '/404' : route, priorNames]);
    }
    dependencies.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    assert.deepEqual([dependencies.length, posts, intake, routes],
      cached.graph === 'prior' ? [33, 11, 10, 9] : [32, 10, 9, 8]);
    assert.equal(digest(JSON.stringify(dependencies)), routePins[cached.graph], overlap);
  });

  test(overlap + ' rejects missing or corrupted planner entry scripts and imports', () => {
    const { paths } = trace(planner, cached, host.assets);
    const scripts = [...paths].filter(p => /\.m?js$/.test(p));
    assert.ok(scripts.some(p => p.startsWith('/_astro/receipt.')), 'expected receipt import');
    if (cached.graph !== host.graph)
      assert.ok(scripts.some(p => !pins[host.graph].includes(p)), 'expected a mode-specific planner script');
    for (const path of scripts) {
      const damaged = new Map(host.assets);
      damaged.delete(path);
      assert.throws(() => trace(planner, cached, damaged), /missing asset/);
      damaged.set(path, Buffer.from('/* truncated */'));
      assert.throws(() => trace(planner, cached, damaged), /corrupt asset/);
    }
  });
}

test('the original nine files and the unbridged 13 files strand six dependencies each way', () => {
  const unbridged = new Map([...v1.assets].filter(([path]) => pins.v1.includes(path) || pins.v2.includes(path)));
  assert.equal(unbridged.size, 13);
  for (const [cached, host] of [[original, unbridged], [v1, original.assets]]) {
    const paths = new Set();
    for (const route of cached.pages.keys()) {
      for (const path of trace(route, cached, cached.assets).paths) {
        if (!host.has(path)) paths.add(path);
      }
    }
    assert.equal(paths.size, 6);
    assert.throws(() => trace(planner, cached, host), /missing asset/);
  }
});

test('losing the shared V2 plannerFunnel import is fatal on each of the eight intake routes', () => {
  const damaged = new Map(v1.assets);
  const chunk = pins.v2.filter(path => /^\/_astro\/plannerFunnel\.[\w-]+\.js$/.test(path));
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
