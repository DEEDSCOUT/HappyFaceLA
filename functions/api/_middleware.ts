// Pages _headers applies only to static responses. Keep generated notices and
// API responses private, including failures returned by the maintenance guard.
export async function onRequest({ next }: { next: () => Promise<Response> }) {
  const result = await next();
  const response = new Response(result.body, result);
  // Preserve explicit policies such as the existing public read-only cache.
  if (!response.headers.has('Cache-Control')) response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  response.headers.set('Strict-Transport-Security', 'max-age=300');
  response.headers.set('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  return response;
}
