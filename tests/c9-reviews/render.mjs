import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const component = new URL('../../src/components/sections/GoogleReviewsSection.astro', import.meta.url);
const source = await readFile(component, 'utf8');
const script = stripTypeScriptTypes(source.match(/<script>([\s\S]+?)<\/script>/)[1]);
const review = {
  authorName: ' alice <Smith>', rating: 5, relativeTime: 'today',
  text: '<img src="unsafe">', authorPhotoUri: 'https://photos.invalid/avatar.jpg',
};

async function render(payload, ok = true) {
  const list = {}, link = { hidden: true }, rating = {};
  const nodes = { '[data-google-reviews-list]': list, '[data-google-reviews-link]': link, '[data-google-reviews-rating]': rating };
  const section = { hidden: true, dataset: { limit: '3' }, querySelector: key => nodes[key] };
  const requests = [];
  await runInNewContext(script + '\nrender()', {
    URL,
    document: { readyState: 'loading', addEventListener() {}, querySelector: () => section },
    fetch: async url => { requests.push(url); return { ok, json: async () => payload }; },
  });
  assert.deepEqual(requests, ['/api/google-reviews']);
  return { section, link, rating, html: list.innerHTML };
}

test('reviews use local text avatars, retain escaped attribution and respect the card limit', async () => {
  const googleMapsUri = 'https://maps.google.com/?cid=123';
  const { section, link, rating, html } = await render({
    googleMapsUri, rating: 4.8, userRatingCount: 40,
    reviews: [null, review, { ...review, authorName: ' ', authorPhotoUri: null }, { ...review, authorName: '<' }, review],
  });
  assert.equal(section.hidden, false);
  assert.equal(link.hidden, false);
  assert.equal(link.href, googleMapsUri);
  assert.match(rating.textContent, /4\.8 .*40 Google reviews/);
  assert.deepEqual([...html.matchAll(/<span data-google-review-avatar aria-hidden="true"[^>]*>(.*?)<\/span>/g)].map(m => m[1]), ['A', '?', '&lt;']);
  assert.match(html, /alice &lt;Smith&gt;/);
  assert.match(html, /today · Google/);
  assert.doesNotMatch(html, /<img|photos\.invalid/i);
});

test('invalid links stay hidden without discarding reviews', async () => {
  for (const googleMapsUri of [null, '#', 'javascript:void(0)', 'http://maps.google.com/', 'https://maps.google.com.example.org/', 'https://www.google.com/other']) {
    const { section, link } = await render({ googleMapsUri, reviews: [review] });
    assert.equal(section.hidden, false);
    assert.deepEqual(link, { hidden: true });
  }
});

test('empty, malformed and unavailable feeds do not display a placeholder', async () => {
  for (const payload of [null, {}, { reviews: [] }, { reviews: [null, {}] }]) {
    assert.equal((await render(payload)).section.hidden, true);
  }
  assert.equal((await render({ reviews: [review] }, false)).section.hidden, true);
});
