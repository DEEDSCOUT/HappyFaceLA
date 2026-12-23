import assert from 'node:assert/strict';
import { test } from 'node:test';
import { policyForHtml } from '../../scripts/compile-csp.mjs';
import { verifyV2Challenge } from '../../src/lib/forms/challenge-v2.ts';
import { createWidget } from '../../src/lib/forms/widget-v2.ts';

const origin = 'https://challenges.cloudflare.com';
const hostname = 'preview.example.test';
const request = new Request('https://' + hostname + '/api/lead', { method: 'POST' });
const env = { TURNSTILE_HOSTNAME: hostname, TURNSTILE_SECRET_KEY: 'synthetic-binding' };
const payload = { 'cf-turnstile-response': 'synthetic-response', unrelated: 'excluded' };
const valid = { success: true, hostname, action: 'intake_v2', 'error-codes': [] };

async function expectFailure(result, status) {
  assert.equal(result?.status, status);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), {
    ok: false, received: false, persisted: false, conversion_eligible: false,
    ownerNotificationQueued: false, ownerNotificationSent: false, sheetWritten: false, crmPosted: false,
    error: status === 403 ? 'verification_required' : 'verification_unavailable',
    message: status === 403 ? 'Please complete the security check again.'
      : 'The security check is unavailable. Please try again later.',
  });
}

test('missing bindings, invalid tokens and unpinned request hosts fail before egress', async t => {
  const blocked = t.mock.method(globalThis, 'fetch', async () => { throw Error('Offline'); });
  for (const config of [
    {}, { TURNSTILE_HOSTNAME: hostname }, { TURNSTILE_SECRET_KEY: env.TURNSTILE_SECRET_KEY },
    { ...env, TURNSTILE_HOSTNAME: '*.example.test' }, { ...env, TURNSTILE_SECRET_KEY: ' ' },
    { ...env, TURNSTILE_SECRET_KEY: '1x' + '0'.repeat(31) + 'AA' },
  ]) await expectFailure(await verifyV2Challenge(request, config, payload), 503);
  for (const token of [null, undefined, 1, [], {}, '', ' ', 'a b', 'a'.repeat(2049)]) {
    await expectFailure(await verifyV2Challenge(request, env, { 'cf-turnstile-response': token }), 403);
  }
  const other = new Request('https://other.example.test/api/lead', { headers: { host: hostname } });
  await expectFailure(await verifyV2Challenge(other, env, payload), 403);
  assert.equal(blocked.mock.callCount(), 0);
});

test('sends only the required fields to Siteverify and honors provider replay denial', async t => {
  let redeemed = false;
  const post = t.mock.method(globalThis, 'fetch', async () => {
    if (redeemed) return Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] });
    redeemed = true;
    return Response.json(valid);
  });
  assert.equal(await verifyV2Challenge(request, env, payload), null);
  await expectFailure(await verifyV2Challenge(request, env, payload), 403);
  assert.equal(post.mock.callCount(), 2);
  for (const { arguments: [url, init] } of post.mock.calls) {
    assert.equal(url, origin + '/turnstile/v0/siteverify');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual([...init.body], [['secret', env.TURNSTILE_SECRET_KEY], ['response', payload['cf-turnstile-response']]]);
  }
});

test('positive responses must match both the environment hostname and the v2 action exactly', async t => {
  let result;
  t.mock.method(globalThis, 'fetch', async () => Response.json(result));
  for (const fields of [
    { hostname: undefined }, { hostname: 'other.' + hostname }, { action: 'other' },
    { action: undefined }, { success: false }, { 'error-codes': ['invalid-input-response'] },
  ]) {
    result = { ...valid, ...fields };
    await expectFailure(await verifyV2Challenge(request, env, payload), 403);
  }
});

test('network, redirect, provider and malformed responses fail closed without exposing details', async t => {
  let reply;
  t.mock.method(globalThis, 'fetch', async () => reply());
  for (reply of [
    () => { throw Error('Provider failure'); },
    () => Response.redirect('https://other.example.test/', 307),
    () => Response.json(valid, { status: 202 }),
    () => Response.json(valid, { status: 500 }),
    () => new Response('not JSON'), () => Response.json(null),
    () => Response.json({ ...valid, success: 'true' }),
    () => Response.json({ ...valid, 'error-codes': 'bad' }),
    () => Response.json({ success: false, 'error-codes': ['invalid-input-secret'] }),
    () => Response.json({ success: false, 'error-codes': ['internal-error'] }),
  ]) await expectFailure(await verifyV2Challenge(request, env, payload), 503);
});

test('only a keyed widget nested in a v2 form changes script-src and frame-src', () => {
  const base = policyForHtml('');
  const marker = '<div data-challenge data-sitekey="fixture"></div>';
  for (const html of [
    '<form>' + marker + '</form>', '<form data-intake-v2></form>' + marker,
    '<form data-intake-v2><div data-challenge data-sitekey=" "></div></form>',
    '<form data-intake-v2><div data-sitekey="fixture"></div></form>',
  ]) assert.equal(policyForHtml(html), base);
  assert.equal(policyForHtml('<form data-intake-v2><section>' + marker + '</section></form>'),
    base.replace("frame-src 'none'", 'frame-src ' + origin).replace("script-src 'self'", "script-src 'self' " + origin));
  assert.throws(() => policyForHtml('<script src="' + origin + '/turnstile/v0/api.js"></script>'));
});

test('local preview without a key stays offline, v1 is untouched, and hidden steps load lazily', async t => {
  const scripts = [];
  const node = () => ({
    replaceChildren(...children) { this.children = children; },
    setAttribute() {}, addEventListener() {}, remove() {},
  });
  let visible = false;
  const mount = { ...node(), dataset: {}, clientWidth: 280, getClientRects: () => visible ? [{}] : [] };
  const form = { matches: () => true, querySelector: () => mount };
  const api = { render: t.mock.fn(() => 'fixture-id'), reset: t.mock.fn() };
  const globals = {
    location: { hostname: 'localhost' }, window: { turnstile: api },
    document: { createElement: node, head: { append: script => scripts.push(script) } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  createWidget({ ...form, matches: () => false }).show();
  assert.equal(mount.textContent, undefined);
  const local = createWidget(form);
  local.show();
  assert.match(mount.textContent, /Local preview only/);
  assert.equal(local.token(), '');
  mount.dataset.sitekey = 'fixture';
  const widget = createWidget(form);
  widget.show();
  assert.equal(scripts.length, 0);
  visible = true;
  widget.show();
  widget.show();
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, origin + '/turnstile/v0/api.js?render=explicit');
  scripts[0].onerror();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(widget.token(), '');
  widget.reset();
  scripts[1].onload();
  await new Promise(resolve => setImmediate(resolve));
  widget.show();
  assert.equal(api.render.mock.callCount(), 1);
  const [, options] = api.render.mock.calls[0].arguments;
  assert.equal(options.size, 'compact');
  assert.equal(options.action, valid.action);
  assert.equal(options['feedback-enabled'], false);
  for (const callback of ['error-callback', 'expired-callback', 'timeout-callback', 'unsupported-callback']) {
    options.callback('fixture-response');
    assert.equal(widget.token(), 'fixture-response');
    options[callback]();
    options.callback('stale-response');
    assert.equal(widget.token(), '');
    widget.reset();
  }
  options.callback('fixture-response');
  widget.reset();
  assert.equal(widget.token(), '');
  assert.equal(api.reset.mock.callCount(), 5);
  assert.equal(scripts.length, 2);
});
