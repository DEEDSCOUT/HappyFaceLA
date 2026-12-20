// Test-only provider. All other fetches stay with the test's existing outbound
// blocker or receiver mock. No process settings or application switch involved.
export const siteverify = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export function turnstileFixture(hostname) {
  const bindings = { TURNSTILE_HOSTNAME: hostname, TURNSTILE_SECRET_KEY: crypto.randomUUID() };
  function proof(path) {
    const action = path === '/api/lead' ? 'intake_lead' : 'intake_quote';
    return { 'cf-turnstile-response': action + '.' + crypto.randomUUID() };
  }
  function provider(other = () => { throw new Error('Unexpected outbound request'); }) {
    return async (target, options) => {
      if (target !== siteverify) return other(target, options);
      const body = new URLSearchParams(options.body);
      const action = body.get('response')?.split('.')[0];
      const success = body.get('secret') === bindings.TURNSTILE_SECRET_KEY &&
        ['intake_lead', 'intake_quote'].includes(action);
      return Response.json({ success, action, hostname });
    };
  }
  return { bindings, proof, provider };
}
