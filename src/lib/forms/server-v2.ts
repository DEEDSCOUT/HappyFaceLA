import { validIntakeEmail, validIntakePhone } from './contact-syntax.ts';
import { offeredCoverage, parseEventV2, projectEventV2, quoteChoices } from './event-v2.ts';
import { CAPACITY_POLICY } from '../booking/capacity-policy.ts';
import { verifyV2Challenge } from './challenge-v2.ts';
import { formChanged, V2_ONLY } from './form-version.ts';
import { publicSlugs } from './gallery-slugs.ts';
import { isNativeRequest } from './native-post.ts';
import { HIRE, LEAD_PAGES } from './payload.ts';
import { buildCanonicalLead, type CanonicalPlanMyPartyLead, type LeadEndpoint } from '../quote-request/canonical-lead.ts';
import { intakeFailure, type IntakeEnv } from '../quote-request/intake.ts';
import { redactSensitiveTokens } from '../quote-request/redact.ts';
import { redactClickAssignments, type IntakeProtection } from '../outcome-measurement/intake-conflicts.ts';
import { attributionFields, sanitizeSubmissionAttribution, type SubmissionAttribution } from '../outcome-measurement/submission-attribution.ts';

const pacificDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' });

type VerifiedContext = {
  protection?: IntakeProtection;
  endpoint: LeadEndpoint;
  sourcePage: string | null;
  leadId: string;
  createdAt: string;
  wave4: SubmissionAttribution;
  sourcePath: string | null;
  landingPage: string | null;
  firstLandingPage?: string | null;
  firstSourcePath?: string | null;
  submitLandingPage?: string | null;
  submitSourcePath?: string | null;
};

function text(value: unknown, max: number, optional = false): string {
  if (optional && value == null) return '';
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > max ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
    throw new Error('Invalid text field');
  }
  return redactSensitiveTokens(value).trim().replace(/\s+/g, ' ');
}

function buildReceipt(input: Record<string, unknown>, context: VerifiedContext, native: boolean) {
  const { protection, ...verified } = context;
  const { sourcePage, endpoint } = verified;
  const general = input.inquiryType === 'general';
  if (input.intakeVersion !== '2' || (!general && input.inquiryType !== 'quote') ||
      !sourcePage || (endpoint === 'lead-adapter' ? !LEAD_PAGES.has(sourcePage)
        : sourcePage !== '/plan-my-party/' && sourcePage !== HIRE) ||
      (general && (endpoint !== 'lead-adapter' || sourcePage !== '/contact/')) ||
      input.consent !== true || input.honeypot ||
      (input.source_page !== undefined && input.source_page !== sourcePage) ||
      (input.sourcePage !== undefined && input.sourcePage !== sourcePage)) {
    throw new Error('Invalid inquiry');
  }
  // Only the validated menu choices independently establish public labels.
  // A free-text field matching a click is never its own exemption.
  const event = general ? null : parseEventV2(input);
  const choices = event ? new Set([event.eventType, ...event.services]) : undefined;
  const display = (value: string) => {
    const clean = redactClickAssignments(value);
    return protection?.redact(clean, choices) ?? clean;
  };
  const firstName = display(text(input.firstName, 80));
  const lastName = display(text(input.lastName, 80));
  const email = text(input.email, 254).toLowerCase();
  const phone = text(input.phone, 40, true) || null;
  const notes = display(text(input.specialRequests, 2000, !general)) || null;
  const method = input.preferredContactMethod;
  if ((method !== 'email' && method !== 'text' && method !== 'phone' && method !== 'any') ||
      ((method === 'text' || method === 'phone') && !phone) ||
      (phone && !validIntakePhone(phone)) ||
      !validIntakeEmail(email) ||
      /[\r\n]/.test(String(input.email))) throw new Error('Invalid contact');

  const gallerySlugs = general ? [] : publicSlugs(input).filter(slug => display(slug) === slug);
  const selectedPackage = general ? '' : display(text(input.selectedPackage, 120, true));
  if (event) {
    if (event.eventDate < pacificDay.format(new Date(context.createdAt))) throw new Error('Past event date');
    for (const field of ['city', 'street', 'state', 'venueName'] as const) {
      event[field] = display(redactSensitiveTokens(event[field]));
    }
  }
  const planner = sourcePage === '/plan-my-party/';
  // Both published forms used intakeVersion 2. Preserve the offer shown in
  // an open tab by selecting a server-defined menu, never client estimates.
  const multiple = input.coverageChoices !== undefined;
  if (input.quotePolicy !== undefined &&
      (!planner || !event || native || input.quotePolicy !== CAPACITY_POLICY.version)) {
    throw new Error('Unknown planner version');
  }
  const legacy = planner && !native && input.quotePolicy === undefined;
  if (legacy && event) {
    // The previous planner used a half-hour list, with no multiple quotes.
    const onGrid = (s: string, first: string, last: string) =>
      (s === '' && event.timeUnsure) || (s >= first && s <= last && /:(00|30)$/.test(s));
    if (multiple || !onGrid(event.startTime, '07:00', '23:00') || !onGrid(event.endTime, '07:30', '23:30')) {
      throw new Error('Invalid previous planner menu');
    }
  }
  const projection = !event ? null : legacy ? projectEventV2(event, 'capacity-v2.0') : offeredCoverage(event, planner);
  if (multiple && (!planner || !projection || native || input.coverageChoice !== undefined ||
      !Array.isArray(input.coverageChoices) || input.coverageChoices.length < 2)) {
    throw new Error('Invalid quote alternatives');
  }
  // A native form cannot calculate coverage. Only that path can omit a choice.
  const selections = !projection || (native && input.coverageChoice === undefined) ? []
    : quoteChoices(projection, multiple ? input.coverageChoices : [input.coverageChoice]);
  const coverageChoice = selections.length === 1 ? selections[0] : null;
  const chosen = projection?.options.find(option => option.id === coverageChoice);
  const minutes = chosen?.minutes ?? projection?.requestedMinutes ?? null;
  const count = event?.children ?? null;
  const full = event?.locationMode === 'full_address';
  // Questions do not participate in measurement. Even a client-supplied grant
  // must not create an eligible receipt in the existing 0009 view.
  const attribution = general
    ? { endpoint, sourcePage, leadId: context.leadId, createdAt: context.createdAt,
        ...attributionFields(sanitizeSubmissionAttribution(null)), wave4: undefined }
    : { ...verified, ...attributionFields(context.wave4), attributionConflict: protection?.conflict };
  const canonical = buildCanonicalLead({
    ...attribution,
    firstName, lastName, email, phone, preferredContactMethod: method, notes,
    consentAcknowledgement: true,
    eventType: event?.eventType ?? '',
    eventDate: event?.eventDate ?? null,
    startTime: event?.startTime || null,
    eventCity: event?.city ?? '',
    venueOrAddress: full ? event.street : event?.venueName || null,
    services: event?.services ?? [],
    childCountBucket: count === null ? 'not-sure' : count <= 10 ? '1-10' : count <= 18 ? '11-18'
      : count <= 25 ? '19-25' : count <= 40 ? '26-40' : '40-plus',
    childCountActual: event?.countMode === 'exact' ? count : null,
    designStyle: 'not-sure',
    minimumBookingMinutes: legacy ? 90 : CAPACITY_POLICY.minimumBookingMinutes,
    selectedDurationMinutes: minutes,
    recommendedDurationMinutes: null,
    serviceWindowMinutes: minutes,
    requiredArtistCount: chosen?.artists ?? null,
    travelMiles: null,
    eventZip: event?.zip,
    hasExactAddress: full,
    quoteClassification: general ? null : 'custom-quote-required',
    recommendationSummary: null,
    systemEstimatedTotalCents: null,
    systemRetainerCents: null,
    pricingModel: null,
    customerBudgetRaw: null,
  });
  if (event && projection) {
    // The existing quote trigger copies childCountActual into a nullable
    // 1–200 column. Keep the exact V2 event and its already derived confidence.
    if (endpoint === 'quote-request' && canonical.childCountActual !== null && canonical.childCountActual > 200) {
      canonical.childCountActual = null;
    }
    canonical.intakeV2 = { version: '2', inquiryType: 'quote', event, projection, coverageChoice, gallerySlugs,
      ...(multiple ? { coverageChoices: selections } : {}) };
    if (projection.reviewReason) canonical.manualReviewReasons.push(projection.reviewReason);
    if (projection.travelReview) canonical.manualReviewReasons.push('travel_review');
    if (multiple) canonical.manualReviewReasons.push('quote_alternatives');
    else if (!coverageChoice) canonical.manualReviewReasons.push('coverage_not_selected');
  } else {
    canonical.intakeV2 = { version: '2', inquiryType: 'general', gallerySlugs };
    canonical.manualReviewReasons = [];
    canonical.travelNote = null;
  }
  return {
    ...canonical,
    selectedPackage,
    lookbookInspirations: gallerySlugs.map(public_look_slug => ({ public_look_slug })),
    wizardVersion: 'intake-v2',
    travelBand: 'unknown',
  };
}

/** A version marker cannot enable V2 or downgrade V2 traffic to an old adapter. */
export async function intakeV2(
  request: Request, env: IntakeEnv, input: Record<string, unknown>, context: VerifiedContext,
): Promise<CanonicalPlanMyPartyLead | Response | null> {
  const unversioned = input.intakeVersion === undefined && input.inquiryType === undefined;
  if (unversioned && V2_ONLY.some(key => key in input)) return intakeFailure(400);
  const enabled = env.HFLA_INTAKE_V2_ENABLED;
  if (enabled !== undefined && enabled !== 'false' && enabled !== 'true') return intakeFailure(503);
  if (enabled !== 'true') {
    if (unversioned) return null;
    return input.intakeVersion === '2' && (input.inquiryType === 'quote' || input.inquiryType === 'general')
      ? formChanged() : intakeFailure(400);
  }
  const site = request.headers.get('sec-fetch-site');
  if (request.headers.get('origin') !== new URL(request.url).origin || (site && site !== 'same-origin')) {
    return intakeFailure(403);
  }
  if (unversioned) return formChanged();
  let canonical;
  try {
    canonical = buildReceipt(input, context, isNativeRequest(request));
  } catch {
    return intakeFailure(400);
  }
  const failed = await verifyV2Challenge(request, env, input);
  delete input['cf-turnstile-response'];
  return failed ?? canonical;
}
