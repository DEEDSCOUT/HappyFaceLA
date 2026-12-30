import { captureBindings, withConversionPermit } from '../../src/lib/outcome-measurement/conversion-handoff.ts';
import { guardIntake } from '../../src/lib/forms/intake-maintenance.ts';
import { wrapNative } from '../../src/lib/forms/native-post.ts';
// Cloudflare Pages Function - POST /api/quote-request
//
// Minimal audited production wrapper for the accepted durable quote-request
// handler. The Astro route under src/pages/api is local-dev reference only.

import { handleQuoteRequest, type QuoteRequestEnv } from '../../src/lib/quote-request/delivery.ts';

type PagesFunctionContext = {
  request: Request;
  env: QuoteRequestEnv;
  data?: Record<string, unknown>;
  waitUntil?: (promise: Promise<unknown>) => void;
};

const originalRequest = async (context: PagesFunctionContext): Promise<Response> => {
  const execution = typeof context.waitUntil === 'function'
    ? {
        // Cloudflare's waitUntil is receiver-bound. Keep the provider context as
        // the call receiver instead of passing a detached method reference.
        waitUntil(promise: Promise<unknown>) {
          context.waitUntil!(promise);
        },
      }
    : undefined;
  const env = captureBindings(context);
  return wrapNative(context.request, async request =>
    withConversionPermit(request, env, await handleQuoteRequest(request, env, execution)));
};

export const onRequest = guardIntake(originalRequest);
