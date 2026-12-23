import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { onRequestGet } from '../../functions/api/google-reviews.ts';

const preview = 'a1b2c3d4.happyfacesla.pages.dev';

beforeEach((t) => {
  const blocked = t.mock.method(globalThis, 'fetch', () => { throw new Error('Network disabled'); });
  t.after(() => assert.equal(blocked.mock.callCount(), 0));
});

function getReviews(host, env = {}, headers = {}) {
  const request = new Request(`https://${host}/api/google-reviews`, { headers });
  return onRequestGet({ env, request });
}

test('unconfigured deployment and branch previews serve an empty, uncached feed', async () => {
  for (const host of [preview, 'event-platform-demo.happyfacesla.pages.dev']) {
    for (const env of [{}, { GOOGLE_PLACES_API_KEY: 'synthetic' }, { GOOGLE_PLACES_PLACE_ID: 'synthetic' }]) {
      const response = await getReviews(host, env);
      assert.equal(response.status, 200, host);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), {
        reviews: [], rating: null, userRatingCount: null, googleMapsUri: null,
      });
    }
  }
});

test('production, Pages root and lookalikes retain the configuration error even with a forwarded host', async () => {
  for (const host of [
    'happyfacesla.com', 'www.happyfacesla.com', 'happyfacesla.pages.dev',
    'otherhappyfacesla.pages.dev', 'branch.other.pages.dev', `nested.${preview}`, `${preview}.example.org`,
  ]) {
    const response = await getReviews(host, {}, { 'x-forwarded-host': preview });
    assert.equal(response.status, 503, host);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      error: 'Google Places API not configured', reviews: [], rating: null, userRatingCount: null,
    });
  }
});

test('configured previews and production still use the edge cache', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else delete globalThis.caches;
  });
  globalThis.caches = { default: { match: async (key) => Response.json({ cached: key.url }) } };
  for (const host of [preview, 'happyfacesla.com', 'www.happyfacesla.com']) {
    const response = await getReviews(host, {
      GOOGLE_PLACES_API_KEY: 'synthetic', GOOGLE_PLACES_PLACE_ID: 'synthetic',
    });
    assert.deepEqual(await response.json(), { cached: `https://${host}/api/google-reviews` });
  }
});
