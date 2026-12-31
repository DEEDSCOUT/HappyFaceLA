import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequestGet } from '../../functions/api/google-reviews.ts';

const env = { GOOGLE_PLACES_API_KEY: 'synthetic', GOOGLE_PLACES_PLACE_ID: 'fixture-place' };
const endpoint = 'https://happyfacesla.com/api/google-reviews';
const ttl = 'public, max-age=21600, s-maxage=21600';

function fixture(t, provider = () => Response.json({ reviews: [] })) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else delete globalThis.caches;
  });
  const entries = new Map();
  const reads = [], writes = [];
  globalThis.caches = { default: {
    async match(key) {
      reads.push(key.url);
      return entries.get(key.url)?.clone();
    },
    async put(key, response) {
      writes.push(key.url);
      entries.set(key.url, response);
    },
  } };
  const upstream = t.mock.method(globalThis, 'fetch', provider);
  return { entries, reads, writes, upstream };
}

function get(url) {
  return onRequestGet({ request: new Request(url), env });
}

test('ordinary query variants share one six-hour entry with the original review format', async (t) => {
  const { reads, writes, upstream } = fixture(t, () => Response.json({
    rating: 4.8, userRatingCount: 3, googleMapsUri: 'https://maps.google.com/',
    reviews: [{ rating: 5, originalText: { text: 'Fixture' }, authorAttribution: { displayName: 'Reviewer' } }],
    internal: 'unused provider field',
  }));
  const urls = [endpoint + '?lang=en', endpoint, endpoint + '?source=home&lang=en'];
  const responses = [];
  for (const url of urls) responses.push(await get(url));
  assert.equal(upstream.mock.callCount(), 1);
  assert.deepEqual(reads, urls.map(() => endpoint));
  assert.deepEqual(writes, [endpoint]);
  const cachedAt = (await responses[0].clone().json()).cachedAt;
  assert.ok(Number.isFinite(Date.parse(cachedAt)));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), ttl);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await response.json(), {
      placeId: env.GOOGLE_PLACES_PLACE_ID, cachedAt,
      rating: 4.8, userRatingCount: 3, googleMapsUri: 'https://maps.google.com/',
      reviews: [{ rating: 5, authorName: 'Reviewer', authorPhotoUri: null,
        relativeTime: '', text: 'Fixture', publishTime: '' }],
    });
  }
});

test('a query reuses a previously cached clean URL without fetching or overwriting', async (t) => {
  const { entries, writes, upstream } = fixture(t);
  const feed = { placeId: env.GOOGLE_PLACES_PLACE_ID, rating: 5, reviews: [{ text: 'Cached' }] };
  entries.set(endpoint, Response.json(feed, { headers: { 'cache-control': ttl } }));
  const response = await get(endpoint + '?source=gallery');
  assert.deepEqual(await response.json(), feed);
  assert.equal(upstream.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});

test('the fixed reviews path keeps each configured origin separate', async (t) => {
  const { reads, writes, upstream } = fixture(t);
  const keys = [endpoint, 'https://www.happyfacesla.com/api/google-reviews',
    'https://branch.happyfacesla.pages.dev/api/google-reviews'];
  for (const key of keys) {
    assert.equal((await get(key + '/?lang=en')).status, 200);
    assert.equal((await get(key)).status, 200);
  }
  assert.deepEqual(reads, keys.flatMap(key => [key, key]));
  assert.deepEqual(writes, keys);
  assert.equal(upstream.mock.callCount(), keys.length);
});

test('provider failures keep their sanitized no-store fallback and allow a fresh attempt', async (t) => {
  const { upstream, writes } = fixture(t, () => { throw new Error('provider detail'); });
  for (const status of [429, 503]) {
    upstream.mock.mockImplementationOnce(() => new Response('provider detail', { status }));
    const response = await get(endpoint);
    assert.equal(response.status, status === 429 ? 429 : 502);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error: 'Places API ' + status, reviews: [] });
  }
  const failed = await get(endpoint);
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await failed.json(), { error: 'Upstream fetch failed', reviews: [] });
  assert.deepEqual(writes, []);
  upstream.mock.mockImplementationOnce(() => Response.json({ reviews: [] }));
  const recovered = await get(endpoint);
  assert.equal(recovered.status, 200);
  assert.deepEqual(writes, [endpoint]);
  assert.equal(upstream.mock.callCount(), 4);
});
