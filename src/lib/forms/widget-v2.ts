type Turnstile = {
  render(target: HTMLElement, options: {
    sitekey: string;
    action: string;
    size: 'compact' | 'flexible';
    retry: 'never';
    'refresh-expired': 'never';
    'refresh-timeout': 'never';
    'feedback-enabled': false;
    callback(token: string): void;
    'error-callback'(): boolean;
    'expired-callback'(): void;
    'timeout-callback'(): void;
    'unsupported-callback'(): void;
  }): string | undefined;
  reset(id: string): void;
};

let loading: Promise<Turnstile> | undefined;

function loadTurnstile(): Promise<Turnstile> {
  return loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    function failed() {
      clearTimeout(timeout);
      script.remove();
      reject(new Error('Security check unavailable'));
    }
    const timeout = setTimeout(failed, 10_000);
    script.async = true;
    script.referrerPolicy = 'strict-origin';
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.onerror = failed;
    script.onload = () => {
      clearTimeout(timeout);
      const api = (window as Window & { turnstile?: Turnstile }).turnstile;
      if (api) resolve(api);
      else failed();
    };
    document.head.append(script);
  }).catch(error => {
    loading = undefined;
    throw error;
  });
}

export function createWidget(form: HTMLFormElement) {
  const host = form.matches('[data-intake-v2]') ? form.querySelector<HTMLElement>('div[data-challenge]') : null;
  const sitekey = host?.dataset.sitekey?.trim();
  if (!host || !sitekey) {
    return {
      show() {
        if (!host) return;
        host.textContent = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
          ? 'Local preview only. The security check is off and no request will be sent.'
          : 'The security check is unavailable. Please try again later.';
      },
      state: ():HflaVerification => 'unavailable',
      token: () => '',
      reset() {},
    };
  }

  const slot = document.createElement('div');
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Retry security check';
  retry.addEventListener('click', reset);
  host.replaceChildren(slot, status);

  let api: Turnstile | undefined;
  let widgetId: string | undefined;
  let pending = false;
  let response = '';

  let state: HflaVerification = 'idle';
  function failed(message = 'We couldn’t verify your request.', reason: HflaVerification = 'failed') {
    state = reason;
    response = '';
    slot.hidden = true;
    status.replaceChildren(message + ' ', retry);
    return true;
  }

  function show() {
    if (!host?.getClientRects().length || pending || widgetId || !sitekey) return;
    pending = true;
    state = 'loading';
    status.textContent = 'Loading security check…';
    loadTurnstile().then(provider => {
      if (!host.getClientRects().length) return;
      api = provider;
      status.textContent = '';
      slot.hidden = false;
      widgetId = api.render(slot, {
        sitekey, action: 'intake_v2',
        size: host.clientWidth < 300 ? 'compact' : 'flexible',
        retry: 'never', 'refresh-expired': 'never', 'refresh-timeout': 'never',
        'feedback-enabled': false,
        callback(token) { if (!slot.hidden) { response = token; state = token ? 'ready' : 'failed'; } },
        'error-callback': () => failed(),
        'expired-callback': () => failed('The security check expired.', 'expired'),
        'timeout-callback': () => failed('The security check timed out.', 'timed_out'),
        'unsupported-callback': () => failed('Please try a different browser.', 'unsupported'),
      });
      if (!widgetId) failed();
    }).catch(() => failed('The security check couldn’t load.', 'unavailable')).finally(() => { pending = false; });
  }

  function reset() {
    response = '';
    if (!api || !widgetId) return show();
    status.textContent = '';
    slot.hidden = false;
    state = 'loading';
    try {
      api.reset(widgetId);
    } catch {
      failed();
    }
  }

  return { show, state: () => state, token: () => response, reset };
}
