import { formPath, sanitizeSubmissionAttribution } from './submission-attribution.ts';
import { isFormChange } from '../forms/form-version.ts';
import { HIRE, LEAD_PAGES } from '../forms/payload.ts';

// Preserve the original form in its own tab. Never copy a request, challenge
// token, tracking string or contact field to a URL, draft or replacement tab.
function offerCurrentForm() {
  if (typeof document === 'undefined' || document.querySelector('[data-form-version-changed]')) return;
  const path = window.location.pathname;
  const dialog = document.createElement('dialog');
  dialog.dataset.formVersionChanged = '';
  dialog.setAttribute('aria-labelledby', 'hfla-changed-title');
  const title = document.createElement('h2');
  title.id = 'hfla-changed-title';
  title.textContent = 'This form has changed';
  const detail = document.createElement('p');
  detail.textContent = 'This attempt was not sent. Your answers are still in this tab. Open the current form in a new tab to review and send your request.';
  const fresh = document.createElement('a');
  fresh.href = path === HIRE || LEAD_PAGES.has(path) ? path : '/contact/';
  fresh.target = '_blank';
  fresh.rel = 'noopener noreferrer';
  fresh.textContent = 'Open current form';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'View my answers';
  const modal = typeof dialog.showModal === 'function';
  close.addEventListener('click', () => modal ? dialog.close() : dialog.remove());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.append(title, detail, fresh, close);
  document.body.append(dialog);
  if (modal) dialog.showModal();
  else {
    dialog.setAttribute('role', 'alert');
    dialog.setAttribute('open', '');
    fresh.focus();
  }
}

export const OUTCOME_MEASUREMENT_BROWSER_ROUTES = [
  {
    id: 'QUOTE_FORM',
    route: 'QuoteForm production callers',
    endpoint: '/api/lead',
    sourceSystem: 'HFLA_WEB_LEAD',
  },
  {
    id: 'PACKAGES',
    route: '/packages/',
    endpoint: '/api/lead',
    sourceSystem: 'HFLA_WEB_LEAD',
  },
  {
    id: 'HIRE_FACE_PAINTER',
    route: '/hire-face-painter-los-angeles/',
    endpoint: '/api/quote-request',
    sourceSystem: 'HFLA_PLAN_MY_PARTY',
  },
  {
    id: 'PLAN_MY_PARTY',
    route: '/plan-my-party/',
    endpoint: '/api/quote-request',
    sourceSystem: 'HFLA_PLAN_MY_PARTY',
  },
] as const;

export type OutcomeMeasurementBrowserRouteId = typeof OUTCOME_MEASUREMENT_BROWSER_ROUTES[number]['id'];

export type AcceptedLeadResponse = {
  ok: true;
  received: true;
  persisted: true;
  leadId: string;
  lead_id: string;
  duplicate: boolean;
  conversion_eligible: boolean;
  conversion_permit?: string;
};

export type BrowserRouteSubmission = {
  routeId: OutcomeMeasurementBrowserRouteId;
  basePayload: Record<string, unknown>;
  fetchImpl?: typeof fetch;
};

export type BrowserRouteSubmitterOptions = {
  mutatePayload?: (payload: Record<string, unknown>) => Record<string, unknown>;
  mutateSerializedBody?: (body: string) => string;
};

function routeDefinition(routeId: OutcomeMeasurementBrowserRouteId) {
  const route = OUTCOME_MEASUREMENT_BROWSER_ROUTES.find((candidate) => candidate.id === routeId);
  if (!route) throw new TypeError('Unknown outcome-measurement browser route');
  return route;
}

export function buildOutcomeMeasurementBrowserPayload(
  input: Omit<BrowserRouteSubmission, 'fetchImpl'>,
): Record<string, unknown> {
  routeDefinition(input.routeId);
  const raw = input.basePayload.wave4;
  // An ambiguous landing can have no surviving identifiers. Forward only
  // the explicit veto, never unreviewed metadata or a positive assertion.
  const conflict = raw && typeof raw === 'object' &&
    Object.getOwnPropertyDescriptor(raw, 'attributionConflict')?.value === true;
  const payload: Record<string, unknown> = { wave4: {
    ...sanitizeSubmissionAttribution(raw), ...(conflict ? { attributionConflict: true } : {}),
  } };
  for (const [key, value] of Object.entries(input.basePayload)) {
    if (/^(?:first_|submit_)?(?:gclid|gbraid|wbraid|fbclid|msclkid|referrer|lead_source|campaign(?:_content)?|gad_.*|utm_.*)$/i.test(key)
      || ['wave4', 'lead_id', 'leadId', 'conversion_eligible', 'conversion_permit', 'duplicate', '__proto__'].includes(key)) continue;
    payload[key] = /^(?:(?:first_|submit_)?(?:landing_page|source_page|source_path)|sourcePage)$/i.test(key)
      ? formPath(value)
      : value;
  }
  return payload;
}

export function createOutcomeMeasurementBrowserSubmitter(
  options: BrowserRouteSubmitterOptions = {},
) {
  return async function submitOutcomeMeasurementBrowserRoute(input: BrowserRouteSubmission): Promise<{
    response: Response;
    versionChanged: boolean;
    payload: Record<string, unknown>;
  }> {
    const route = routeDefinition(input.routeId);
    const built = buildOutcomeMeasurementBrowserPayload(input);
    const payload = options.mutatePayload ? options.mutatePayload(built) : built;
    const serialized = JSON.stringify(payload);
    const body = options.mutateSerializedBody
      ? options.mutateSerializedBody(serialized)
      : serialized;
    const fetchImpl = input.fetchImpl ?? globalThis.fetch;
    // Only the active consent program recognizes its own submission snapshot.
    // A missing or stale measurement contract never prevents delivery.
    let contentType = 'application/json';
    try {
      if (typeof window !== 'undefined' && window.hflaMeasure?.protectedSubmission?.(input.basePayload.wave4) === true) {
        contentType = 'application/json; hfla-capture=2';
      }
    } catch { /* Preserve the ordinary unversioned request. */ }
    const response = await fetchImpl(route.endpoint, {
      method: 'POST',
      headers: { 'content-type': contentType },
      // WebKit otherwise sends Origin: null for same-origin POST. Never send a path or query.
      mode: 'same-origin', redirect: 'error', referrerPolicy: 'strict-origin',
      body,
    });
    const versionChanged = isFormChange(response);
    if (versionChanged) offerCurrentForm();
    return { response, versionChanged, payload: JSON.parse(body) as Record<string, unknown> };
  };
}

export const submitOutcomeMeasurementBrowserRoute = createOutcomeMeasurementBrowserSubmitter();
