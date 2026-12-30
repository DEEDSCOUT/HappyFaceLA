// node --permission --allow-fs-read=. tests/api/limited-json.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readSubmissionJson } from '../../src/lib/forms/submission-json.ts';
import { wrapNative } from '../../src/lib/forms/native-post.ts';
import { readJsonObject } from '../../src/lib/booking/availability-validation.ts';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequestPost as eligibility } from '../../functions/api/booking-eligibility.ts';
import { onRequest as meta } from '../../functions/api/meta-capi.ts';

// No sockets or large payloads. Zero prefetch makes each pull observable.
const encoder = new TextEncoder();
function fixture(chunks, headers = {}, path = 'lead', cancel) {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      const chunk = chunks[pulls++];
      if (!chunk) return controller.close();
      controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
    },
    cancel() { cancelled = true; return cancel?.(); },
  }, { highWaterMark: 0 });
  const request = new Request('https://forms.invalid/api/' + path, {
    method: 'POST', body, duplex: 'half',
    headers: { 'content-type': 'application/json; hfla-capture=2', ...headers },
  });
  return {
    request,
    stoppedAfter(expected) {
      assert.equal(pulls, expected);
      assert.equal(cancelled, true);
      assert.equal(request.body.locked, false);
    },
  };
}

test('the exact byte limit preserves original wire text across UTF-8 splits', async () => {
  const text = ' { "note": "é", "wave4": {"hint":"a:b"} }\n';
  const bytes = encoder.encode(text);
  const split = bytes.indexOf(0xc3) + 1;
  const { request } = fixture([bytes.slice(0, split), bytes.slice(split)], {
    'content-length': String(bytes.length),
  });
  assert.deepEqual(await readSubmissionJson(request, bytes.length), { input: JSON.parse(text), text });
});

test('duplicate escaped keys still discard optional evidence and preserve the wire text', async () => {
  const text = '{"wave4":{"hint":1,"\\u0068int":2},"note":"party"}';
  const { request } = fixture([text], { 'transfer-encoding': 'chunked' });
  assert.deepEqual(await readSubmissionJson(request), { input: { wave4: null, note: 'party' }, text });
});

test('native form adaptation measures the new JSON and preserves the receipt', async () => {
  const text = new URLSearchParams({
    intakeVersion: '2', inquiryType: 'general', source_page: '/contact/',
    specialRequests: 'Party café', consent: 'true',
  }).toString();
  const { request } = fixture([text], {
    'content-type': 'application/x-www-form-urlencoded', origin: 'https://forms.invalid',
    'content-length': String(encoder.encode(text).length),
  });
  let adapted;
  const response = await wrapNative(request, async converted => {
    adapted = await readSubmissionJson(converted);
    return Response.json({ ok: true, received: true, persisted: true, leadId: 'local' });
  });
  assert.equal(response.status, 200);
  assert.equal(adapted.input.specialRequests, 'Party café');
  assert.equal(adapted.input.consent, true);
  assert.equal(adapted.text, JSON.stringify(adapted.input));
});

test('booking keeps the distinction between malformed and non-object JSON', async () => {
  assert.deepEqual(await readJsonObject(fixture(['{']).request), { ok: false, error: 'Invalid JSON' });
  assert.deepEqual(await readJsonObject(fixture(['[]']).request), { ok: false, error: 'Invalid JSON object' });
  assert.deepEqual(await readJsonObject(fixture(['{}']).request, 2), { ok: true, value: {} });
});

test('the configured limit measures bytes, including split multibyte characters', async () => {
  const text = '{"note":"é"}';
  const source = fixture([text, ' ']);
  await assert.rejects(readSubmissionJson(source.request, text.length));
  source.stoppedAfter(1);
});

test('unknown length stops on the first chunk over budget even if cancellation is pending', async () => {
  // Pages can retain a second stream branch. Do not wait for the other reader.
  const source = fixture(['{', '}', ' ', '\n'], {}, 'lead', () => new Promise(() => {}));
  await assert.rejects(readSubmissionJson(source.request, 2));
  source.stoppedAfter(3);
});

test('booking stops on overflow without reading extra chunks', async () => {
  const source = fixture(['{}', ' ', '\n']);
  const result = await readJsonObject(source.request, 2);
  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
  source.stoppedAfter(2);
});

test('the declared length never permits additional bytes', async () => {
  const source = fixture(['{}', ' ', '\n'], { 'content-length': '2' });
  await assert.rejects(readSubmissionJson(source.request, 10));
  source.stoppedAfter(2);
});

test('a short stream cannot satisfy a longer declared length', async () => {
  const { request } = fixture(['{}'], { 'content-length': '3' });
  await assert.rejects(readSubmissionJson(request, 10));
});

test('an incomplete UTF-8 character in a value cannot silently become replacement text', async () => {
  const { request } = fixture(['{"note":"', Uint8Array.of(0xc3), '"}']);
  await assert.rejects(readSubmissionJson(request));
});

for (const [name, headers] of [
  ['over budget', { 'content-length': '3' }],
  ['non-decimal length', { 'content-length': '2.0' }],
  ['ambiguous framing', { 'content-length': '2', 'transfer-encoding': 'chunked' }],
  ['unsupported transfer coding', { 'transfer-encoding': 'gzip' }],
]) {
  test(name + ' is rejected before any stream pull', async () => {
    const source = fixture(['{}'], headers);
    await assert.rejects(readSubmissionJson(source.request, 2));
    source.stoppedAfter(0);
  });
}

for (const [path, handler, kib] of [
  ['lead', lead, 128], ['quote-request', quote, 128],
  ['booking-eligibility', eligibility, 16], ['meta-capi', meta, 16],
]) {
  for (const [status, headers] of [
    [413, { 'content-length': String(kib * 1024 + 1) }],
    [415, { 'content-encoding': 'gzip' }],
    [400, { 'content-length': 'bad' }],
  ]) {
    test(path + ' returns ' + status + ' before reading invalid body metadata', async () => {
      const source = fixture(['{}'], headers, path);
      const response = await handler({ request: source.request, env: {} });
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const result = await response.json();
      assert.equal(result.ok, false);
      if (path === 'quote-request') {
        assert.equal(result.persisted, false);
        assert.equal(result.received, false);
      }
      source.stoppedAfter(0);
    });
  }
}

test('the Meta stub stays inert with an ordinary JSON object', async () => {
  const { request } = fixture(['{}'], {}, 'meta-capi');
  const response = await meta({ request, env: {} });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.mode, 'stub');
  assert.equal(result.received, true);
});
