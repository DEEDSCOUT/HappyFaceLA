// Attach only to the two dispatched intake handlers, before any parsing or writes.
// "pages-only" fences direct and preview hosts while the public zone stays open.
// "1" fences both handlers on every host. An invalid configured mode fails closed.
export function guardIntake<T extends { request: Request; env: object }>(
  original: (context: T) => Promise<Response>,
) {
  return async (context: T): Promise<Response> => {
    if (context.request.method !== 'POST') return original(context);
    const mode = Reflect.get(context.env, 'HFLA_INTAKE_MAINTENANCE');
    if (mode === undefined || mode === '0') return original(context);
    if (mode === 'pages-only') {
      const host = new URL(context.request.url).hostname;
      if (host === 'happyfacesla.com' || host === 'www.happyfacesla.com') {
        return original(context);
      }
    }
    return Response.json(
      { ok: false, error: 'Temporarily unavailable. Please try again later.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  };
}
