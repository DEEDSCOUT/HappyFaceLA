import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { onRequestGet } from '../../functions/api/google-reviews.ts';

test('random query names and values reuse one Google Reviews fill, even on the first request', async (t) => {
  const endpoint = 'https://reviews.invalid/api/google-reviews';
  const env = { GOOGLE_PLACES_API_KEY: 'synthetic', GOOGLE_PLACES_PLACE_ID: 'fixture-place' };
  const upstream = t.mock.method(globalThis, 'fetch', () =>
    Response.json({ rating: 5, reviews: [{ text: { text: 'Fixture' } }] }));

  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else delete globalThis.caches;
  });
  const entries = new Map();
  const reads = [], writes = [];
  globalThis.caches = { default: {
    async match(key) {
      reads.push([key.method, key.url]);
      return entries.get(key.url)?.clone();
    },
    async put(key, response) {
      writes.push([key.method, key.url]);
      entries.set(key.url, response);
    },
  } };

  const queries = Array.from({ length: 32 }, () => `?${randomUUID()}=${randomUUID()}`);
  queries.push('?refresh=1&refresh=2&placeId=other', '?lang=es%26limit%3D1&limit=', '');
  let firstFeed;
  for (const query of queries) {
    const request = new Request(endpoint + query, { headers: { accept: 'application/json' } });
    const response = await onRequestGet({ request, env });
    assert.equal(response.status, 200);
    const feed = await response.json();
    firstFeed ??= feed;
    assert.deepEqual(feed, firstFeed);
  }
  assert.equal(firstFeed.reviews[0].text, 'Fixture');
  assert.deepEqual(reads, queries.map(() => ['GET', endpoint]));
  assert.deepEqual(writes, [['GET', endpoint]]);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(upstream.mock.calls[0].arguments[0], 'https://places.googleapis.com/v1/places/fixture-place');
});
