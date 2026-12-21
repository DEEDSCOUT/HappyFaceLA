const encoder = new TextEncoder();
const limit = 512 * 1024;
const fresh = stamp => Math.abs(Math.floor(Date.now() / 1000) - Number(stamp)) <= 300;

export const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const stripeId = (value, prefix) => typeof value === 'string' && value.startsWith(prefix) &&
  /^[A-Za-z0-9_]{1,128}$/.test(value.slice(prefix.length));

export async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

// No decoding, JSON parsing, provider calls or storage before the MAC check.
// Stripe can include several v1 signatures while rotating an endpoint secret.
export async function authenticate(request, secret) {
  const headers = request.headers;
  if (headers.has('stripe-account') || headers.has('stripe-context')) return { status: 400 };
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type')) ||
      (headers.has('content-encoding') && headers.get('content-encoding') !== 'identity')) return { status: 415 };
  const header = headers.get('stripe-signature');
  if (!header || header.length > 1024) return { status: 400 };
  const signatures = [];
  let stamp;
  for (const field of header.split(',')) {
    const pair = /^([A-Za-z0-9_-]+)=([!-~]+)$/.exec(field.trim());
    if (!pair) return { status: 400 };
    const [, name, value] = pair;
    if (name === 't') {
      if (stamp || !/^[1-9]\d{9}$/.test(value)) return { status: 400 };
      stamp = value;
    } else if (name === 'v1') {
      if (!hash(value)) return { status: 400 };
      signatures.push(Uint8Array.from(value.match(/../g), hex => parseInt(hex, 16)));
    }
  }
  if (!stamp || !fresh(stamp) || !signatures.length || !request.body) return { status: 400 };
  const length = headers.get('content-length');
  if (length !== null && !/^[1-9]\d*$/.test(length)) return { status: 400 };
  if (Number(length) > limit) return { status: 413 };
  const prefix = encoder.encode(stamp + '.');
  const bytes = new Uint8Array(prefix.length + (length === null ? limit : Number(length)));
  bytes.set(prefix);
  let offset = prefix.length;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > bytes.length) {
        await reader.cancel().catch(() => {});
        return { status: 413 };
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } catch {
    return { status: 400 };
  } finally {
    reader.releaseLock();
  }
  if (offset === prefix.length || (length !== null && bytes.length !== offset)) return { status: 400 };
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const matches = await Promise.all(signatures.map(signature =>
    crypto.subtle.verify('HMAC', key, signature, bytes.subarray(0, offset))));
  if (!matches.some(Boolean) || !fresh(stamp)) return { status: 400 };
  try {
    const raw = bytes.subarray(prefix.length, offset);
    return { event: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) };
  } catch {
    return { status: 400 };
  }
}
