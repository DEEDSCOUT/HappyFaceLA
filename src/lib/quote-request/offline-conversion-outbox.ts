import type { D1Database, D1Value } from '../booking/availability-types.ts';
import { adsAllowed, sanitizeSubmissionAttribution, TOUCH_TTL_MS } from '../outcome-measurement/submission-attribution.ts';
import type { CanonicalPlanMyPartyLead } from './canonical-lead.ts';

export type OfflineConversionEventName = 'qualified_lead' | 'quote_sent' | 'booked_event';

export type OfflineConversionEnv = {
  GOOGLE_ADS_OFFLINE_OUTBOX_ENABLED?: string;
};

export type OfflineConversionOutcomeInput = {
  qualifiedStatus?: string | null;
  quoteSentStatus?: string | null;
  bookedStatus?: string | null;
  bookedRevenueCents?: number | null;
  duplicateOfLeadId?: string | null;
  isInternalTest?: boolean;
  internalTestReason?: string | null;
};

export type OfflineConversionOutboxResult =
  | { queued: true; eventName: OfflineConversionEventName; orderId: string }
  | { queued: false; eventName: OfflineConversionEventName; reason: string };

export type OfflineConversionOutboxEligibility =
  | { eligible: true; eventName: OfflineConversionEventName }
  | { eligible: false; eventName: OfflineConversionEventName; reason: string };

export function isOfflineOutboxEnabled(env: OfflineConversionEnv): boolean {
  return String(env.GOOGLE_ADS_OFFLINE_OUTBOX_ENABLED ?? '').trim().toLowerCase() === 'true';
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeOutboxId(leadId: string, eventName: OfflineConversionEventName): string {
  return `gads_${leadId}_${eventName}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 140);
}

export function makeOfflineOrderId(leadId: string, eventName: OfflineConversionEventName): string {
  return `hfla:${leadId}:${eventName}`.slice(0, 140);
}

type ClickReceipt = Pick<CanonicalPlanMyPartyLead, 'createdAt' | 'wave4' | 'sourceConfidence'
  | 'gclid' | 'gbraid' | 'wbraid' | 'submitGclid' | 'submitGbraid' | 'submitWbraid'>;

// Validate the original touch as of submission. The destination's upload
// deadline is a separate decision made by the private exporter.
export function selectedClickId(lead: ClickReceipt, supportsBraid = true) {
  const submitted = Date.parse(lead.createdAt);
  if (!Number.isFinite(submitted) || new Date(submitted).toISOString() !== lead.createdAt) {
    return { reason: 'invalid_receipt_time' } as const;
  }
  const { consent, first, latest, attributionConflict } = sanitizeSubmissionAttribution(lead.wave4, submitted);
  if (!adsAllowed(consent)) return { reason: 'missing_ad_consent' } as const;
  if (attributionConflict || lead.sourceConfidence === 'manual_review') return { reason: 'attribution_conflict' } as const;
  const raw = lead.wave4?.latest;
  if (raw && (!Number.isSafeInteger(raw.at) || raw.at > submitted || submitted - raw.at >= TOUCH_TTL_MS)) {
    return { reason: 'invalid_touch_time' } as const;
  }
  const keys = ['gclid', 'gbraid', 'wbraid'] as const;
  if (keys.some(key => (raw?.params?.[key] ?? null) !== (latest?.params[key] ?? null)) ||
      (first && latest && first.at === latest.at && keys.some(key => first.params[key] !== latest.params[key]))) {
    return { reason: 'click_snapshot_conflict' } as const;
  }
  const { gclid = null, gbraid = null, wbraid = null } = latest?.params ?? {};
  if (!latest || !(gclid || gbraid || wbraid)) return { reason: 'missing_google_click_id' } as const;
  if (wbraid && (gclid || gbraid)) return { reason: 'mixed_wbraid' } as const;
  if (gclid && gclid === gbraid) return { reason: 'identical_click_ids' } as const;
  if ([gclid, gbraid, wbraid].some(id => id && (id.length < 8 ||
      /^(?:present|redacted|google_marker|undefined|not_provided|placeholder|unknown)$/i.test(id)))) {
    return { reason: 'invalid_click_id' } as const;
  }
  const { utm_source, utm_medium, utm_source_platform } = latest.params;
  if ((utm_source && !/^google$/i.test(utm_source)) ||
      (utm_medium && !/^(?:cpc|paid|paid_search|ppc|sem)$/i.test(utm_medium)) ||
      (utm_source_platform && !/^google(?:[ _-]?ads)?$/i.test(utm_source_platform))) {
    return { reason: 'attribution_conflict' } as const;
  }
  if (gclid !== lead.gclid || gbraid !== lead.gbraid || wbraid !== lead.wbraid
    || gclid !== lead.submitGclid || gbraid !== lead.submitGbraid || wbraid !== lead.submitWbraid) {
    return { reason: 'click_snapshot_conflict' } as const;
  }
  if ((gbraid || wbraid) && !supportsBraid) return { reason: 'braid_unsupported' } as const;
  // Revisiting with an already captured ID cannot renew its upload clock.
  // Never take a missing identifier from the earlier visit.
  const repeated = keys.some(key => latest.params[key] && latest.params[key] === lead.wave4?.first?.params?.[key]);
  if (repeated && !first) return { reason: 'invalid_touch_time' } as const;
  return { gclid, gbraid, wbraid, at: repeated && first ? first.at : latest.at, consent } as const;
}

function eventValueCents(lead: CanonicalPlanMyPartyLead, eventName: OfflineConversionEventName, outcome: OfflineConversionOutcomeInput): number | null {
  if (eventName === 'booked_event') {
    return outcome.bookedRevenueCents ?? lead.bookedRevenueCents ?? null;
  }
  return null;
}

function effectiveQualifiedStatus(lead: CanonicalPlanMyPartyLead, outcome: OfflineConversionOutcomeInput): string | null | undefined {
  return outcome.qualifiedStatus ?? lead.qualifiedStatus;
}

function effectiveBookedRevenueCents(lead: CanonicalPlanMyPartyLead, outcome: OfflineConversionOutcomeInput): number | null | undefined {
  return outcome.bookedRevenueCents ?? lead.bookedRevenueCents;
}

function isPositiveRevenueCents(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function conversionActionName(eventName: OfflineConversionEventName): string {
  switch (eventName) {
    case 'qualified_lead':
      return 'HFLA | Offline | Qualified Lead';
    case 'quote_sent':
      return 'HFLA | Offline | Quote Sent';
    case 'booked_event':
      return 'HFLA | Offline | Booked Event';
  }
}

function suppressionReason(
  lead: CanonicalPlanMyPartyLead,
  eventName: OfflineConversionEventName,
  outcome: OfflineConversionOutcomeInput,
): string | null {
  if (outcome.isInternalTest || lead.isInternalTest) return outcome.internalTestReason || lead.internalTestReason || 'internal_test';
  if (outcome.duplicateOfLeadId || lead.duplicateOfLeadId) return 'duplicate_lead';
  const qualifiedStatus = effectiveQualifiedStatus(lead, outcome);
  if (qualifiedStatus !== 'qualified') return `qualified_status_${qualifiedStatus || 'missing'}`;
  const clickId = selectedClickId(lead);
  if (clickId.reason) return clickId.reason;
  if (eventName === 'quote_sent' && (outcome.quoteSentStatus ?? lead.quoteSentStatus) !== 'sent') return 'quote_not_sent';
  if (eventName === 'booked_event') {
    if ((outcome.bookedStatus ?? lead.bookedStatus) !== 'booked') return 'not_booked';
    if (!isPositiveRevenueCents(effectiveBookedRevenueCents(lead, outcome))) return 'booked_revenue_missing';
  }
  return null;
}

export function evaluateOfflineConversionOutboxEvent(
  lead: CanonicalPlanMyPartyLead,
  eventName: OfflineConversionEventName,
  outcome: OfflineConversionOutcomeInput,
): OfflineConversionOutboxEligibility {
  const suppressed = suppressionReason(lead, eventName, outcome);
  if (suppressed) return { eligible: false, eventName, reason: suppressed };
  return { eligible: true, eventName };
}

export function evaluateOfflineConversionOutboxEvents(
  lead: CanonicalPlanMyPartyLead,
  outcome: OfflineConversionOutcomeInput,
): OfflineConversionOutboxEligibility[] {
  return [
    evaluateOfflineConversionOutboxEvent(lead, 'qualified_lead', outcome),
    evaluateOfflineConversionOutboxEvent(lead, 'quote_sent', outcome),
    evaluateOfflineConversionOutboxEvent(lead, 'booked_event', outcome),
  ];
}

export async function queueOfflineConversionOutboxEvent(
  db: D1Database,
  lead: CanonicalPlanMyPartyLead,
  eventName: OfflineConversionEventName,
  outcome: OfflineConversionOutcomeInput,
  env: OfflineConversionEnv,
): Promise<OfflineConversionOutboxResult> {
  if (!isOfflineOutboxEnabled(env)) return { queued: false, eventName, reason: 'feature_flag_disabled' };

  const eligibility = evaluateOfflineConversionOutboxEvent(lead, eventName, outcome);
  if (!eligibility.eligible) return { queued: false, eventName, reason: eligibility.reason };

  const clickId = selectedClickId(lead);
  if (clickId.reason) return { queued: false, eventName, reason: clickId.reason };
  // The legacy CHECK admits one ID only. Never split or truncate a valid
  // pair. The offline operator projects it directly from both receipts.
  if (clickId.gclid && clickId.gbraid) return { queued: false, eventName, reason: 'paired_ids_require_private_export' };
  const orderId = makeOfflineOrderId(lead.leadId, eventName);
  const timestamp = nowIso();
  const valueCents = eventValueCents(lead, eventName, outcome);
  const values: D1Value[] = [
    makeOutboxId(lead.leadId, eventName),
    lead.leadId,
    eventName,
    conversionActionName(eventName),
    timestamp,
    timestamp,
    valueCents === null ? null : valueCents / 100,
    'USD',
    orderId,
    clickId.gclid,
    clickId.gbraid,
    clickId.wbraid,
    null,
    null,
    'GRANTED',
    lead.sourceConfidence,
    outcome.qualifiedStatus ?? lead.qualifiedStatus,
    outcome.quoteSentStatus ?? lead.quoteSentStatus,
    outcome.bookedStatus ?? lead.bookedStatus,
    valueCents,
    'queued',
    null,
    0,
    null,
    null,
    null,
    null,
    null,
    `${lead.leadId}:${eventName}:${timestamp}:${valueCents ?? ''}`,
    timestamp,
    timestamp,
  ];

  const inserted = await db.prepare(
    `INSERT INTO google_ads_offline_conversion_outbox (
      outbox_id, lead_id, event_name, conversion_action_name,
      conversion_time_utc, conversion_time_pacific, conversion_value, currency_code,
      order_id, gclid, gbraid, wbraid, hashed_email_sha256, hashed_phone_sha256,
      ad_user_data_consent, source_confidence_at_export, qualified_status_snapshot,
      quote_sent_status_snapshot, booked_status_snapshot, booked_revenue_cents_snapshot,
      status, suppression_reason, attempt_count, last_attempt_at_utc, last_error_code,
      last_error_message, google_ads_upload_job_id, google_ads_result_resource_name,
      payload_hash, created_at_utc, updated_at_utc
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(lead_id, event_name) DO NOTHING`,
  ).bind(...values).run();

  if (inserted.success !== true) return { queued: false, eventName, reason: 'storage_unconfirmed' };
  if (inserted.meta?.changes === 0) return { queued: false, eventName, reason: 'already_queued' };
  return { queued: true, eventName, orderId };
}

export async function queueOfflineConversionOutboxEvents(
  db: D1Database,
  lead: CanonicalPlanMyPartyLead,
  outcome: OfflineConversionOutcomeInput,
  env: OfflineConversionEnv,
): Promise<OfflineConversionOutboxResult[]> {
  return Promise.all([
    queueOfflineConversionOutboxEvent(db, lead, 'qualified_lead', outcome, env),
    queueOfflineConversionOutboxEvent(db, lead, 'quote_sent', outcome, env),
    queueOfflineConversionOutboxEvent(db, lead, 'booked_event', outcome, env),
  ]);
}
