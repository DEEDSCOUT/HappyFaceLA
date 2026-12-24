// Serve the catalog bundled with this deployment. Calling next() or ASSETS
// here could seed Pages' seven-day static asset fallback across rollback.
import manifest from '../.astro/release-manifest.json' with { type: 'json' };

const body = JSON.stringify(manifest) + '\n';
const headers = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'CDN-Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'X-HFLA-Manifest': 'function-v1',
};

export function onRequest({ request }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
  }
  return new Response(request.method === 'GET' ? body : null, { headers });
}
