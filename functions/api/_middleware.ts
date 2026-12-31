import { PAGES_CAPTURE_PROTOCOL } from '../../src/lib/outcome-measurement/conversion-handoff.ts';

// This request-local marker proves which Pages middleware ran. It never
// selects the deployment flag, including on an already open browser tab.
export function onRequestPost(context: { data: Record<string, unknown>; next: () => Promise<Response> }) {
  context.data.hflaCaptureCutover = PAGES_CAPTURE_PROTOCOL;
  return context.next();
}
