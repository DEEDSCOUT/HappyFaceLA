// Run after npm run build with node --test tests/seo-consistency.mjs.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'parse5';

const origin = 'https://happyfacesla.com';
const mapped = [
  '/', '/balloon-twisting-los-angeles/', '/booking-policy/', '/contact/',
  '/face-gems-face-jewelry-los-angeles/', '/face-painting-cost-los-angeles/',
  '/face-painting-los-angeles/', '/faq/', '/gallery/', '/glitter-tattoos-los-angeles/',
  '/hire-face-painter-los-angeles/', '/kids-birthday-party-entertainment-los-angeles/',
  '/packages/', '/plan-my-party/', '/pricing/', '/privacy-policy/', '/reviews/',
  '/services/', '/what-are-glitter-tattoos/',
];
const excluded = [
  '/booking-confirmed/', '/corporate-event-face-painting-los-angeles/',
  '/school-festival-face-painting-los-angeles/', '/share-your-experience/',
  '/service-areas/', '/service-areas/burbank/', '/service-areas/encino/',
  '/service-areas/glendale/', '/service-areas/los-angeles/', '/service-areas/pasadena/',
  '/service-areas/sherman-oaks/', '/service-areas/studio-city/',
];
const read = file => readFileSync(join('dist', file), 'utf8');
const locations = file => [...read(file).matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1].trim());
const attr = (node, name) => node.attrs?.find(a => a.name === name)?.value;
const normalize = text => text.replace(/\s+/g, ' ').trim();

function* walk(node) {
  yield node;
  for (const child of node.childNodes ?? []) yield* walk(child);
}

function visible(node) {
  for (let el = node; el; el = el.parentNode) {
    if (['script', 'style', 'template', 'noscript'].includes(el.tagName) ||
        attr(el, 'hidden') !== undefined || attr(el, 'aria-hidden') === 'true' ||
        /\bdisplay\s*:\s*none\b/i.test(attr(el, 'style') ?? '') ||
        attr(el, 'class')?.split(/\s+/).includes('hidden')) return false;
  }
  return true;
}

function text(node) {
  return normalize([...walk(node)].filter(n => n.nodeName === '#text' && visible(n))
    .map(n => n.value).join(''));
}

function* schemaObjects(value) {
  if (!value || typeof value !== 'object') return;
  if (value['@type']) yield value;
  for (const child of Object.values(value)) yield* schemaObjects(child);
}

test('built sitemap, indexing, canonicals and visible structured content agree', t => {
  const shards = readdirSync('dist').filter(f => /^sitemap-\d+\.xml$/.test(f));
  assert.deepEqual(locations('sitemap-index.xml').sort(), shards.map(f => origin + '/' + f).sort());
  const urls = shards.flatMap(locations);
  assert.equal(urls.length, 19);
  assert.deepEqual(urls.sort(), mapped.map(path => origin + path).sort());

  const files = readdirSync('dist', { recursive: true }).filter(f => f.endsWith('.html'));
  const noindex = [];
  let blocks = 0;
  let questions = 0;
  assert.ok(files.includes('404.html'));
  for (const file of files) {
    const route = '/' + file.replaceAll('\\', '/').replace(/index\.html$/, '');
    const nodes = [...walk(parse(read(file)))];
    const tags = name => nodes.filter(n => n.tagName === name);
    const meta = name => tags('meta').filter(n => (attr(n, 'name') ?? attr(n, 'property')) === name)
      .map(n => attr(n, 'content'));
    const canonical = tags('link').filter(n => attr(n, 'rel') === 'canonical').map(n => attr(n, 'href'));
    assert.equal(meta('robots').length, 1, route);
    const robots = meta('robots')[0].toLowerCase().split(/[,\s]+/);
    if (file === '404.html') {
      assert.deepEqual(robots.sort(), ['follow', 'noindex'], route);
      assert.deepEqual(canonical, [], route);
      assert.deepEqual(meta('og:url'), [], route);
      assert.ok(tags('h1').some(n => text(n) === '404'), route);
    } else if (mapped.includes(route)) {
      assert.deepEqual(canonical, [origin + route], route);
      assert.ok(robots.includes('index') && !robots.includes('noindex'), route);
    } else {
      assert.ok(robots.includes('noindex') && !robots.includes('index'), route);
      noindex.push(route);
    }

    const objects = [];
    for (const script of tags('script').filter(n => attr(n, 'type') === 'application/ld+json')) {
      const data = JSON.parse(script.childNodes.map(n => n.value).join(''));
      objects.push(...schemaObjects(data));
      blocks++;
    }
    const ofType = type => objects.filter(obj => [obj['@type']].flat().includes(type));
    for (const faq of ofType('FAQPage')) {
      assert.ok(faq.mainEntity.length > 0, route);
      for (const q of faq.mainEntity) {
        // A collapsed accordion still exposes its summary and expandable answer.
        const summary = tags('summary').find(n => text(n) === normalize(q.name));
        assert.ok(summary && summary.parentNode.tagName === 'details', route + ' missing ' + q.name);
        assert.ok([...walk(summary.parentNode)].some(n =>
          n.tagName === 'p' && text(n) === normalize(q.acceptedAnswer.text)), route + ' answer for ' + q.name);
        questions++;
      }
    }
    if (route === '/gallery/' || route === '/contact/') {
      const nav = tags('nav').find(n => attr(n, 'aria-label') === 'Breadcrumb');
      assert.ok(nav, route);
      const links = [...walk(nav)].filter(n => n.tagName === 'a' && visible(n));
      assert.deepEqual(links.map(link => attr(link, 'href')), ['/', route], route);
      const crumbs = ofType('BreadcrumbList');
      assert.equal(crumbs.length, 1, route);
      assert.deepEqual(crumbs[0].itemListElement, links.map((link, i) => ({
        '@type': 'ListItem', position: i + 1, name: text(link), item: new URL(attr(link, 'href'), origin).href,
      })), route);
    }
    if (route === '/gallery/') {
      const title = text(tags('title')[0]);
      const [description] = meta('description');
      for (const value of [title, description]) {
        for (const service of ['face painting', 'balloon twisting', 'face gems']) {
          assert.ok(value.toLowerCase().includes(service), route + ' missing ' + service);
        }
        assert.doesNotMatch(value, /glitter/i);
      }
      for (const key of ['og', 'twitter']) {
        assert.deepEqual(meta(key + ':title'), [title]);
        assert.deepEqual(meta(key + ':description'), [description]);
      }
    }
  }
  assert.equal(noindex.length, 12);
  assert.deepEqual(noindex.sort(), [...excluded].sort());
  assert.equal(files.length, mapped.length + excluded.length + 1);
  assert.ok(questions > 0, 'missing FAQ structured data');
  t.diagnostic(files.length + ' pages, ' + urls.length + ' mapped, ' + noindex.length +
    ' excluded plus 404, ' + blocks + ' JSON-LD blocks, ' + questions + ' matching FAQ pairs');
});
