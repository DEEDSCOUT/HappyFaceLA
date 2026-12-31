import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { readSubmissionJson } from '../../src/lib/forms/submission-json.ts';

const limit = 128 * 1024;
// Valid JSON with exactly 128 KiB of characters, but one extra byte in UTF-8.
const text = JSON.stringify({ note: 'é' }).padStart(limit, ' ');
const bytes = new TextEncoder().encode(text);

test('submission JSON accepts the full default byte budget', async () => {
  const request = new Request('https://forms.invalid/api/lead', { method: 'POST', body: bytes.slice(1) });
  assert.equal(bytes.length - 1, limit);
  assert.deepEqual(await readSubmissionJson(request), { input: { note: 'é' }, text: text.slice(1) });
});

for (const [path, handler] of [['lead', lead], ['quote-request', quote]]) {
  test(path + ' stops at the first byte over 128 KiB without a declared length', async () => {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(bytes.subarray(0, limit));
        else if (pulls === 2) controller.enqueue(bytes.subarray(limit));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const request = new Request('https://forms.invalid/api/' + path, {
      method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json; hfla-capture=2' },
    });
    assert.equal(request.headers.has('content-length'), false);
    const response = await handler({ request, env: {} });
    assert.equal(response.status, 413);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).ok, false);
    assert.equal(pulls, 2);
    assert.equal(cancelled, true);
    assert.equal(request.body.locked, false);
  });
}
