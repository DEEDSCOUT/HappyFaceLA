// Approved public destination. Keep the expected value independent of the adapter.
export const adsId = 'AW-18170675198';
export const shadowDestination = adsId + '/mVU0CNSwhewcEP7_udhD';

// Historical production fixtures exercise the explicit-choice path. Their
// VM drains both promises after evaluation, before synchronous assertions.
export async function explicitChoicePolicy(path, options) {
  if (path !== '/api/measurement-policy' || options?.method !== 'GET') {
    throw Error('Unexpected request in offline policy fixture');
  }
  return { status: 200, ok: true, redirected: false,
    json: async () => ({ california: false, gpc: false }) };
}
