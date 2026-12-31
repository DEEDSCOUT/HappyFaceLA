import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as testimonial } from '../../functions/api/testimonial.ts';
import { createFixedWindowLimiter } from '../../src/lib/forms/fixed-window-limit.ts';

const capacity = 4_096;
const ip = index => '2001:db8::' + index.toString(16);

test('new IPs evict in insertion order and never grow the map beyond capacity', t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const limiter = createFixedWindowLimiter(2);
  for (let i = 1; i <= capacity; i++) {
    assert.equal(limiter.isRateLimited(ip(i)), false);
    assert.equal(limiter.size, i);
  }
  // Neither an accepted hit nor a denial may reorder or evict a window.
  assert.equal(limiter.isRateLimited(ip(1)), false);
  assert.equal(limiter.isRateLimited(ip(1)), true);
  assert.equal(limiter.isRateLimited(ip(capacity + 1)), false);
  assert.equal(limiter.isRateLimited(ip(2)), false);
  assert.equal(limiter.isRateLimited(ip(2)), true);
  assert.equal(limiter.isRateLimited(ip(1)), false);
  for (let i = capacity + 2; i <= capacity * 4; i++) {
    assert.equal(limiter.isRateLimited(ip(i)), false);
    assert.equal(limiter.size, capacity);
  }
  now = 60_001;
  assert.equal(limiter.isRateLimited(ip(1)), false);
  assert.equal(limiter.size, 1);
});

test('one request prunes all expired windows while preserving active counts', t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const limiter = createFixedWindowLimiter(1);
  for (let i = 1; i <= 3; i++) {
    now = i;
    assert.equal(limiter.isRateLimited(ip(i)), false);
  }
  now = 60_003;
  assert.equal(limiter.isRateLimited(ip(3)), true);
  assert.equal(limiter.size, 1);
  now++;
  assert.equal(limiter.isRateLimited(ip(3)), false);
  assert.equal(limiter.size, 1);
});

for (const [route, handler, limit] of [['lead', lead, 6], ['testimonial', testimonial, 4]]) {
  test(route + ' preserves check order, per-IP threshold, 429 body and strict expiry', async t => {
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected fetch'));
    const origin = 'https://forms.invalid';
    async function check(index, status, contentType = 'application/json') {
      // JSON null stops at payload validation with no storage or delivery.
      const request = new Request(origin + '/api/' + route, {
        method: 'POST', body: 'null',
        headers: { origin, 'cf-connecting-ip': ip(index), 'content-type': contentType },
      });
      const response = await handler({ request, env: {} });
      assert.equal(response.status, status);
      assert.equal(request.bodyUsed, status === 400);
      if (status === 429) {
        assert.deepEqual(await response.json(), { ok: false, error: 'Too many requests' });
      }
    }
    await check(1, 415, 'text/plain');
    await check(1, 400);
    now = 30_000;
    for (let i = 1; i < limit; i++) await check(1, 400);
    await check(1, 429);
    await check(1, 415, 'text/plain');
    await check(2, 400);
    now = 60_000;
    await check(1, 429);
    now++;
    await check(1, 400);
    // IP 2 opened first in the remaining FIFO, followed by IP 1's fresh window.
    for (let i = 1; i < limit; i++) await check(1, 400);
    for (let i = 3; i <= capacity; i++) await check(i, 400);
    await check(1, 429);
    await check(capacity + 1, 400);
    await check(1, 429);
    await check(capacity + 2, 400);
    await check(1, 400);
    assert.equal(outbound.mock.callCount(), 0);
  });
}
