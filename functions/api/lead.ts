import { canaryPermit, guardIntake } from '../../src/lib/forms/intake-maintenance.ts';
import { isNativeRequest, wrapNative } from '../../src/lib/forms/native-post.ts';
import { intakeV2 } from '../../src/lib/forms/server-v2.ts';
import { intakeFailure, persistIntake, type IntakeEnv } from '../../src/lib/quote-request/intake.ts';
import {
  buildCanonicalLead,
  type CanonicalPlanMyPartyLead,
} from '../../src/lib/quote-request/canonical-lead.ts';
import {
    captureAttributionBestEffort,
    isOutcomeMeasurementCaptureEnabled,
} from '../../src/lib/outcome-measurement/attribution-store.ts';
import { captureBindings, captureCompatible, withConversionPermit } from '../../src/lib/outcome-measurement/conversion-handoff.ts';
import { attributionFields, formPath, formSource, measurementAllowed, sanitizeSubmissionAttribution,
    type SubmissionAttribution } from '../../src/lib/outcome-measurement/submission-attribution.ts';
import { readSubmissionJson } from '../../src/lib/forms/submission-json.ts';
import { bodyErrorStatus } from '../../src/lib/forms/bounded-body.ts';
import { filterSubmissionMarketing, legacyDisplayFields } from '../../src/lib/outcome-measurement/marketing-fields.ts';
import type {
    AttributionCaptureInput,
    OutcomeMeasurementEnv,
} from '../../src/lib/outcome-measurement/contracts.ts';

type Env = OutcomeMeasurementEnv & IntakeEnv;

type LeadPayload = {
    quoteRequestIdempotencyKey?: string;
    wave4?: unknown;
    first_name?: string;
    last_name?: string;
    phone?: string;
    email?: string;
    event_date?: string;
    event_start_time?: string;
    event_city?: string;
    event_address_or_cross_streets_optional?: string;
    event_type?: string;
    estimated_guest_count?: string | number;
    children_count_optional?: string | number;
    services_requested?: string[];
    budget_range?: string;
    message?: string;
    landing_page?: string;
    source_page?: string;
    utm_source?: string;
    utm_medium?: string;
    utm_campaign?: string;
    utm_term?: string;
    utm_content?: string;
    gclid?: string;
    gbraid?: string;
    wbraid?: string;
    fbclid?: string;
    msclkid?: string;
    lead_source?: string;
    source_path?: string;
    campaign?: string;
    selected_package?: string;
    organization_venue_name?: string;
    package_interest?: string;
    painting_window?: string;
    venue_permission_confirmed?: string;
    need_invoice_coi?: string;
    consent_to_contact?: boolean | string;
    honeypot?: string;
};

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 6;
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store"
        }
    });
}

function normalizeString(input: unknown): string {
    return String(input ?? "").trim();
}

export type ParsedLeadAttributionRequest = {
    wave4: SubmissionAttribution;
    landingPage: string | null;
    sourcePage: string | null;
    gclid: string | null;
    gbraid: string | null;
    wbraid: string | null;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmTerm: string | null;
    utmContent: string | null;
};

export function createLeadAttributionRequestParser(
    mutate?: (parsed: ParsedLeadAttributionRequest) => ParsedLeadAttributionRequest,
) {
    return function parseLeadAttributionRequest(input: Record<string, unknown>, request: Request): ParsedLeadAttributionRequest {
        const sourcePage = formSource(input, request);
        const wave4 = sanitizeSubmissionAttribution(sourcePage && request.headers.get('sec-gpc') !== '1' ? input.wave4 : null);
        const parsed: ParsedLeadAttributionRequest = {
            ...attributionFields(wave4),
            landingPage: wave4.consent.analytics_storage === 'granted' ? formPath(input.landing_page) : null,
            sourcePage,
        };
        return mutate ? mutate(parsed) : parsed;
    };
}

export const parseLeadAttributionRequest = createLeadAttributionRequestParser();

export function buildLeadAttributionCaptureInput(input: {
    sourceLeadId: string;
    submittedAt: string;
    landingPage: string | null;
    sourcePage: string | null;
    gclid: string | null;
    gbraid: string | null;
    wbraid: string | null;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmTerm: string | null;
    utmContent: string | null;
}): AttributionCaptureInput {
    return {
        source_system: "HFLA_WEB_LEAD",
        source_lead_id: input.sourceLeadId,
        submitted_at: input.submittedAt,
        landing_page: input.landingPage,
        source_page: input.sourcePage,
        gclid: input.gclid,
        gbraid: input.gbraid,
        wbraid: input.wbraid,
        utm_source: input.utmSource,
        utm_medium: input.utmMedium,
        utm_campaign: input.utmCampaign,
        utm_term: input.utmTerm,
        utm_content: input.utmContent,
    };
}

const NON_CUSTOMER_VALUES = new Set([
    "",
    "not provided",
    "not available",
    "needs confirmation",
    "unavailable",
    "unknown",
    "not-sure",
    "not_provided",
    "customer budget: not provided"
]);

function isMeaningfulLeadText(input: unknown): boolean {
    const normalized = normalizeString(input).toLowerCase();
    return Boolean(normalized) && !NON_CUSTOMER_VALUES.has(normalized);
}

function normalizeStringArray(input: unknown): string[] {
    if (!Array.isArray(input)) {
        return [];
    }
    return input.map((item) => normalizeString(item)).filter(Boolean);
}

function hasLegitimateCustomerField(payload: LeadPayload): boolean {
    return (
        isMeaningfulLeadText(payload.first_name) ||
        isMeaningfulLeadText(payload.last_name) ||
        isMeaningfulLeadText(payload.phone) ||
        isMeaningfulLeadText(payload.email) ||
        isMeaningfulLeadText(payload.event_date) ||
        isMeaningfulLeadText(payload.event_start_time) ||
        isMeaningfulLeadText(payload.event_city) ||
        isMeaningfulLeadText(payload.event_address_or_cross_streets_optional) ||
        isMeaningfulLeadText(payload.event_type) ||
        isMeaningfulLeadText(payload.estimated_guest_count) ||
        isMeaningfulLeadText(payload.children_count_optional) ||
        normalizeStringArray(payload.services_requested).length > 0 ||
        isMeaningfulLeadText(payload.budget_range) ||
        isMeaningfulLeadText(payload.message) ||
        isMeaningfulLeadText(payload.selected_package) ||
        isMeaningfulLeadText(payload.organization_venue_name) ||
        isMeaningfulLeadText(payload.package_interest) ||
        isMeaningfulLeadText(payload.painting_window)
    );
}

function logLeadValidationFailure(
    request: Request,
    input: LeadPayload | null,
    code: string,
    missingFields: string[],
): void {
    console.warn("[lead] invalid lead payload rejected", {
        timestamp: new Date().toISOString(),
        endpoint: "lead",
        method: request.method,
        sourcePagePresent: Boolean(input && (input.source_page || input.source_path)),
        payloadFieldCount: input ? Object.keys(input).length : 0,
        missingRequiredFields: missingFields,
        userAgentPresent: Boolean(request.headers.get("user-agent")),
        requestIdPresent: Boolean(request.headers.get("cf-ray") || request.headers.get("x-request-id")),
        validationErrorCode: code
    });
}

function validateLead(payload: LeadPayload): Record<string, string> {
    const errors: Record<string, string> = {};
    const hasPhone = isMeaningfulLeadText(payload.phone);
    const hasEmail = isMeaningfulLeadText(payload.email);

    if (!isMeaningfulLeadText(payload.source_page) && !isMeaningfulLeadText(payload.source_path)) {
        errors.source_page = "Source page is required.";
    }
    if (!hasPhone && !hasEmail) {
        errors.contact = "Enter a mobile number for texts or an email address.";
    }
    if (
        hasEmail &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeString(payload.email).toLowerCase())
    ) {
        errors.email = "A valid email address is required.";
    }
    if (
        !isMeaningfulLeadText(payload.first_name) &&
        !isMeaningfulLeadText(payload.last_name) &&
        !hasPhone &&
        !hasEmail
    ) {
        errors.contact_identity = "Contact identity is required.";
    }
    if (!hasLegitimateCustomerField(payload)) {
        errors.customer_payload = "At least one customer-provided field is required.";
    }

    return errors;
}

function isRateLimited(ip: string): boolean {
    const now = Date.now();
    const existing = rateLimitMap.get(ip);

    if (!existing || now > existing.resetAt) {
        rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
        return false;
    }

    if (existing.count >= RATE_LIMIT_MAX) {
        return true;
    }

    existing.count += 1;
    rateLimitMap.set(ip, existing);
    return false;
}

function legacyChildCount(p: LeadPayload): { bucket: string; actual: number | null } {
    const childrenRaw = String(p.children_count_optional ?? "").trim();
    const actual = /^\d+$/.test(childrenRaw) ? Number(childrenRaw) : null;
    const guest = String(p.estimated_guest_count ?? "").trim();
    const bucket = guest || (actual !== null ? String(actual) : "not-sure");
    return { bucket: bucket || "not-sure", actual };
}

function legacyLeadToCanonical(
    p: LeadPayload, leadId: string, now: string, parsed: ParsedLeadAttributionRequest,
): CanonicalPlanMyPartyLead {
    const { bucket, actual } = legacyChildCount(p);
    return buildCanonicalLead({
        endpoint: "lead-adapter",
        leadId,
        createdAt: now,
        sourcePage: String(p.source_page ?? "") || null,
        firstName: String(p.first_name ?? ""),
        lastName: String(p.last_name ?? ""),
        email: String(p.email ?? ""),
        phone: String(p.phone ?? "") || null,
        preferredContactMethod: "not_provided",
        eventType: String(p.event_type ?? ""),
        eventDate: String(p.event_date ?? "") || null,
        startTime: String(p.event_start_time ?? "") || null,
        eventCity: String(p.event_city ?? ""),
        venueOrAddress: String(p.event_address_or_cross_streets_optional ?? "") || null,
        services: Array.isArray(p.services_requested) ? p.services_requested : [],
        childCountBucket: bucket,
        childCountActual: actual,
        designStyle: "",
        selectedDurationMinutes: null,
        recommendedDurationMinutes: null,
        serviceWindowMinutes: null,
        requiredArtistCount: null,
        travelMiles: null,
        hasExactAddress: Boolean(String(p.event_address_or_cross_streets_optional ?? "").trim()),
        quoteClassification: null,
        recommendationSummary: null,
        systemEstimatedTotalCents: null,
        systemRetainerCents: null,
        pricingModel: null,
        customerBudgetRaw: String(p.budget_range ?? "") || null,
        notes: String(p.message ?? "") || null,
        ...attributionFields(parsed.wave4),
        landingPage: parsed.landingPage,
        sourcePath: parsed.sourcePage,
        consentAcknowledgement: p.consent_to_contact === true,
    });
}

type LeadContext = {
    request: Request;
    env: Env;
    data?: Record<string, unknown>;
    waitUntil?: (promise: Promise<unknown>) => void;
};

const originalRequest = (context: LeadContext): Promise<Response> => {
    const env = captureBindings(context);
    return wrapNative(context.request, async request =>
        withConversionPermit(request, env, await handleLead(request, context, env)));
};

async function handleLead(request: Request, context: LeadContext, env: Env): Promise<Response> {
    if (request.method !== "POST") {
        return json({ ok: false, error: "Method not allowed" }, 405);
    }

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
        return json({ ok: false, error: "Unsupported media type" }, 415);
    }

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (isRateLimited(ip)) {
        return json({ ok: false, error: "Too many requests" }, 429);
    }

    let input: LeadPayload;
    let wire: string;
    try {
        const parsed = await readSubmissionJson(request);
        input = parsed.input as LeadPayload;
        wire = parsed.text;
    } catch (error) {
        logLeadValidationFailure(request, null, "malformed_json", ["json_body"]);
        return json({ ok: false, error: "Invalid JSON payload" }, bodyErrorStatus(error));
    }

    if (!input || Array.isArray(input) || typeof input !== "object" || normalizeString(input.honeypot)) {
        return intakeFailure(400);
    }

    const compatible = captureCompatible(request, env);
    const filtered = filterSubmissionMarketing(input, wire, compatible);
    input = filtered.fields;
    const parsedAttribution = parseLeadAttributionRequest(input, request);

    const sourcePage = parsedAttribution.sourcePage ||
        (input.source_page || input.source_path ? '/unverified-source/' : undefined);
    const leadId = crypto.randomUUID();
    const submittedAt = new Date().toISOString();
    const v2 = await intakeV2(request, env, input, {
        endpoint: 'lead-adapter', leadId, createdAt: submittedAt,
        ...parsedAttribution, sourcePath: parsedAttribution.sourcePage,
        protection: filtered.protection,
    });
    if (v2 instanceof Response) return v2;
    const canonical = v2 ?? normalizeLegacyLead(legacyDisplayFields(input, filtered.protection),
        sourcePage, parsedAttribution, leadId, submittedAt, request);
    if (canonical instanceof Response) return canonical;
    const submission = {
        route: "/api/lead" as const,
        native: isNativeRequest(request),
        raw: input,
        clientKey: input.quoteRequestIdempotencyKey,
        canary: canaryPermit(request),
        canonical,
        onStored: async () => {
            if (!compatible || !isOutcomeMeasurementCaptureEnabled(env) || canonical.isInternalTest
                || canonical.intakeV2?.inquiryType === 'general'
                || !measurementAllowed(parsedAttribution.wave4.consent)) return;
            const capture = captureAttributionBestEffort(env, buildLeadAttributionCaptureInput({
                sourceLeadId: leadId,
                submittedAt,
                ...parsedAttribution,
            }), { discardedOptionalFields: filtered.discarded });
            if (typeof context.waitUntil === "function") context.waitUntil(capture);
            else await capture;
        },
    };
    return persistIntake(env, submission);
}

function normalizeLegacyLead(input: LeadPayload, sourcePage: string | undefined,
    parsedAttribution: ParsedLeadAttributionRequest, leadId: string, submittedAt: string,
    request: Request): CanonicalPlanMyPartyLead | Response {
    const soccer = sourcePage === '/soccer-fan-face-painting-los-angeles/';
    const normalized: LeadPayload = {
        first_name: normalizeString(input.first_name),
        last_name: normalizeString(input.last_name),
        phone: normalizeString(input.phone),
        email: normalizeString(input.email),
        event_date: normalizeString(input.event_date),
        event_start_time: normalizeString(input.event_start_time),
        event_city: normalizeString(input.event_city),
        event_address_or_cross_streets_optional: normalizeString(input.event_address_or_cross_streets_optional),
        event_type: normalizeString(input.event_type),
        estimated_guest_count: normalizeString(input.estimated_guest_count),
        children_count_optional: normalizeString(input.children_count_optional),
        services_requested: normalizeStringArray(input.services_requested),
        budget_range: normalizeString(input.budget_range),
        message: normalizeString(input.message),
        source_page: sourcePage,
        utm_source: parsedAttribution.utmSource || undefined,
        utm_medium: parsedAttribution.utmMedium || undefined,
        utm_campaign: parsedAttribution.utmCampaign || undefined,
        utm_term: parsedAttribution.utmTerm || undefined,
        utm_content: parsedAttribution.utmContent || undefined,
        lead_source: soccer ? "soccer_fan_face_painting_los_angeles"
            : parsedAttribution.utmSource?.toLowerCase() === "yelp" ? "yelp" : sourcePage,
        source_path: sourcePage,
        campaign: soccer ? "international_soccer_season" : undefined,
        selected_package: normalizeString(input.selected_package || input.package_interest),
        organization_venue_name: normalizeString(input.organization_venue_name),
        package_interest: normalizeString(input.package_interest),
        painting_window: normalizeString(input.painting_window),
        venue_permission_confirmed: normalizeString(input.venue_permission_confirmed),
        need_invoice_coi: normalizeString(input.need_invoice_coi),
        consent_to_contact: input.consent_to_contact
    };

    const errors = validateLead(normalized);
    if (Object.keys(errors).length) {
        logLeadValidationFailure(request, normalized, "invalid_payload", Object.keys(errors));
        return json({ ok: false, errors }, 400);
    }

    const attributionSummary = [
        normalized.lead_source ? `lead_source=${normalized.lead_source}` : "",
        normalized.source_path ? `source_path=${normalized.source_path}` : "",
        normalized.utm_source ? `utm_source=${normalized.utm_source}` : "",
        normalized.utm_medium ? `utm_medium=${normalized.utm_medium}` : "",
        normalized.utm_campaign ? `utm_campaign=${normalized.utm_campaign}` : "",
    ].filter(Boolean).join("; ");
    const proofNotes = [attributionSummary, normalized.message].filter(Boolean).join("\n\n") || null;
    const canonical = {
        ...legacyLeadToCanonical({
            ...normalized,
            message: proofNotes || normalized.message || "",
        }, leadId, submittedAt, parsedAttribution),
        // Preserve normalized adapter-specific fields on the private record.
        leadSource: normalized.lead_source,
        campaign: normalized.campaign,
        selectedPackage: normalized.selected_package,
        message: normalized.message,
        organizationVenueName: normalized.organization_venue_name,
        packageInterest: normalized.package_interest,
        paintingWindow: normalized.painting_window,
        venuePermissionConfirmed: normalized.venue_permission_confirmed,
        needInvoiceCoi: normalized.need_invoice_coi,
        consentAcknowledgement: [true, "true", "on", "yes", "1"].includes(normalized.consent_to_contact ?? false),
    };
    return canonical;
}

export const onRequest = guardIntake(originalRequest, true);
