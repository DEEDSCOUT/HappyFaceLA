import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../../functions/api/testimonial.ts';

const origin = 'https://site.example.test';
const form = {
  first_name: 'Sample', last_initial: '', city_or_area: 'Test City', event_type: 'Other',
  services_booked: ['face-painting'], testimonial_text: 'Thanks for the face painting!',
  consent_to_publish: true, consent_to_publish_details: true,
  contact_email_or_phone: 'fixture@example.test', photo_filename: '',
  source_page: '/share-your-experience/', honeypot: '',
};

function fixture(t, ip) {
  const notify = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  async function send(body, requestOrigin = origin) {
    const request = new Request(origin + '/api/testimonial', {
      method: 'POST', body, duplex: 'half',
      headers: {
        origin: requestOrigin, 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', 'cf-connecting-ip': ip,
      },
    });
    const response = await onRequest({ request, env: { TESTIMONIAL_WEBHOOK_URL: 'https://notify.example.test/' } });
    return { request, response };
  }
  return { send, notify };
}

test('a different port is cross-origin even with same-origin fetch metadata', async t => {
  const { send, notify } = fixture(t, '192.0.2.201');
  const { request, response } = await send(JSON.stringify(form), origin + ':8443');
  assert.equal(response.status, 403);
  assert.equal(request.bodyUsed, false);
  assert.equal(notify.mock.callCount(), 0);
});

test('a final streamed byte beyond 32 KiB rejects otherwise valid JSON without a declared length', async t => {
  const { send, notify } = fixture(t, '192.0.2.202');
  const bytes = new TextEncoder().encode(JSON.stringify(form).padEnd(32 * 1024 + 1));
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, -1));
      controller.enqueue(bytes.subarray(-1));
      controller.close();
    },
  });
  const { response } = await send(body);
  assert.equal(response.status, 413);
  assert.equal(notify.mock.callCount(), 0);
});

test('malformed honeypot fails closed while the empty form field permits one notification', async t => {
  const { send, notify } = fixture(t, '192.0.2.203');
  const invalid = await send(JSON.stringify({ ...form, honeypot: [] }));
  assert.equal(invalid.response.status, 400);
  assert.equal(notify.mock.callCount(), 0);
  const valid = await send(JSON.stringify(form));
  assert.equal(valid.response.status, 200);
  assert.equal((await valid.response.json()).ok, true);
  assert.equal(notify.mock.callCount(), 1);
});

test('omitted and whitespace-only honeypots never reach the notification service', async t => {
  const { send, notify } = fixture(t, '192.0.2.204');
  const missing = await send(JSON.stringify({ ...form, honeypot: undefined }));
  assert.equal(missing.response.status, 400);
  const filled = await send(JSON.stringify({ ...form, honeypot: '  ' }));
  assert.equal(filled.response.status, 200);
  assert.equal(notify.mock.callCount(), 0);
});
