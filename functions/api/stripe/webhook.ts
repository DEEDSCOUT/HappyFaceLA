// Capture-only candidate. Missing, dark or unrecognized settings fail closed.
import { handleProduction } from '../../../phase-c/ingress/handler.mjs';

type Context = { request: Request; env: Record<string, unknown> };

export const onRequest = ({ request, env }: Context): Promise<Response> =>
  handleProduction(request, env);
