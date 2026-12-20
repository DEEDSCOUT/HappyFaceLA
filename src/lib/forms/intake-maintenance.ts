// The zone admits only the run selector on the apex. It never learns the signing key.
// Retired deployments cannot accept a signed request on their direct hostnames.
type Permit = { run: string; expires: number };
const permits = new WeakMap<Request, Permit>();
export const canaryPermit = (request: Request) => permits.get(request);
const endpoint = 'https://happyfacesla.com/api/lead';
const selector = 'x-hfla-canary-run';
const proof = 'x-hfla-canary-bypass';
const encode = (s: string) => new TextEncoder().encode(s);
const bytes = (s: string) => Uint8Array.from(s.match(/../g)!, b => parseInt(b, 16));
const hex = (a: ArrayBuffer) => Array.from(new Uint8Array(a), b => b.toString(16).padStart(2, '0')).join('');
const deny = () => Response.json(
  { ok: false, error: 'Temporarily unavailable. Please try again later.' },
  { status: 503, headers: { 'Cache-Control': 'no-store' } },
);

// The edge may stream a bounded body without Content-Length. Check the actual
// length and reject overflow even if the client supplies a smaller header.
async function readSignedBody(request: Request) {
  const stated = request.headers.get('content-length');
  if (stated !== null && (!/^[0-9]{1,4}$/.test(stated) || Number(stated) > 4096)) return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const buffer = new Uint8Array(4096);
  let offset = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value.byteLength > buffer.length - offset) {
      await reader.cancel();
      return;
    }
    buffer.set(chunk.value, offset);
    offset += chunk.value.byteLength;
  }
  if (offset < 2 || (stated !== null && offset !== Number(stated))) return;
  return buffer.slice(0, offset);
}

// Submission and confirmation share the same bounded, deployment-only credential.
// The shorter 45-second signature is used only to admit the original request.
export function activeCanaryCredential(env: object) {
  const credential = Reflect.get(env, 'CANARY_BYPASS_SECRET');
  if (typeof credential !== 'string') return;
  const config = /^v1\.([a-f0-9]{24})\.(\d{10})\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(credential);
  if (!config) return;
  const [, run, end, bodyHash, key] = config;
  const remaining = Number(end) - Math.floor(Date.now() / 1000);
  if (remaining <= 0 || remaining > 7200) return;
  return { run, end, bodyHash, key };
}

async function authorize(request: Request, env: object, mode: unknown) {
  if ((mode !== 'pages-only' && mode !== 'canary') || request.url !== endpoint ||
      request.headers.has('content-encoding') ||
      (request.headers.has('transfer-encoding') && request.headers.has('content-length'))) return;
  const auth = /^v1\.(probe|submit)\.(\d{10})\.([a-f0-9]{64})$/.exec(request.headers.get(proof) ?? '');
  if (!auth) return;
  const config = activeCanaryCredential(env);
  if (!config || config.run !== request.headers.get(selector)) return;
  const [, op, issued, signature] = auth;
  const { run, end, bodyHash, key } = config;
  const now = Math.floor(Date.now() / 1000);
  const expires = Math.min(Number(issued) + 45, Number(end));
  if (now < Number(issued) || now >= expires) return;
  const probe = op === 'probe';
  const canonical = ['v1', op, issued, end, run, 'POST', endpoint, probe ? '-' : bodyHash].join('\n');
  const verifier = await crypto.subtle.importKey('raw', bytes(key), {name:'HMAC', hash:'SHA-256'}, false, ['verify']);
  if (!await crypto.subtle.verify('HMAC', verifier, bytes(signature), encode(canonical))) return;
  if (probe) {
    if (request.body !== null && request.headers.get('content-length') !== '0') return;
    return 'probe';
  }
  // Baseline has proof-only access. No signed submit can reach legacy code.
  if (mode !== 'canary' || Reflect.get(env, 'OUTCOME_MEASUREMENT_CAPTURE_ENABLED') !== 'false' ||
      Reflect.get(env, 'PHASE2A_DISPATCH_ENABLED') !== 'native' ||
      request.headers.get('content-type') !== 'application/json') return;
  const data = await readSignedBody(request);
  if (!data || hex(await crypto.subtle.digest('SHA-256', data)) !== bodyHash) return;
  const input = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(data));
  if (input.source_page !== '/contact/' || input.first_name !== 'Test' || input.last_name !== 'Canary' ||
      input.message !== 'TEST-CANARY ' + run + ' DO NOT QUOTE DO NOT BOOK' ||
      input.quoteRequestIdempotencyKey !== undefined || Date.now() >= expires * 1000) return;
  // Reconstruct the signed input. No credentials or untrusted request headers go downstream.
  const clean = new Request(endpoint, {method:'POST', headers:{'content-type':'application/json'}, body:data});
  permits.set(clean, {run, expires});
  return clean;
}

export function guardIntake<T extends { request: Request; env: object }>(
  original: (context: T) => Promise<Response>, allowSubmission = false,
) {
  return async (context: T): Promise<Response> => {
    const {request, env} = context;
    if (request.method !== 'POST') return original(context);
    const mode = Reflect.get(env, 'HFLA_INTAKE_MAINTENANCE');
    if (request.headers.has(selector) || request.headers.has(proof)) {
      let allowed;
      try { allowed = await authorize(request, env, mode); } catch { return deny(); }
      if (allowed === 'probe') return new Response(null, {status:204, headers:{'cache-control':'no-store'}});
      if (allowSubmission && allowed instanceof Request) return original({...context, request:allowed});
      return deny();
    }
    if (mode === undefined || mode === '0') return original(context);
    if (mode === 'pages-only') {
      const host = new URL(request.url).hostname;
      if (host === 'happyfacesla.com' || host === 'www.happyfacesla.com') return original(context);
    }
    return deny();
  };
}
