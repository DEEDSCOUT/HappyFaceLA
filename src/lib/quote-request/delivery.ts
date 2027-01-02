import { redactSensitiveTokens } from './redact.ts';
import { intakeV2 } from '../forms/server-v2.ts';
import { isNativeRequest } from '../forms/native-post.ts';
import { intakeFailure, persistIntake, type IntakeEnv } from './intake.ts';
import {
  calculateCapacity, isServiceWindow, resolveKidsCount, supportsPaintingCapacity,
} from '../booking/capacity-engine.ts';
import { assessEligibility } from '../booking/eligibility.ts';
import {
  buildCanonicalLead,
  type CanonicalPlanMyPartyLead,
  type PreferredContactMethod,
} from './canonical-lead.ts';
import {
  captureAttributionBestEffort,
  isOutcomeMeasurementCaptureEnabled,
} from '../outcome-measurement/attribution-store.ts';
import { attributionFields, formPath, formSource, measurementAllowed, sanitizeSubmissionAttribution,
  type SubmissionAttribution } from '../outcome-measurement/submission-attribution.ts';
import { readSubmissionJson } from '../forms/submission-json.ts';
import { bodyErrorStatus } from '../forms/bounded-body.ts';
import { business } from '../../data/business.ts';
import { captureIncompatibility, recordCaptureDecision } from '../outcome-measurement/conversion-handoff.ts';
import { filterSubmissionMarketing, legacyDisplayFields } from '../outcome-measurement/marketing-fields.ts';
import type {
  AttributionCaptureInput,
  OutcomeMeasurementEnv,
} from '../outcome-measurement/contracts.ts';

export const QUOTE_REQUEST_FAILURE_MESSAGE =
  `We could not submit your request. Please text ${business.displayPhone}.`;

export const QUOTE_REQUEST_SUCCESS_MESSAGE = 'Your request was received.';

export type QuoteRequestEnv = OutcomeMeasurementEnv & IntakeEnv;

export type QuoteRequestExecutionContext = {
  waitUntil: (promise: Promise<unknown>) => void;
};

type ValidationResult =
  | { ok: true; value: SanitizedQuoteRequest }
  | { ok: false; message: string };

type SanitizedLookbookInspiration = {
  public_look_slug: string;
  public_look_title: string | null;
  service: string | null;
  design_style: string | null;
  category: string | null;
};

type SanitizedQuoteRequest = {
  wave4: SubmissionAttribution;
  eventType: string;
  services: string[];
  kidsCountBucket: string;
  kidsCountActual: number | null;
  designStyle: string;
  selectedDurationMinutes: number | null;
  overEightHours: boolean;
  recommendedDurationMinutes: number | null;
  branch: string;
  quoteOutcome: string | null;
  eventDate: string | null;
  eventTime: string | null;
  eventCity: string;
  venueName: string | null;
  travelMiles: number | null;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  specialRequests: string | null;
  wizardVersion: string;
  submittedAt: string | null;
  consentAcknowledgement: true;
  lookbookInspirations: SanitizedLookbookInspiration[];
  preferredContactMethod: PreferredContactMethod;
  customerBudgetRaw: string | null;
  sourcePage: string | null;
  landingPage: string | null;
  sourcePath: string | null;
  referrer: string | null;
  firstLandingPage: string | null;
  firstSourcePath: string | null;
  firstReferrer: string | null;
  submitLandingPage: string | null;
  submitSourcePath: string | null;
  submitReferrer: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  gclid: string | null;
  gbraid: string | null;
  wbraid: string | null;
  fbclid: string | null;
  msclkid: string | null;
  firstUtmSource: string | null;
  firstUtmMedium: string | null;
  firstUtmCampaign: string | null;
  firstUtmTerm: string | null;
  firstUtmContent: string | null;
  firstGclid: string | null;
  firstGbraid: string | null;
  firstWbraid: string | null;
  submitUtmSource: string | null;
  submitUtmMedium: string | null;
  submitUtmCampaign: string | null;
  submitUtmTerm: string | null;
  submitUtmContent: string | null;
  submitGclid: string | null;
  submitGbraid: string | null;
  submitWbraid: string | null;
};

const PROHIBITED_FIELDS = new Set([
  'band_id',
  'BAND-DISABLED',
  'TRAVEL_CALCULATOR_ENABLED',
  'payment_allowed',
  'stripe_live_allowed',
  'public_ui_allowed',
  'public_exposed',
  'booking_reference',
  'hold_reference',
  'idempotency_key',
  'client_secret',
  'payment_intent',
  'payment_link',
  'checkout_url',
  'checkoutUrl',
  'stripeSessionId',
  'stripe_session_id',
  'BOOKING_ENGINE_ENABLED',
  'STRIPE_ENABLED',
  'PUBLIC_BOOK_FLOW_EXPOSED',
  'PUBLIC_BOOKING_UI_ENABLED',
  'customQuoteTrigger',
]);

const SERVICE_ALLOWLIST = new Set([
  'face-painting',
  'balloon-twisting',
  'glitter-tattoos',
  'face-gems',
  'combo',
  'not-sure',
]);

const EVENT_TYPE_ALLOWLIST = new Set([
  'birthday-party',
  'school-event',
  'corporate-family-day',
  'festival-community',
  'other',
]);

const KIDS_BUCKET_ALLOWLIST = new Set([
  '1-10',
  '11-18',
  '19-25',
  '26-40',
  '40-plus',
  'not-sure',
]);

const DESIGN_STYLE_ALLOWLIST = new Set([
  'quick-cheek-arm',
  'standard-party',
  'full-face',
  'fast-event-menu',
  'not-sure',
]);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function failure(message = QUOTE_REQUEST_FAILURE_MESSAGE, status = 500): Response {
  return json({
    ok: false,
    received: false,
    persisted: false,
    ownerNotificationQueued: false,
    ownerNotificationSent: false,
    sheetWritten: false,
    crmPosted: false,
    message,
  }, status);
}

function normalizeString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return redactSensitiveTokens(value)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeNullableString(value: unknown, maxLength: number): string | null {
  const normalized = normalizeString(value, maxLength);
  return normalized || null;
}

const NON_CUSTOMER_VALUES = new Set([
  '',
  'not provided',
  'not available',
  'needs confirmation',
  'unavailable',
  'unknown',
  'not-sure',
  'not_provided',
  'customer budget: not provided',
]);

function isMeaningfulCustomerText(value: unknown): boolean {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const normalized = String(value).trim().toLowerCase();
  return Boolean(normalized) && !NON_CUSTOMER_VALUES.has(normalized);
}

function hasMeaningfulCustomerField(body: Record<string, unknown>, services: string[]): boolean {
  return (
    isMeaningfulCustomerText(body.firstName) ||
    isMeaningfulCustomerText(body.lastName) ||
    isMeaningfulCustomerText(body.email) ||
    isMeaningfulCustomerText(body.phone) ||
    isMeaningfulCustomerText(body.eventType) ||
    isMeaningfulCustomerText(body.eventDate) ||
    isMeaningfulCustomerText(body.eventTime) ||
    isMeaningfulCustomerText(body.eventCity) ||
    isMeaningfulCustomerText(body.venueName) ||
    services.length > 0 ||
    isMeaningfulCustomerText(body.specialRequests) ||
    isMeaningfulCustomerText(body.customerBudget) ||
    isMeaningfulCustomerText(body.budget) ||
    isMeaningfulCustomerText(body.budget_range)
  );
}

function normalizeEmail(value: unknown): string {
  return normalizeString(value, 254).toLowerCase();
}

function normalizePhone(value: unknown): string | null {
  const phone = normalizeString(value, 40).replace(/[^\d+().\-\s]/g, '').trim();
  return phone || null;
}

function normalizeNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeWholeNumber(value: unknown): number | null {
  const number = normalizeNumber(value);
  return number !== null && Number.isInteger(number) ? number : null;
}

function normalizeDuration(value: unknown): number | null {
  const duration = normalizeWholeNumber(value);
  // Retain a legacy hourly request for manual review without offering it as a package.
  return duration === 60 || isServiceWindow(duration) ? duration : null;
}

function normalizeDate(value: unknown): string | null {
  const date = normalizeString(value, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
}

function normalizeTime(value: unknown): string | null {
  const time = normalizeString(value, 5);
  return /^\d{2}:\d{2}$/.test(time) ? time : null;
}

function normalizeLookbookInspirations(value: unknown): SanitizedLookbookInspiration[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 6).map((entry) => {
    const item = typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : {};
    const slug = normalizeString(item.public_look_slug, 120).toLowerCase();
    return {
      public_look_slug: /^[a-z0-9-]+$/.test(slug) ? slug : '',
      public_look_title: normalizeNullableString(item.public_look_title, 120),
      service: normalizeService(item.service),
      design_style: normalizeDesignStyle(item.design_style),
      category: normalizeNullableString(item.category, 80),
    };
  }).filter((item) => item.public_look_slug);
}

function normalizeService(value: unknown): string | null {
  const service = normalizeString(value, 40);
  return SERVICE_ALLOWLIST.has(service) ? service : null;
}

function normalizeDesignStyle(value: unknown): string | null {
  const style = normalizeString(value, 40);
  return DESIGN_STYLE_ALLOWLIST.has(style) ? style : null;
}

function normalizePreferredContactMethod(value: unknown): PreferredContactMethod {
  const v = normalizeString(value, 20).toLowerCase().replace(/[^a-z]/g, '');
  const map: Record<string, PreferredContactMethod> = {
    text: 'text', textme: 'text', sms: 'text',
    phone: 'phone', call: 'phone', callme: 'phone', phonecall: 'phone',
    email: 'email', emailme: 'email',
    any: 'any', anyisfine: 'any', either: 'any', anyok: 'any',
  };
  return map[v] ?? 'not_provided';
}

export type ParsedQuoteAttributionRequest = Pick<SanitizedQuoteRequest,
  | 'wave4'
  | 'landingPage' | 'sourcePath' | 'referrer'
  | 'firstLandingPage' | 'firstSourcePath' | 'firstReferrer'
  | 'submitLandingPage' | 'submitSourcePath' | 'submitReferrer'
  | 'utmSource' | 'utmMedium' | 'utmCampaign' | 'utmTerm' | 'utmContent'
  | 'gclid' | 'gbraid' | 'wbraid' | 'fbclid' | 'msclkid'
  | 'firstUtmSource' | 'firstUtmMedium' | 'firstUtmCampaign' | 'firstUtmTerm' | 'firstUtmContent'
  | 'firstGclid' | 'firstGbraid' | 'firstWbraid'
  | 'submitUtmSource' | 'submitUtmMedium' | 'submitUtmCampaign' | 'submitUtmTerm' | 'submitUtmContent'
  | 'submitGclid' | 'submitGbraid' | 'submitWbraid'
>;

export function createQuoteAttributionRequestParser(
  mutate?: (parsed: ParsedQuoteAttributionRequest) => ParsedQuoteAttributionRequest,
) {
  return function parseQuoteAttributionRequest(body: Record<string, unknown>): ParsedQuoteAttributionRequest {
    const wave4 = sanitizeSubmissionAttribution(body.wave4);
    const analytics = wave4.consent.analytics_storage === 'granted';
    const parsed: ParsedQuoteAttributionRequest = {
      ...attributionFields(wave4),
      landingPage: analytics ? formPath(body.landing_page) : null,
      sourcePath: analytics ? formPath(body.source_path) : null,
      referrer: null,
      firstLandingPage: analytics && wave4.first ? formPath(body.first_landing_page) : null,
      firstSourcePath: analytics && wave4.first ? formPath(body.first_source_path) : null,
      firstReferrer: null,
      submitLandingPage: analytics ? formPath(body.submit_landing_page ?? body.landing_page) : null,
      submitSourcePath: analytics ? formPath(body.submit_source_path ?? body.source_path) : null,
      submitReferrer: null,
    };
    return mutate ? mutate(parsed) : parsed;
  };
}

export const parseQuoteAttributionRequest = createQuoteAttributionRequestParser();

function logQuoteValidationFailure(
  request: Request,
  raw: Record<string, unknown> | null,
  code: string,
  missingFields: string[],
): void {
  console.warn('[quote-request] invalid lead payload rejected', {
    timestamp: new Date().toISOString(),
    endpoint: 'quote-request',
    method: request.method,
    sourcePagePresent: Boolean(raw && (raw.sourcePage ?? raw.source_page)),
    payloadFieldCount: raw ? Object.keys(raw).length : 0,
    missingRequiredFields: missingFields,
    userAgentPresent: Boolean(request.headers.get('user-agent')),
    requestIdPresent: Boolean(request.headers.get('cf-ray') || request.headers.get('x-request-id')),
    validationErrorCode: code,
  });
}

function sanitizePayload(raw: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!PROHIBITED_FIELDS.has(key)) sanitized[key] = value;
  }
  return sanitized;
}

function validatePayload(raw: Record<string, unknown>, sourcePage: string | null): ValidationResult {
  const body = sanitizePayload(raw);
  const eventType = normalizeString(body.eventType, 60);
  const rawServices = Array.isArray(body.services) ? body.services : [];
  const services = Array.isArray(body.services)
    ? body.services.map(normalizeService).filter((item): item is string => Boolean(item))
    : [];
  const kidsCountBucketRaw = normalizeString(body.kidsCountBucket, 20);
  const kidsCountBucket = kidsCountBucketRaw || 'not-sure';
  const kidsCountActual = body.kidsCountActual === null || body.kidsCountActual === undefined
    ? null
    : normalizeWholeNumber(body.kidsCountActual);
  const designStyleRaw = normalizeString(body.designStyle, 40);
  const designStyle = designStyleRaw || 'not-sure';
  const firstName = normalizeString(body.firstName, 80);
  const lastName = normalizeString(body.lastName, 80);
  const email = normalizeEmail(body.email);
  const phone = normalizePhone(body.phone);
  const eventCity = normalizeString(body.eventCity, 120);
  const rawEventDate = normalizeString(body.eventDate, 20);
  const eventDate = normalizeDate(body.eventDate);
  const rawEventTime = normalizeString(body.eventTime, 20);
  const eventTime = normalizeTime(body.eventTime);
  const consentAcknowledgement = body.consentAcknowledgement === true || body.consentAcknowledgement === 'true';

  if (!hasMeaningfulCustomerField(body, services)) {
    return { ok: false, message: 'Please include your contact information.' };
  }
  if (!sourcePage) {
    return { ok: false, message: 'Source page is required.' };
  }
  const preferredContactMethod = normalizePreferredContactMethod(body.preferredContactMethod);
  if (preferredContactMethod === 'text') {
    const entered = typeof body.phone === 'string' ? body.phone.trim() : '';
    if (entered !== phone || !/^\+?[\d(). -]+$/.test(entered) || !/^\d{7,15}$/.test(entered.replace(/\D/g, ''))) {
      return { ok: false, message: 'Enter a valid mobile number for texts.' };
    }
  }
  if (!email && !phone) {
    return { ok: false, message: 'Enter a mobile number for texts or an email address.' };
  }
  if (!firstName && !lastName && !email && !phone) {
    return { ok: false, message: 'Contact identity is required.' };
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, message: 'A valid email address is required.' };
  }
  if (eventType && !EVENT_TYPE_ALLOWLIST.has(eventType)) {
    return { ok: false, message: 'Please select a valid event type.' };
  }
  if (rawServices.length > 0 && services.length === 0) {
    return { ok: false, message: 'Please select a valid service.' };
  }
  if (!KIDS_BUCKET_ALLOWLIST.has(kidsCountBucket)) {
    return { ok: false, message: 'Please select the number of participating children.' };
  }
  if (
    body.kidsCountActual !== undefined &&
    body.kidsCountActual !== null &&
    (kidsCountActual === null || kidsCountActual < 1 || kidsCountActual > 200)
  ) {
    return { ok: false, message: 'Please enter a whole number of children between 1 and 200.' };
  }
  if (!DESIGN_STYLE_ALLOWLIST.has(designStyle)) {
    return { ok: false, message: 'Please select a valid design style.' };
  }
  if (rawEventDate && !eventDate) {
    return { ok: false, message: 'Please enter a valid event date.' };
  }
  if (rawEventTime && !eventTime) {
    return { ok: false, message: 'Please enter a valid event time.' };
  }
  if (!consentAcknowledgement) {
    return { ok: false, message: 'Please confirm we may contact you about this request.' };
  }

  // Legacy clients sent "custom" alongside an unrelated numeric suggestion.
  // An explicitly unanswered window must never inherit that suggestion.
  const choice = body.durationChoice;
  const selected = body.selectedDurationMinutes;
  const selectedDurationMinutes = normalizeDuration(selected);
  if ((choice != null && choice !== 'over-8' && choice !== 'undecided') ||
      (choice != null && selected != null) ||
      (selected != null && selected !== 'custom' && selectedDurationMinutes === null)) {
    return { ok: false, message: 'Please choose a service window or request help choosing one.' };
  }
  const suggestion = normalizeDuration(body.recommendedDurationMinutes);
  const recommendedDurationMinutes = isServiceWindow(selectedDurationMinutes) && selectedDurationMinutes <= 240 &&
    resolveKidsCount(kidsCountBucket, kidsCountActual) !== null && supportsPaintingCapacity(services) &&
    isServiceWindow(suggestion) ? suggestion : null;

  return {
    ok: true,
    value: {
      eventType,
      services,
      kidsCountBucket,
      kidsCountActual,
      designStyle,
      selectedDurationMinutes,
      recommendedDurationMinutes,
      overEightHours: choice === 'over-8',
      branch: normalizeString(body.branch, 40) || 'custom-quote',
      quoteOutcome: normalizeNullableString(body.quoteOutcome, 80),
      eventDate,
      eventTime,
      eventCity,
      venueName: normalizeNullableString(body.venueName, 120),
      travelMiles: normalizeNumber(body.travelMiles),
      firstName,
      lastName,
      email,
      phone,
      specialRequests: normalizeNullableString(body.specialRequests, 1000),
      wizardVersion: normalizeString(body.wizardVersion, 80) || 'guided-wizard',
      submittedAt: normalizeNullableString(body.submittedAt, 40),
      consentAcknowledgement: true,
      lookbookInspirations: normalizeLookbookInspirations(body.lookbook_inspirations),
      preferredContactMethod,
      customerBudgetRaw: normalizeNullableString(body.customerBudget ?? body.budget ?? body.budget_range, 80),
      sourcePage,
      ...parseQuoteAttributionRequest(body),
    },
  };
}

function makeLeadId(): string {
  const random = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  return `lead_${random.replace(/[^a-zA-Z0-9]/g, '').slice(0, 28).toLowerCase()}`;
}

function getTravelBand(travelMiles: number | null): string {
  if (travelMiles === null) return 'unknown';
  if (travelMiles <= 20) return 'local-0-20';
  if (travelMiles <= 40) return 'zone-20-40';
  if (travelMiles <= 60) return 'zone-40-60-manual';
  return 'custom-over-60';
}

function buildCanonical(body: SanitizedQuoteRequest, leadId: string, now: string): CanonicalPlanMyPartyLead {
  const durationMinutes = body.selectedDurationMinutes;
  const travelMiles = body.travelMiles;
  let requiredArtistCount: number | null = null;
  const serviceWindowMinutes = durationMinutes;
  const kidsCount = resolveKidsCount(body.kidsCountBucket, body.kidsCountActual);
  let quoteClassification = 'custom-quote-required';
  let eventTotalCents: number | null = null;
  let retainerCents: number | null = null;
  let pricingModel: string | null = null;

  if (isServiceWindow(durationMinutes) && kidsCount !== null && supportsPaintingCapacity(body.services)) {
    const capacity = calculateCapacity({
      kidsCount,
      designStyle: body.designStyle,
      bookedDurationMinutes: durationMinutes,
    });
    requiredArtistCount = capacity.requiredArtistCount;
    const eligibility = assessEligibility({
      eventType: body.eventType,
      services: body.services,
      kidsCount,
      designStyle: body.designStyle,
      durationMinutes,
      travelMiles: travelMiles ?? 0,
      capacityResult: capacity,
    });
    if (eligibility.status === 'instant-book') {
      quoteClassification = body.quoteOutcome ?? 'instant-quote-eligible';
    }
    if (eligibility.pricing && quoteClassification !== 'custom-quote-required' &&
        quoteClassification !== 'manual-approval-required') {
      eventTotalCents = eligibility.pricing.eventTotalCents;
      retainerCents = eligibility.pricing.retainerCents;
      pricingModel = eligibility.pricing.pricingModel;
    }
  }

  return buildCanonicalLead({
    endpoint: 'quote-request',
    wave4: body.wave4,
    leadId,
    createdAt: now,
    sourcePage: body.sourcePage,
    landingPage: body.landingPage,
    sourcePath: body.sourcePath,
    referrer: body.referrer,
    firstLandingPage: body.firstLandingPage,
    firstSourcePath: body.firstSourcePath,
    firstReferrer: body.firstReferrer,
    submitLandingPage: body.submitLandingPage,
    submitSourcePath: body.submitSourcePath,
    submitReferrer: body.submitReferrer,
    firstName: body.firstName,
    lastName: body.lastName,
    email: body.email,
    phone: body.phone,
    preferredContactMethod: body.preferredContactMethod,
    eventType: body.eventType,
    eventDate: body.eventDate,
    startTime: body.eventTime,
    eventCity: body.eventCity,
    venueOrAddress: body.venueName,
    services: body.services,
    childCountBucket: body.kidsCountBucket,
    childCountActual: body.kidsCountActual,
    designStyle: body.designStyle,
    selectedDurationMinutes: body.selectedDurationMinutes,
    recommendedDurationMinutes: body.recommendedDurationMinutes,
    overEightHours: body.overEightHours,
    serviceWindowMinutes,
    requiredArtistCount,
    travelMiles,
    hasExactAddress: Boolean(body.venueName),
    quoteClassification,
    recommendationSummary: null,
    systemEstimatedTotalCents: eventTotalCents,
    systemRetainerCents: retainerCents,
    pricingModel,
    customerBudgetRaw: body.customerBudgetRaw,
    notes: body.specialRequests,
    utmSource: body.utmSource,
    utmMedium: body.utmMedium,
    utmCampaign: body.utmCampaign,
    utmTerm: body.utmTerm,
    utmContent: body.utmContent,
    gclid: body.gclid,
    gbraid: body.gbraid,
    wbraid: body.wbraid,
    fbclid: body.fbclid,
    msclkid: body.msclkid,
    firstUtmSource: body.firstUtmSource,
    firstUtmMedium: body.firstUtmMedium,
    firstUtmCampaign: body.firstUtmCampaign,
    firstUtmTerm: body.firstUtmTerm,
    firstUtmContent: body.firstUtmContent,
    firstGclid: body.firstGclid,
    firstGbraid: body.firstGbraid,
    firstWbraid: body.firstWbraid,
    submitUtmSource: body.submitUtmSource,
    submitUtmMedium: body.submitUtmMedium,
    submitUtmCampaign: body.submitUtmCampaign,
    submitUtmTerm: body.submitUtmTerm,
    submitUtmContent: body.submitUtmContent,
    submitGclid: body.submitGclid,
    submitGbraid: body.submitGbraid,
    submitWbraid: body.submitWbraid,
    consentAcknowledgement: body.consentAcknowledgement,
  });
}

export function buildQuoteAttributionCaptureInput(
  canonical: CanonicalPlanMyPartyLead,
): AttributionCaptureInput {
  const hasSubmitSnapshot = [
    canonical.submitLandingPage,
    canonical.submitSourcePath,
    canonical.submitUtmSource,
    canonical.submitUtmMedium,
    canonical.submitUtmCampaign,
    canonical.submitUtmTerm,
    canonical.submitUtmContent,
    canonical.submitGclid,
    canonical.submitGbraid,
    canonical.submitWbraid,
  ].some((value) => value !== null);

  const attribution = {
    landing_page: hasSubmitSnapshot ? canonical.submitLandingPage : canonical.landingPage,
    gclid: hasSubmitSnapshot ? canonical.submitGclid : canonical.gclid,
    gbraid: hasSubmitSnapshot ? canonical.submitGbraid : canonical.gbraid,
    wbraid: hasSubmitSnapshot ? canonical.submitWbraid : canonical.wbraid,
    utm_source: hasSubmitSnapshot ? canonical.submitUtmSource : canonical.utmSource,
    utm_medium: hasSubmitSnapshot ? canonical.submitUtmMedium : canonical.utmMedium,
    utm_campaign: hasSubmitSnapshot ? canonical.submitUtmCampaign : canonical.utmCampaign,
    utm_term: hasSubmitSnapshot ? canonical.submitUtmTerm : canonical.utmTerm,
    utm_content: hasSubmitSnapshot ? canonical.submitUtmContent : canonical.utmContent,
  };
  return {
    source_system: 'HFLA_PLAN_MY_PARTY',
    source_lead_id: canonical.leadId,
    submitted_at: canonical.createdAt,
    source_page: canonical.sourcePage,
    ...attribution,
  };
}

export async function handleQuoteRequest(
  request: Request,
  env: QuoteRequestEnv,
  execution?: QuoteRequestExecutionContext,
): Promise<Response> {
  if (request.method !== 'POST') {
    return failure('Method not allowed.', 405);
  }

  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return failure('Content-Type must be application/json.', 415);
  }

  let raw: Record<string, unknown>;
  let wire: string;
  try {
    const parsed = await readSubmissionJson(request);
    raw = parsed.input as Record<string, unknown>;
    wire = parsed.text;
  } catch (error) {
    logQuoteValidationFailure(request, null, 'malformed_json', ['json_body']);
    return failure('Invalid request body.', bodyErrorStatus(error));
  }

  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || raw.honeypot) return intakeFailure(400);
  const issue = captureIncompatibility(request, env);
  const missingSnapshot = raw.wave4 == null;
  const filtered = filterSubmissionMarketing(raw, wire, issue === null);
  raw = filtered.fields;
  const verified = formSource(raw, request);
  const sourcePage = verified || (raw.sourcePage || raw.source_page ? '/unverified-source/' : null);
  if (!verified || request.headers.get('sec-gpc') === '1') raw.wave4 = null;
  const leadId = makeLeadId();
  const createdAt = new Date().toISOString();
  const v2 = await intakeV2(request, env, raw, {
    ...parseQuoteAttributionRequest(raw), endpoint: 'quote-request', sourcePage, leadId, createdAt,
    protection: filtered.protection,
  });
  if (v2 instanceof Response) return v2;
  let canonical;
  if (v2) {
    canonical = v2;
  } else {
    const parsed = validatePayload(legacyDisplayFields(raw, filtered.protection), sourcePage);
    if (!parsed.ok) {
      logQuoteValidationFailure(request, raw, 'invalid_payload', [parsed.message]);
      return failure(parsed.message, 400);
    }
    const body = parsed.value;
    canonical = {
      ...buildCanonical(body, leadId, createdAt),
      lookbookInspirations: body.lookbookInspirations,
      wizardVersion: body.wizardVersion,
      submittedAt: body.submittedAt,
      travelBand: getTravelBand(body.travelMiles),
    };
  }
  const submission = {
    route: '/api/quote-request' as const,
    native: isNativeRequest(request),
    raw,
    clientKey: raw.quoteRequestIdempotencyKey,
    canonical,
    onStored: async () => {
      const skipped = issue !== null || !isOutcomeMeasurementCaptureEnabled(env) || canonical.isInternalTest
          || !canonical.wave4 || !measurementAllowed(canonical.wave4.consent);
      if (v2) recordCaptureDecision(env, issue, missingSnapshot, skipped);
      if (skipped) return;
      const measurement = buildQuoteAttributionCaptureInput(canonical);
      const capture = captureAttributionBestEffort(env, measurement, { discardedOptionalFields: filtered.discarded });
      if (execution) execution.waitUntil(capture);
      else await capture;
    },
  };
  return persistIntake(env, submission);
}
