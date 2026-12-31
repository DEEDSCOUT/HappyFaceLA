export type V2ChallengeEnv = {
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_HOSTNAME?: string;
  CF_PAGES?: string;
  CF_PAGES_BRANCH?: string;
  CF_PAGES_URL?: string;
};

const alwaysPass = '1x' + '0'.repeat(31) + 'AA';

function isPagesPreview(url: URL, env: V2ChallengeEnv, hostname: string): boolean {
  const branch = env.CF_PAGES_BRANCH;
  if (env.CF_PAGES !== '1' || typeof branch !== 'string' || !/^[a-z0-9][a-z0-9._/-]*$/i.test(branch) ||
      /^(?:refs\/heads\/)?(?:main|master|production|prod|local)$/i.test(branch) ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.happyfacesla\.pages\.dev$/.test(hostname)) {
    return false;
  }
  if (url.origin === 'https://' + hostname) return true;
  // Only the deployment binding may identify a second origin. Never trust
  // forwarded headers, the project root, or another branch's preview.
  const deployment = env.CF_PAGES_URL;
  return typeof deployment === 'string' &&
    /^https:\/\/[a-f0-9]{8}\.happyfacesla\.pages\.dev\/?$/.test(deployment) &&
    (deployment === url.origin || deployment === url.origin + '/');
}

function failure(status: 403 | 503): Response {
  return Response.json({
    ok: false, received: false, persisted: false, conversion_eligible: false,
    ownerNotificationQueued: false, ownerNotificationSent: false, sheetWritten: false, crmPosted: false,
    error: status === 403 ? 'verification_required' : 'verification_unavailable',
    message: status === 403 ? 'Please complete the security check again.'
      : 'The security check is unavailable. Please try again later.',
  }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** Call only on the enabled v2 path. A null result permits further validation. */
export async function verifyV2Challenge(
  request: Request,
  env: V2ChallengeEnv,
  raw: Record<string, unknown>,
): Promise<Response | null> {
  const secret = env.TURNSTILE_SECRET_KEY;
  const hostname = env.TURNSTILE_HOSTNAME;
  // Trust only configured origins. The request cannot supply a missing binding.
  const url = new URL(request.url);
  if (typeof secret !== 'string' || !secret || /\s/.test(secret) ||
      typeof hostname !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(hostname)) {
    return failure(503);
  }
  const previewTest = secret === alwaysPass && isPagesPreview(url, env, hostname);
  if (/^[123]x0+AA$/.test(secret) && !previewTest) return failure(503);
  const expectedHostname = previewTest ? url.hostname : hostname;
  const token = raw['cf-turnstile-response'];
  if (url.hostname !== expectedHostname ||
      typeof token !== 'string' || !token || token.length > 2048 || /\s/.test(token)) {
    return failure(403);
  }

  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      // workerd supports manual redirects. Never forward credentials on a 3xx.
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ secret, response: token }),
    });
    if (response.status !== 200) return failure(503);
    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' || !('success' in result) ||
        typeof result.success !== 'boolean') return failure(503);
    const errors = 'error-codes' in result ? result['error-codes'] : [];
    if (!Array.isArray(errors) || errors.some(code =>
      ['internal-error', 'invalid-input-secret', 'missing-input-secret'].includes(code))) return failure(503);
    if (!result.success || errors.length > 0 || !('hostname' in result)) return failure(403);
    // The official test verifier returns example.com and omits the widget action.
    // https://developers.cloudflare.com/turnstile/troubleshooting/testing/#dummy-token-behavior
    if (previewTest && result.hostname === 'example.com' &&
        (!('action' in result) || result.action === '')) return null;
    if (result.hostname !== expectedHostname || !('action' in result) || result.action !== 'intake_v2') {
      return failure(403);
    }
    return null;
  } catch {
    // Do not log the submitted token, credentials or provider response.
    return failure(503);
  }
}
