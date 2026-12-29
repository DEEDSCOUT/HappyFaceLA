// Exercise built first-party modules offline. No provider code, network or live keys.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, SourceTextModule } from 'node:vm';
import { parse } from 'parse5';

const origin = 'https://challenges.cloudflare.com';
const planner = '/plan-my-party/';
const routes = new Set([
  planner, '/contact/', '/packages/', '/pricing/', '/hire-face-painter-los-angeles/',
  '/corporate-event-face-painting-los-angeles/', '/school-festival-face-painting-los-angeles/',
  '/kids-birthday-party-entertainment-los-angeles/',
]);

function build(dir, mode) {
  const read = path => readFileSync(join(dir, path), 'utf8');
  assert.equal(JSON.parse(read('release-manifest.json')).mode, mode);
  const policies = new Map(), pages = new Map();
  let route;
  for (const line of read('_headers').split(/\r?\n/)) {
    if (line.startsWith('/')) route = line.trim();
    const csp = line.match(/^\s*Content-Security-Policy:\s*(.*)$/i);
    if (csp) {
      assert.ok(route && !policies.has(route), 'Unexpected or duplicate CSP');
      policies.set(route, csp[1]);
    }
  }
  for (const file of readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.html'))) {
    const path = '/' + file.replaceAll('\\', '/').replace(/(^|\/)index\.html$/, '$1');
    pages.set(path, { html: read(file), csp: policies.get(path) });
  }
  assert.equal(pages.size, 32);
  assert.deepEqual([...policies.keys()].sort(), [...pages.keys(), '/404'].sort());
  assert.equal(policies.get('/404'), policies.get('/404.html'));
  return { pages, read };
}

// Recompute hashes from the final HTML independently of compile-csp.mjs.
function inspect(route, { html, csp }, mode) {
  const keyed = mode === 'v2' && routes.has(route);
  const forms = [], entries = [];
  const hashes = { script: new Set(), style: new Set() };
  let measurement = false;
  function visit(node, form) {
    const tag = node.tagName;
    const attrs = Object.fromEntries((node.attrs || []).map(a => [a.name, a.value]));
    if (tag === 'form' && 'data-intake-v2' in attrs) {
      assert.ok(keyed && !('data-demo' in attrs), route + ' unexpected V2 form');
      form = { planner: 'data-planner' in attrs, widgets: 0 };
      forms.push(form);
    }
    if ('data-challenge' in attrs) {
      assert.ok(form && tag === 'div' && attrs['data-sitekey']?.trim(), route + ' misplaced or unkeyed widget');
      form.widgets++;
    }
    if (tag === 'script' || tag === 'style') {
      measurement ||= attrs['data-cpf-mode'] === 'production';
      if ('src' in attrs) {
        assert.ok(/^\/(?!\/)/.test(attrs.src), route + ' external script');
        if (/^\/_astro\/IntakeV2\.[\w.-]+\.js$/.test(attrs.src)) entries.push(attrs.src);
      } else if (!['application/json', 'application/ld+json'].includes(attrs.type)) {
        const text = node.childNodes.map(child => child.value).join('');
        if (text) hashes[tag].add("'sha256-" + createHash('sha256').update(text).digest('base64') + "'");
      }
    }
    for (const child of node.childNodes || []) visit(child, form);
  }
  visit(parse(html));
  assert.equal(entries.length, Number(keyed), route + ' V2 entry count');
  assert.equal(forms.length, keyed ? (route === planner ? 2 : 1) : 0, route + ' form count');
  assert.equal(forms.filter(f => f.planner).length, Number(keyed && route === planner), route);
  for (const form of forms) assert.equal(form.widgets, 1, route + ' widget count');

  const expected = {
    'default-src': ["'self'"], 'base-uri': ["'none'"], 'object-src': ["'none'"],
    'form-action': ["'self'"], 'frame-ancestors': ["'none'"], 'frame-src': [keyed ? origin : "'none'"],
    'img-src': ["'self'", 'data:'], 'style-src': ["'self'", ...hashes.style],
    'style-src-attr': ["'unsafe-inline'"], 'script-src-attr': ["'none'"],
    'script-src': ["'self'", ...hashes.script], 'connect-src': ["'self'"],
  };
  if (measurement) {
    expected['script-src'].push('https://www.googletagmanager.com');
    expected['connect-src'].push('https://www.google-analytics.com/g/collect', 'https://analytics.google.com/g/collect',
      'https://stats.g.doubleclick.net/g/collect', 'https://www.google.com/g/collect', 'https://www.google.com/measurement/conversion');
  }
  if (keyed) expected['script-src'].push(origin);
  const directives = csp.split(';').map(part => part.trim().split(/\s+/));
  assert.deepEqual(directives.map(([name]) => name).sort(), Object.keys(expected).sort(), route + ' CSP directives');
  for (const [name, ...tokens] of directives)
    assert.deepEqual(tokens.sort(), expected[name].sort(), route + ' ' + name);
  return { forms, entry: entries[0] };
}

const v2 = build(process.env.V2_DIST || 'dist', 'v2');
const builds = [['v2', v2]];
if (process.env.V1_DIST) builds.push(['v1', build(process.env.V1_DIST, 'v1')]);
for (const [mode, { pages }] of builds) {
  test(mode + ' preserves all 32 route policies and inline hashes, including the 404 alias', () => {
    let widgets = 0;
    for (const [route, page] of pages) widgets += inspect(route, page, mode).forms.length;
    assert.equal(widgets, mode === 'v2' ? 9 : 0);
  });
}

test('reject extra permissions, changed inline code, missing and duplicate widgets', () => {
  const page = v2.pages.get(planner);
  const check = changes => inspect(planner, { ...page, ...changes }, 'v2');
  for (const directive of ['script-src', 'style-src', 'frame-src']) {
    assert.throws(() => check({ csp: page.csp.replace(directive + ' ', directive + ' * ') }), new RegExp(directive));
  }
  assert.throws(() => check({ csp: page.csp + "; script-src-elem 'unsafe-inline'" }), /CSP directives/);
  assert.throws(() => check({ html: page.html + '<script>void 0</script>' }), /script-src/);
  assert.throws(() => check({ html: page.html.replace('data-challenge', 'data-removed') }), /widget count/);
  assert.throws(() => check({ html: page.html.replace('</form>', '<div data-challenge data-sitekey="fixture"></div></form>') }), /widget count/);
});

// Supply only the DOM operations needed to mount the form. Restore step five so
// both planner widgets become visible together and must share the same loader.
const draft = {
  step: 5, eventType: 'birthday-party', eventDate: '2099-06-12', services: ['face-painting'],
  timeUnsure: true, countMode: 'unsure', choice: 'manual', locationMode: 'zip_only',
};
function element() {
  return {
    dataset: {}, style: {}, addEventListener() {}, setAttribute() {}, removeAttribute() {},
    append() {}, toggleAttribute() {}, replaceChildren(...nodes) { this.children = nodes; },
  };
}
function fixture({ planner }, index, dateType) {
  const toggle = { ...element(), hidden: true };
  const wrap = {
    ...element(),
    querySelector(selector) {
      if (selector === '[data-calendar-toggle]') return toggle;
      assert.ok(['[data-calendar]', '[data-days]', '[data-prev-month]', '[data-next-month]', '[data-month]'].includes(selector));
      return element();
    },
  };
  const eventDate = { ...element(), type: dateType, name: 'eventDate', value: '',
    closest(selector) { assert.equal(selector, '.iv-date'); return wrap; } };
  const host = { ...element(), dataset: { sitekey: 'fixture-' + index }, clientWidth: index ? 360 : 280,
    getClientRects: () => [{}] };
  const form = {
    ...element(), elements: { namedItem: name => ({ value: draft[name] }) },
    matches: selector => selector === '[data-intake-v2]',
    hasAttribute: name => name === 'data-planner' && planner,
    closest: () => null,
    querySelector(selector) {
      if (selector === 'div[data-challenge]') return host;
      if (selector === '[name="eventDate"]') return eventDate;
      return { ...element(), checked: selector === '[name="timeUnsure"]', selectedOptions: [] };
    },
    querySelectorAll(selector) {
      if (selector === '[data-panel]' || selector === 'ol li') return Array.from({ length: 5 }, element);
      if (selector === 'input[name=services]:checked') return [{ value: draft.services[0] }];
      return [];
    },
  };
  eventDate.form = form;
  return { host, form, toggle };
}

async function mount(route, read, dateType = 'date') {
  const { forms, entry } = inspect(route, v2.pages.get(route), 'v2');
  const fixtures = forms.map((item, index) => fixture(item, index, dateType));
  const created = [], scripts = [], renders = [];
  const document = {
    ...element(), head: { append: node => scripts.push(node) },
    createElement(tag) { created.push(tag.toLowerCase()); return element(); },
    querySelectorAll(selector) {
      assert.equal(selector, 'form[data-intake-v2]');
      return fixtures.map(f => f.form);
    },
  };
  const turnstile = {
    render(slot, options) {
      renders.push({ slot, options });
      return 'widget-' + renders.length;
    },
  };
  const context = createContext({
    document, window: { ...element(), turnstile }, location: new URL(route, 'https://fixture.invalid'),
    URLSearchParams, performance, setTimeout, clearTimeout,
    sessionStorage: {
      getItem: key => key === 'hflaPlannerV2' ? JSON.stringify({ ...draft, at: Date.now() }) : null,
      setItem() {},
    },
  });
  const modules = new Map();
  function load(path) {
    assert.match(path, /^\/_astro\/[\w.-]+\.js$/);
    if (!modules.has(path)) modules.set(path, new SourceTextModule(read(path), { context, identifier: path }));
    return modules.get(path);
  }
  const root = load(entry);
  await root.link(ref => {
    assert.match(ref, /^\.\/[\w.-]+\.js$/);
    return load('/_astro/' + ref.slice(2));
  });
  await root.evaluate();
  assert.equal(created.filter(tag => tag === 'script').length, 1);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].async, true);
  assert.equal(scripts[0].src, origin + '/turnstile/v0/api.js?render=explicit');
  assert.equal(scripts[0].referrerPolicy, 'strict-origin');
  scripts[0].onload();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(created.filter(tag => tag === 'style').length, 0, 'first-party style injection');
  assert.equal(renders.length, forms.length);
  for (const { host, toggle } of fixtures) {
    assert.equal(toggle.hidden, dateType === 'date');
    const render = renders.find(r => r.slot === host.children[0]);
    assert.ok(render);
    assert.equal(render.options.sitekey, host.dataset.sitekey);
    assert.equal(render.options.action, 'intake_v2');
    assert.equal(render.options.size, host.clientWidth < 300 ? 'compact' : 'flexible');
    assert.equal(render.options['feedback-enabled'], false);
  }
}

for (const route of routes) {
  test(route + ' mounts each widget once without injecting a style element', () => mount(route, v2.read));
  test(route + ' also mounts safely with the text date fallback', () => mount(route, v2.read, 'text'));
}

test('reject a style element injected by the first-party module', async () => {
  const injection = ';document.querySelectorAll("form[data-intake-v2]")[0].append(document.createElement("style"));';
  await assert.rejects(mount(planner, path => v2.read(path) + (path.includes('/IntakeV2.') ? injection : '')),
    /first-party style injection/);
});
