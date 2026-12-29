import { directFields, hireFields, HIRE, LEAD_PAGES, PACKAGES } from "./payload.ts";
import { validReceipt } from "./receipt.ts";
import { isFormChange, V2_ONLY } from './form-version.ts';

// Old V1 tabs remain valid. Never expose this retired source to new browser routes.
export const SOCCER = "/soccer-fan-face-painting-los-angeles/";
function nativeLeadFields(data: URLSearchParams) {
  const payload = directFields(data);
  if (payload.source_page === SOCCER) {
    for (const key of [
      "lead_source", "campaign", "organization_venue_name", "package_interest",
      "painting_window", "venue_permission_confirmed", "need_invoice_coi",
    ]) payload[key] = String(data.get(key) ?? "").trim();
    payload.selected_package = payload.package_interest;
  }
  return payload;
}

const MAX_BYTES = 64 * 1024;
const nativeRequests = new WeakSet<Request>();
export const isNativeRequest = (request: Request) => nativeRequests.has(request);

function nativeV2(data: URLSearchParams): Record<string, unknown> | null {
  if (data.has('coverageChoices') || data.has('quotePolicy')) return null; // Multiple estimates require the enhanced planner.
  const allowed = [
    'source_page', 'intakeVersion', 'inquiryType', 'firstName', 'lastName', 'phone', 'email',
    'preferredContactMethod', 'specialRequests', 'selectedPackage', 'honeypot', 'cf-turnstile-response',
    'eventType', 'eventDate', 'startTime', 'endTime', 'locationMode', 'street', 'city', 'state',
    'zip', 'venueName', 'countMode', 'allServices', 'staffingModel', 'coverageChoice',
  ];
  const result: Record<string, unknown> = {};
  for (const key of [...allowed, 'consent', 'timeUnsure', 'children']) {
    if (data.getAll(key).length > 1) return null;
    if (allowed.includes(key) && data.has(key)) result[key] = data.get(key);
  }
  result.consent = data.get('consent') === 'true';
  result.services = [...data.getAll('services'), ...data.getAll('services[]')];
  result.gallerySlugs = data.getAll('gallerySlugs');
  result.timeUnsure = ['true', 'on'].includes(data.get('timeUnsure') ?? '');
  const count = data.get('children');
  if (count && !/^\d+$/.test(count)) return null;
  result.children = count ? Number(count) : null;
  return result;
}

// Static messages only. Never echo inputs, downstream errors or a reference in HTML or a redirect.
function notice(status: number, freshPath?: string) {
  const accepted = status === 200;
  const title = freshPath ? "This form has changed" : accepted ? "Request received" : "We could not confirm your request";
  const detail = freshPath
    ? "This attempt was not sent. Open the current form in a new tab. Use Back here to review your previous answers."
    : accepted
    ? "Thank you. We will follow up about availability. Your event still needs confirmation."
    : "Go back and check your details. If you are unsure whether your request arrived, please contact us before trying again.";
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + title + ' | Happy Faces LA</title></head><body><main>' +
    '<h1>' + title + '</h1><p>' + detail + '</p>' +
    (freshPath ? '<a target="_blank" rel="noopener noreferrer" href="' + freshPath + '">Open current form</a>'
      : '<a href="/contact/">Contact Happy Faces LA</a>') +
    '</main></body></html>',
    { status, headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
    } },
  );
}

async function readFields(request: Request) {
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(chunk.value, { stream: true });
  }
  return new URLSearchParams(body + decoder.decode());
}

function validFields(fields: URLSearchParams, path: string) {
  const source = fields.get("source_page") || "";
  const hire = path === "/api/quote-request";
  if (hire ? source !== HIRE : path !== "/api/lead" || !(LEAD_PAGES.has(source) || source === SOCCER)) return false;
  if (fields.get(hire ? "consentAcknowledgement" : "consent_to_contact") !== "true") return false;
  const seen = new Set<string>();
  for (const [key] of fields) {
    if (seen.has(key) && key !== "services_requested[]") return false;
    seen.add(key);
  }
  const required = hire ? ["name", "eventDate", "eventCity", "estimatedKids"] :
    ["event_date", "event_city", "event_start_time", "event_type", ...(source === PACKAGES
      ? ["parent_name", "estimated_kids", "services_primary"]
      : ["first_name", "last_name", "estimated_guest_count"])];
  if (source === SOCCER) {
    required.push("organization_venue_name", "package_interest", "painting_window",
      "venue_permission_confirmed", "need_invoice_coi", "budget_range");
    if (!fields.getAll("services_requested[]").includes("Soccer Fan Paint Bar")) return false;
  }
  if (![...required, "phone", "email"].every(name => fields.get(name)?.trim())) return false;
  const day = fields.get(hire ? "eventDate" : "event_date")!;
  const parsed = new Date(day);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0,10) !== day) return false;
  if (!hire && !/^([01]\d|2[0-3]):[0-5]\d$/.test(fields.get("event_start_time")!)) return false;
  const count = Number(fields.get(hire ? "estimatedKids" : source === PACKAGES ? "estimated_kids" : "estimated_guest_count"));
  const children = Number(fields.get("children_count_optional") || 0);
  return Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(children) && children >= 0;
}

/** Native HTML requests re-enter the existing JSON handler, including its rate and persistence checks. */
export async function wrapNative(
  request: Request,
  handler: (request: Request) => Promise<Response>,
): Promise<Response> {
  const mime = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (request.method !== "POST" || mime !== "application/x-www-form-urlencoded") return handler(request);
  const url = new URL(request.url);
  const fetchSite = request.headers.get("sec-fetch-site");
  if (request.headers.get("origin") !== url.origin || (fetchSite && fetchSite !== "same-origin")) return notice(403);
  if (url.search || request.headers.has("content-encoding")) return notice(400);
  let data: URLSearchParams | null;
  try {
    data = await readFields(request);
  } catch {
    return notice(400);
  }
  if (!data) return notice(413);
  const versioned = data.has('intakeVersion') || data.has('inquiryType');
  if (!versioned && V2_ONLY.some(key => data.has(key))) return notice(400);
  if (data.get("honeypot")?.trim() || (!versioned && !validFields(data, url.pathname))) return notice(400);

  // Native submissions have no client-generated key. The server uses its normalized fallback.
  const payload = versioned ? nativeV2(data)
    : url.pathname === "/api/quote-request" ? hireFields(data) : nativeLeadFields(data);
  if (!payload) return notice(400);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  headers.delete("referer");
  headers.set("content-type", "application/json");
  try {
    const adapted = new Request(url, { method: "POST", headers, body: JSON.stringify(payload) });
    nativeRequests.add(adapted);
    const response = await handler(adapted);
    if (isFormChange(response)) {
      const page = data.get('source_page') || '';
      return notice(400, page === HIRE || LEAD_PAGES.has(page) ? page : '/contact/');
    }
    if (response.status !== 200 || response.redirected) return notice(response.status >= 400 ? response.status : 502);
    return notice(validReceipt(await response.json()) ? 200 : 502);
  } catch {
    return notice(502);
  }
}
