import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../../functions/api/testimonial.ts';

const origin = 'https://website.example.test';
const destination = 'https://feedback.example.test/owner';
const fallback = 'https://crm.example.test/owner';
const env = { TESTIMONIAL_WEBHOOK_URL: destination, CRM_WEBHOOK_URL: fallback };
const services = ['face-painting', 'balloon-twisting', 'glitter-tattoos', 'face-gems'];
const events = ['Kids Birthday Party', 'Corporate Event', 'School / Festival', 'Private Party', 'Wedding', 'Other'];
const payload = {
  first_name: 'Renée', last_initial: 'A', city_or_area: 'Sample City', event_type: events[0],
  services_booked: services, testimonial_text: 'We loved the balloons!\nThank you.',
  consent_to_publish: true, consent_to_publish_details: true,
  contact_email_or_phone: 'private@example.test', photo_filename: 'family photo.jpg',
  source_page: '/share-your-experience/', honeypot: '',
};
let nextIp = 1;

// Use the real Pages route. All external effects terminate in this local fixture.
function fixture(t, { settings = env, status = 204, echo = false, fail = false } = {}) {
  const logs = [];
  for (const level of ['log', 'warn', 'info', 'error']) {
    t.mock.method(console, level, (...args) => logs.push(args.map(String).join(' ')));
  }
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    if (fail) throw new Error(destination + ' ' + payload.contact_email_or_phone);
    return new Response(echo ? payload.contact_email_or_phone : null, { status });
  });
  const ip = '192.0.2.' + nextIp++;
  async function send(changes = {}, { method = 'POST', headers = {}, body } = {}) {
    const h = new Headers({ origin, 'cf-connecting-ip': ip, 'content-type': 'application/json' });
    for (const [key, value] of Object.entries(headers)) {
      if (value === null) h.delete(key);
      else h.set(key, value);
    }
    const request = new Request(origin + '/api/testimonial', {
      method, headers: h, body: method === 'GET' ? undefined : body ?? JSON.stringify({ ...payload, ...changes }),
    });
    const response = await onRequest({ request, env: settings });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.ok(!JSON.stringify(data).includes(payload.contact_email_or_phone));
    return { status: response.status, data };
  }
  return { send, calls, logs };
}

test('the public form receives its ID only after the preferred owner webhook acknowledges a New entry', async t => {
  const { send, calls } = fixture(t, { settings: { ...env, CRM_WEBHOOK_SECRET: crypto.randomUUID() } });
  const { status, data } = await send({ first_name: '  Renée  ' });
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, destination);
  assert.equal(init.method, 'POST');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('x-lead-source'), 'happyfacesla-testimonial');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.match(headers.get('x-signature-sha256'), /^[0-9a-f]{64}$/);
  const owner = JSON.parse(init.body);
  assert.match(owner.submissionId, /^[0-9a-f-]{36}$/);
  assert.equal(new Date(owner.submittedAt).toISOString(), owner.submittedAt);
  assert.deepEqual(data, { ok: true, submissionId: owner.submissionId });
  assert.deepEqual(owner, {
    submissionId: data.submissionId, submittedAt: owner.submittedAt, type: 'testimonial', status: 'New',
    public: {
      first_name: payload.first_name, last_initial: payload.last_initial, city_or_area: payload.city_or_area,
      event_type: payload.event_type, services_booked: services, testimonial_text: payload.testimonial_text,
      photo_filename: payload.photo_filename,
    },
    private: { contact_email_or_phone: payload.contact_email_or_phone },
    consent: {
      consent_to_publish: true, consent_to_publish_details: true,
      consent_method: 'Website form — /share-your-experience/', consent_date: owner.submittedAt,
    },
    source_page: payload.source_page,
  });
});

for (const event of events) {
  test('optional fields, phone, a single service and full length text for ' + event, async t => {
    const { send, calls } = fixture(t, { settings: { CRM_WEBHOOK_URL: fallback } });
    const { status, data } = await send({
      event_type: event, services_booked: [services[0]], last_initial: undefined, photo_filename: '',
      contact_email_or_phone: '(202) 555-0137 ext. 4', testimonial_text: '楽'.repeat(2000),
    }, { headers: { 'content-type': 'Application/JSON; charset=UTF-8', 'sec-fetch-site': 'same-origin' } });
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, fallback);
    const owner = JSON.parse(calls[0].init.body);
    assert.equal(owner.public.last_initial, null);
    assert.equal(owner.public.photo_filename, null);
    assert.equal(owner.public.event_type, event);
    assert.equal(owner.public.testimonial_text, '楽'.repeat(2000));
    assert.deepEqual(owner.public.services_booked, [services[0]]);
    assert.equal(owner.private.contact_email_or_phone, '(202) 555-0137 ext. 4');
  });
}

test('the owner receives only the canonical testimonial source and no extra form fields', async t => {
  const { send, calls } = fixture(t);
  const { status } = await send({ source_page: '/other/', status: 'Approved', extra: 'ignored' });
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  const owner = JSON.parse(calls[0].init.body);
  assert.equal(owner.source_page, payload.source_page);
  assert.equal(owner.status, 'New');
  assert.ok(!('extra' in owner));
});

for (const [name, options, expected] of [
  ['GET', { method: 'GET' }, 405],
  ['missing origin', { headers: { origin: null } }, 403],
  ['opaque origin', { headers: { origin: 'null' } }, 403],
  ['other origin', { headers: { origin: 'https://other.example.test' } }, 403],
  ['other fetch site', { headers: { 'sec-fetch-site': 'same-site' } }, 403],
  ['other media type', { headers: { 'content-type': 'text/plain' } }, 415],
  ['other JSON subtype', { headers: { 'content-type': 'application/json-seq' } }, 415],
  ['incomplete JSON', { body: '{' }, 400],
  ['null body', { body: 'null' }, 400],
  ['array body', { body: '[]' }, 400],
  ['conflicting publication choice', { body: '{"consent_to_publish":false,' + JSON.stringify(payload).slice(1) }, 400],
  ['too many bytes', { body: JSON.stringify(payload).padEnd(32 * 1024 + 1) }, 413],
]) {
  test('no delivery for ' + name, async t => {
    const { send, calls } = fixture(t);
    const { status, data } = await send({}, options);
    assert.equal(status, expected);
    assert.equal(data.ok, false);
    assert.equal(calls.length, 0);
  });
}

for (const [field, values] of Object.entries({
  first_name: ['', 1], last_initial: ['AB', {}], city_or_area: [' ', ['City']],
  event_type: ['Unknown', [events[0]]],
  services_booked: [[], [services[0], 1], ['unknown'], [services[0], services[0]]],
  testimonial_text: ['x'.repeat(2001), {}], contact_email_or_phone: [' ', [payload.contact_email_or_phone]],
  photo_filename: [42], consent_to_publish: [false, 'true', [true]], consent_to_publish_details: [false, 'on', 1],
})) {
  for (const [i, value] of values.entries()) {
    test('correctable field error for ' + field + ' case ' + (i + 1), async t => {
      const { send, calls } = fixture(t);
      const { status, data } = await send({ [field]: value });
      assert.equal(status, 400);
      assert.equal(data.ok, false);
      assert.ok(data.errors[field]);
      assert.equal(calls.length, 0);
    });
  }
}

test('filled honeypot receives its existing inert response without delivering', async t => {
  const { send, calls } = fixture(t);
  const { status, data } = await send({ honeypot: 'filled' });
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.ok(data.submissionId);
  assert.equal(calls.length, 0);
});

test('the fifth submission within the same local interval stays limited', async t => {
  const { send, calls } = fixture(t);
  for (let i = 0; i < 4; i++) assert.equal((await send()).status, 200);
  const { status, data } = await send();
  assert.equal(status, 429);
  assert.equal(data.ok, false);
  assert.equal(calls.length, 4);
});

for (const [name, settings, expected, count] of [
  ['unconfigured', { settings: {} }, 500, 0],
  ['invalid destination', { settings: { TESTIMONIAL_WEBHOOK_URL: 'invalid' } }, 500, 0],
  ['receiver rejected', { status: 503 }, 502, 1],
  ['receiver unavailable', { fail: true }, 500, 1],
]) {
  test('no receipt or retry when ' + name, async t => {
    const { send, calls } = fixture(t, settings);
    const { status, data } = await send();
    assert.equal(status, expected);
    assert.equal(data.ok, false);
    assert.ok(data.error);
    assert.ok(!('submissionId' in data));
    assert.equal(calls.length, count);
  });
}

for (const [name, options] of [
  ['success', { status: 200, echo: true }],
  ['rejection', { status: 400, echo: true }],
  ['transport error', { fail: true }],
]) {
  test('no webhook address or private contact in logs on ' + name, async t => {
    const { send, calls, logs } = fixture(t, options);
    await send();
    assert.equal(calls.length, 1);
    assert.ok(!logs.join(' ').includes(payload.contact_email_or_phone));
    assert.ok(!logs.join(' ').includes(new URL(destination).host));
  });
}
