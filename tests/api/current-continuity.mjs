// Resolve actual browser dependencies without running a bundle. A document and
// its dependencies may be served from opposite sides of a deployment switch.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parse as parseCss, walk } from 'css-tree';
import { parse } from 'parse5';
import ts from 'typescript';
import { pins } from '../../scripts/retained-bridge.mjs';

const origin = 'https://happyfacesla.com';
const planner = '/plan-my-party/';
const hire = '/hire-face-painter-los-angeles/';
const lead = '/api/lead', quote = '/api/quote-request', review = '/api/testimonial';
const forms = new Map([
  [planner, [lead, quote]], [hire, [quote]], ['/contact/', [lead]], ['/packages/', [lead]],
  ['/pricing/', [lead]], ['/kids-birthday-party-entertainment-los-angeles/', [lead]],
  ['/corporate-event-face-painting-los-angeles/', [lead]],
  ['/school-festival-face-painting-los-angeles/', [lead]], ['/share-your-experience/', [review]],
]);
const logos = pins.prior.filter(path => path.endsWith('.webp'));

function scripts(code, add) {
  assert.ok(!code.includes('__vite__mapDeps'), 'unverified preload table');
  const source = ts.createSourceFile('entry.js', code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  assert.equal(source.parseDiagnostics.length, 0, 'invalid script');
  function visit(node) {
    const dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const relativeURL = ts.isNewExpression(node) && node.expression.getText(source) === 'URL' &&
      node.arguments?.[1]?.getText(source) === 'import.meta.url';
    if (dynamic || relativeURL || ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      const ref = dynamic || relativeURL ? node.arguments[0] : node.moduleSpecifier;
      assert.ok(ref && ts.isStringLiteralLike(ref), 'computed module reference');
      add(ref.text, true);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function styles(code, add) {
  walk(parseCss(code), node => {
    if (node.type === 'Url') add(node.value);
    if (node.type === 'Atrule' && node.name.toLowerCase() === 'import') {
      const first = node.prelude?.children?.first;
      assert.ok(['String', 'Url'].includes(first?.type), 'computed CSS import');
      add(first.value, true);
    }
  });
}

// Pin the role of each entry, independently of the compiler's hash suffix.
// A valid script from a different route must fail even if all digests match.
function expectedEntries(route, v2) {
  if (route === '/booking-confirmed/') return [];
  const entries = ['BaseLayout', route === planner ? logos[1] : logos[0]];
  const intake = forms.has(route) && !forms.get(route).includes(review);
  if (intake) {
    if (v2) entries.push('IntakeV2', 'PlannerV2');
    if (route === planner) {
      if (!v2) entries.push('WizardShell', 'QuoteForm');
    } else if (route === hire || route === '/packages/') entries.push(route.slice(1, -1));
    else entries.push('QuoteForm');
  }
  return entries.sort();
}

function role(path) {
  if (logos.includes(path)) return path;
  const match = /^\/_astro\/([\w-]+)(?:\.astro_astro_type_script_index_0_lang)?\.[\w-]+\.(m?js|css)$/.exec(path);
  assert.ok(match, 'unrecognized entry ' + path);
  assert.equal(match[2] === 'css', ['BaseLayout', 'PlannerV2'].includes(match[1]), path);
  return match[1];
}

function trace(release, host, route) {
  const { variant, demo, graph, hashes, pages } = release;
  const v2 = variant !== 'v1';
  const paths = new Set(), actions = [];
  let mounted = false, styled = false;
  const from = base => (ref, required = false) => {
    const url = new URL(ref, origin + base);
    if (url.origin === origin && url.pathname.startsWith('/_astro/')) {
      assert.equal(url.search + url.hash, '', 'unexpected asset suffix');
      paths.add(url.pathname);
    } else assert.ok(!required && !url.pathname.startsWith('/_astro/'), route + ' outside graph in ' + base);
  };
  function visit(node, form) {
    const attrs = Object.fromEntries((node.attrs ?? []).map(({ name, value }) => [name, value]));
    const tag = node.tagName;
    const add = from(route);
    if (tag === 'script' && 'src' in attrs) add(attrs.src, true);
    else if (attrs.src) add(attrs.src);
    if (attrs.href) add(attrs.href, /^(?:modulepreload|stylesheet)$/.test(attrs.rel));
    if (tag === 'astro-island') {
      for (const key of ['component-url', 'renderer-url', 'before-hydration-url']) if (attrs[key]) add(attrs[key], true);
    }
    if (attrs.srcset) for (const item of attrs.srcset.split(',')) add(item.trim().split(/\s+/)[0]);
    if (tag === 'script' && !attrs.src && !['application/json', 'application/ld+json'].includes(attrs.type)) {
      scripts(node.childNodes.map(n => n.value).join(''), add);
    }
    if (tag === 'style') styles(node.childNodes.map(n => n.value).join(''), add);
    if (attrs.style) styles('a{' + attrs.style + '}', add);
    assert.ok(!('formaction' in attrs || 'formmethod' in attrs), route);
    if (tag === 'form') {
      assert.equal(attrs.method, 'post', route);
      actions.push(attrs.action);
      const intake = v2 && attrs.action !== review;
      assert.equal('data-intake-v2' in attrs, intake, route);
      assert.equal('data-demo' in attrs, intake && demo, route);
      assert.equal('data-planner' in attrs, intake && route === planner && attrs.action === quote, route);
      assert.equal('data-auto-coverage' in attrs, variant === 'v2' && route === planner, route);
      form = { intake, challenges: 0 };
    }
    if ('data-challenge' in attrs) {
      assert.ok(form?.intake, route);
      form.challenges++;
      assert.ok('data-sitekey' in attrs && Boolean(attrs['data-sitekey'].trim()) === !demo, route + ' widget mode');
      if (!demo && process.env.PUBLIC_TURNSTILE_SITE_KEY) {
        assert.ok(attrs['data-sitekey'] === process.env.PUBLIC_TURNSTILE_SITE_KEY, route + ' widget mismatch');
      }
    }
    for (const child of node.childNodes ?? []) visit(child, form);
    if (tag === 'form') assert.equal(form.challenges, Number(form.intake), route);
  }
  visit(parse(pages.get(route)));
  assert.deepEqual(actions.sort(), forms.get(route) ?? [], route + ' POST targets');
  const entries = expectedEntries(route, v2);
  assert.deepEqual([...paths].map(role).sort(), entries, route + ' direct dependencies');
  // Set iteration includes new paths and visits a cycle only once.
  for (const path of paths) {
    assert.ok(graph.includes(path), route + ' wrong graph ' + path);
    const bytes = host.get(path);
    assert.ok(bytes, route + ' missing asset ' + path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hashes[path], route + ' corrupt asset ' + path);
    const code = bytes.toString();
    if (/\.m?js$/.test(path)) {
      mounted ||= code.includes('form[data-intake-v2]');
      scripts(code, from(path));
    }
    if (path.endsWith('.css')) {
      styled ||= code.includes('.iv2');
      styles(code, from(path));
    }
  }
  const intake = actions.some(action => action !== review);
  assert.equal(mounted, v2 && intake, route + ' mount');
  assert.equal(styled, v2 && intake, route + ' styles');
  if (intake) entries.push('receipt');
  if (v2 && intake) entries.push('plannerFunnel');
  assert.deepEqual([...paths].map(role).sort(), entries.sort(), route + ' transitive dependencies');
  return paths;
}

export function checkNavigation(release, host) {
  const used = new Set();
  assert.equal(release.pages.size, 32);
  for (const route of release.pages.keys()) {
    for (const path of trace(release, host, route)) used.add(path);
  }
  // Astro emits the inactive wizard entry with V2. It is never linked from
  // those pages, but every one of its imports must still be served.
  const unused = release.graph.filter(path => !used.has(path));
  assert.deepEqual(unused.map(role), release.variant === 'v1' ? [] : ['WizardShell'], 'unexpected unlinked code');
  for (const path of unused) {
    const refs = [];
    scripts(host.get(path).toString(), ref => {
      const url = new URL(ref, origin + path);
      assert.ok(url.origin === origin && used.has(url.pathname), 'unresolved wizard import');
      refs.push(role(url.pathname));
    });
    assert.deepEqual(refs.sort(), ['plannerFunnel', 'receipt']);
  }
}

if (import.meta.main) {
  test('follow static, re-export, lazy, URL and CSS imports, rejecting opaque references', () => {
    const refs = [];
    const add = ref => refs.push(ref);
    scripts('import "./a.js";export * from "./b.js";import("./c.js");new URL("./img.webp",import.meta.url)', add);
    styles('@import "./more.css";a{background:url(./image.svg)}', add);
    assert.deepEqual(refs, ['./a.js', './b.js', './c.js', './img.webp', './more.css', './image.svg']);
    assert.throws(() => scripts('import(path)', add), /computed/);
    assert.throws(() => scripts('new URL(path,import.meta.url)', add), /computed/);
  });

  test('both switches preserve every page, form and transitive dependency', async t => {
    assert.ok(process.env.V1_DIST, 'V1_DIST must identify the independent V1 build');
    const { readRelease } = await import('./current-catalog.mjs');
    const v1 = readRelease(process.env.V1_DIST, 'v1', false);
    const v2 = readRelease('dist', 'v2', true);
    for (const [cached, host] of [[v1, v2], [v2, v1]]) {
      await t.test(cached.variant + ' HTML on ' + host.variant + ' assets', () => {
        checkNavigation(cached, host.assets);
        const paths = [...trace(cached, host.assets, planner)];
        assert.ok(paths.some(path => !host.graph.includes(path)), 'missing mode-specific dependency');
        for (const path of paths) {
          const damaged = new Map(host.assets);
          damaged.delete(path);
          assert.throws(() => trace(cached, damaged, planner), /missing asset/);
          damaged.set(path, Buffer.alloc(0));
          assert.throws(() => trace(cached, damaged, planner), /corrupt asset/);
        }
      });
    }
  });
}
