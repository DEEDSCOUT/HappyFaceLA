import { PAGES_CAPTURE_PROTOCOL } from '../../src/lib/outcome-measurement/conversion-handoff.ts';

// This request-local marker proves which Pages middleware ran. It never
// selects the deployment flag, including on an already open browser tab.
export function onRequestPost(context: { data: Record<string, unknown>; next: () => Promise<Response> }) {
  context.data.hflaCaptureCutover = PAGES_CAPTURE_PROTOCOL;
  return context.next();
}

// The static HTML can be cached globally. Resolve only the two policy bits
// for this visit, without returning a location, reading cookies or varying HTML.
type PolicyRequest = Request & { cf?: { country?: string; regionCode?: string | null } };
export function onRequestGet(context: { request: PolicyRequest; next: () => Promise<Response> }) {
  const { request } = context;
  if (new URL(request.url).pathname !== '/api/measurement-policy') return context.next();
  const { country, regionCode } = request.cf ?? {};
  const knownCountry = country && /^[A-Z]{2}$/.test(country) && country !== 'XX';
  const california = !knownCountry || (country === 'US' && !/^[A-Z]{2}$/.test(regionCode ?? ''))
    ? null : country === 'US' && regionCode === 'CA';
  const gpc = request.headers.get('Sec-GPC') === '1';
  return Response.json({ california, gpc }, {
    headers: {
      'Cache-Control': 'private, no-store',
      'CDN-Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
