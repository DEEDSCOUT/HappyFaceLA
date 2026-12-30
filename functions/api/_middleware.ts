// Pages gives every handler a new Request and shares only data within the
// chain. Keep deployment provenance out of headers and shared bindings.
export function onRequestPost(context: { data: Record<string, unknown>; next: () => Promise<Response> }) {
  context.data.hflaCaptureCutover = '2';
  return context.next();
}
