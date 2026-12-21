export interface TurnstileEnv {
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_HOSTNAME?: string;
}

const endpoint = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** A fresh token is required even for a retry. Never forward form data, IP or cookies. */
export async function verifyIntake(
  env: TurnstileEnv, url: URL, route: '/api/lead' | '/api/quote-request', token: unknown,
): Promise<200 | 403 | 503> {
  if (url.search || typeof token !== 'string' || !token || token.length > 2048 || /\s/.test(token)) return 403;
  const secret = env.TURNSTILE_SECRET_KEY;
  if (!secret || !/^[\x21-\x7e]{16,512}$/.test(secret) || !env.TURNSTILE_HOSTNAME) return 503;
  if (url.hostname !== env.TURNSTILE_HOSTNAME) return 403;

  // Cloudflare's dummy keys return example.com and no action. They are never
  // acceptable on a deployed host, including Pages preview aliases.
  const dummy = /^[123]x0{31}AA$/.test(secret);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (dummy && !local) return 503;
  if (!local && url.protocol !== 'https:') return 403;

  try {
    const response = await fetch(endpoint, {
      // workerd accepts manual or follow. Never forward a secret on redirect.
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token }),
    });
    if (response.status !== 200 || response.redirected) return 503;
    const result = await response.json() as Record<string, unknown>;
    if (result.success !== true) return 403;
    if (dummy) return result.hostname === 'example.com' && result.action === undefined ? 200 : 403;
    const action = route === '/api/lead' ? 'intake_lead' : 'intake_quote';
    return result.hostname === env.TURNSTILE_HOSTNAME && result.action === action ? 200 : 403;
  } catch {
    return 503;
  }
}
