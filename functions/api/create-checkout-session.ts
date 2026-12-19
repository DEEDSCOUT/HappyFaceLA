// Phase 2A quarantine. No environment value, request body, hold or Stripe call
// can enable Checkout. Restore only under a separately reviewed Phase 2B change.
// The last test-only implementation is in Git at 1c0640f83378, outside this bundle.
export const onRequest = async (): Promise<Response> =>
  Response.json(
    {
      ok: false,
      code: 'checkout_unavailable',
      error: 'Online checkout is unavailable. Request a quote without a payment.',
    },
    { status: 503, headers: { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } },
  );

// Keep the existing import for test consumers. All HTTP methods fail closed.
export const onRequestPost = onRequest;
