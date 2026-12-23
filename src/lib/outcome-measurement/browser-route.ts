import { formPath, sanitizeSubmissionAttribution } from './submission-attribution.ts';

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
  const payload: Record<string, unknown> = { wave4: sanitizeSubmissionAttribution(input.basePayload.wave4) };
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
    const response = await fetchImpl(route.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // WebKit otherwise sends Origin: null for same-origin POST. Never send a path or query.
      mode: 'same-origin', redirect: 'error', referrerPolicy: 'strict-origin',
      body,
    });
    return { response, payload: JSON.parse(body) as Record<string, unknown> };
  };
}

export const submitOutcomeMeasurementBrowserRoute = createOutcomeMeasurementBrowserSubmitter();
