type Widget = {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
};

const api = () => (window as Window & { turnstile?: Widget }).turnstile;
let loading: Promise<Widget> | undefined;

// Start only after validation, including the final planner step. Reuse the API
// across both planner forms but never share a widget or response token.
function loadWidget(): Promise<Widget> {
  const ready = api();
  if (ready) return Promise.resolve(ready);
  if (loading) return loading;
  loading = new Promise<Widget>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => {
      clearTimeout(timer);
      script.onload = script.onerror = null;
      script.remove();
      loading = undefined;
      reject(new Error('Verification unavailable'));
    };
    const timer = setTimeout(fail, 8000);
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onerror = fail;
    script.onload = () => {
      clearTimeout(timer);
      const widget = api();
      if (widget) resolve(widget);
      else fail();
    };
    document.head.append(script);
  });
  return loading;
}

export function verificationFailed(form: HTMLFormElement) {
  const status = form.querySelector<HTMLElement>('[data-turnstile-status]');
  if (status) {
    const link = document.createElement('a');
    link.href = '/contact/';
    link.textContent = 'contact us directly';
    link.className = 'underline';
    status.replaceChildren('Verification failed. Your request was not saved. Check your connection and retry, or ', link, '.');
    status.focus();
  }
}

export async function verifyForm(form: HTMLFormElement): Promise<string | undefined> {
  const sitekey = form.querySelector<HTMLElement>('[data-turnstile]')?.dataset.sitekey;
  const status = form.querySelector<HTMLElement>('[data-turnstile-status]');
  const container = form.querySelector<HTMLElement>('[data-turnstile-widget]');
  if (!sitekey || !status || !container) {
    verificationFailed(form);
    return;
  }
  status.textContent = 'Checking your browser…';
  let id: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const widget = await loadWidget();
    const token = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error('Verification failed'));
      timer = setTimeout(fail, 12000);
      id = widget.render(container, {
        sitekey, action: form.getAttribute('action') === '/api/lead' ? 'intake_lead' : 'intake_quote',
        appearance: 'interaction-only', size: 'flexible', retry: 'never', 'response-field': false,
        'before-interactive-callback': () => {
          clearTimeout(timer);
          timer = setTimeout(fail, 120000);
          status.textContent = 'Please complete the security check above.';
          container.scrollIntoView({ block: 'nearest' });
        },
        callback: resolve, 'error-callback': fail, 'expired-callback': fail,
        'timeout-callback': fail, 'unsupported-callback': fail,
      });
    });
    if (typeof token !== 'string' || !token || token.length > 2048) throw new Error('Invalid verification');
    status.textContent = '';
    return token;
  } catch {
    verificationFailed(form);
  } finally {
    clearTimeout(timer);
    if (id !== undefined) api()?.remove(id);
    container.replaceChildren();
  }
}
