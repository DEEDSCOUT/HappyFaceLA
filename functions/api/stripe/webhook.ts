// Capture-only candidate. Missing, dark or unrecognized settings fail closed.
// Use the same build artifact as the static header compiler. Never trust
// request headers or a mutable runtime version setting for release identity.
import { gitCommit } from '../../../dist/build-manifest.json';
import { handleProduction } from '../../../phase-c/ingress/handler.mjs';

type Context = { request: Request; env: Record<string, unknown> };

export async function onRequest({ request, env }: Context): Promise<Response> {
  if (!/^[0-9a-f]{40}$/.test(gitCommit)) {
    return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  const response = await handleProduction(request, env);
  response.headers.set('X-HFLA-Release', gitCommit);
  return response;
}
