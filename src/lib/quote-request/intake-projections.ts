// Read-only projection of one V2 receipt. All identifiers and JSON paths are
// local constants. The caller separately verifies ownership and the original
// operational payload. These comparisons never confer delivery authority.
const field = (path: string) => "json_extract(i.canonical_payload_json,'$." + path + "')";
const v2 = (path: string) => field('intakeV2.' + path);
const event = (path: string) => v2('event.' + path);
const plan = (path: string) => v2('projection.' + path);
const selected = (name: string) => "json_extract(chosen.value,'$." + name + "')";

// 0008. Compare stored columns independently of the redundant JSON copy.
// Owner outcome writebacks own the review, booking and qualification fields.
// Neither those fields nor updated_at are immutable intake projections.
const quoteFields = {
  event_type: 'eventType', event_date: 'eventDate', start_time: 'startTime',
  event_city: 'eventCity', venue_name: 'venueOrAddress', travel_miles: 'travelMiles',
  travel_band: 'travelBand', services_json: 'services', kids_count_bucket: 'childCountBucket',
  kids_count_actual: 'childCountActual', design_style: 'designStyle',
  service_window_minutes: 'serviceWindowMinutes', required_artist_count: 'requiredArtistCount',
  pricing_event_total_cents: 'systemEstimatedTotalCents', pricing_retainer_cents: 'systemRetainerCents',
  pricing_model: 'pricingModel', customer_first_name: 'firstName', customer_last_name: 'lastName',
  customer_email: 'email', customer_phone: 'phone', sanitized_notes: 'notes',
  lookbook_inspirations_json: 'lookbookInspirations', wizard_version: 'wizardVersion',
  client_submitted_at: 'submittedAt', source_page: 'sourcePage', preferred_contact_method: 'preferredContactMethod',
  child_count_confidence: 'childCountConfidence', duration_minutes: 'durationMinutes',
  duration_source: 'durationSource', computed_end_time: 'computedEndTime', travel_source: 'travelSource',
  travel_note: 'travelNote', customer_budget_provided: 'customerBudgetProvided',
  customer_budget_amount_cents: 'customerBudgetAmountCents', customer_budget_label: 'customerBudgetLabel',
  pricing_source: 'pricingSource', manual_review_reasons_json: 'manualReviewReasons',
  is_internal_test: 'isInternalTest', internal_test_reason: 'internalTestReason',
  utm_source: 'utmSource', utm_medium: 'utmMedium', utm_campaign: 'utmCampaign', utm_term: 'utmTerm',
  utm_content: 'utmContent', gclid: 'gclid', gbraid: 'gbraid', wbraid: 'wbraid', fbclid: 'fbclid',
  msclkid: 'msclkid', landing_page: 'landingPage', source_path: 'sourcePath', referrer: 'referrer',
  first_landing_page: 'firstLandingPage', first_source_path: 'firstSourcePath', first_referrer: 'firstReferrer',
  first_utm_source: 'firstUtmSource', first_utm_medium: 'firstUtmMedium', first_utm_campaign: 'firstUtmCampaign',
  first_utm_term: 'firstUtmTerm', first_utm_content: 'firstUtmContent', first_gclid: 'firstGclid',
  first_gbraid: 'firstGbraid', first_wbraid: 'firstWbraid', submit_landing_page: 'submitLandingPage',
  submit_source_path: 'submitSourcePath', submit_referrer: 'submitReferrer', submit_utm_source: 'submitUtmSource',
  submit_utm_medium: 'submitUtmMedium', submit_utm_campaign: 'submitUtmCampaign', submit_utm_term: 'submitUtmTerm',
  submit_utm_content: 'submitUtmContent', submit_gclid: 'submitGclid', submit_gbraid: 'submitGbraid',
  submit_wbraid: 'submitWbraid', source_confidence: 'sourceConfidence',
};
const columns = Object.entries(quoteFields).map(([column, key]) => 'q.' + column + ' IS ' + field(key)).join(' AND ');
const confirmed = (effect: string) => `EXISTS(SELECT 1 FROM website_intake_effects AS ack
  WHERE ack.website_lead_id=i.website_lead_id AND ack.effect='${effect}' AND ack.state='confirmed')`;
const quote = `(
  SELECT CASE WHEN i.route='/api/lead' THEN count(*)=0 ELSE count(*)=1 AND min(
    q.lead_id=i.website_lead_id AND q.idempotency_key='qrq_'||i.idempotency_key
    AND q.received_at=i.received_at AND q.canonical_payload_json=i.canonical_payload_json
    AND q.source='plan-my-party' AND q.consent_acknowledgement='contact-about-request'
    AND q.delivery_status='persisted_internal_queue'
    AND q.travel_fee_estimate_cents IS coalesce(${field('travelFeeCents')},0)
    AND q.quote_outcome IS coalesce(${field('quoteClassification')},'custom-review')
    AND (${field('protectedIntake')} IS NOT 1 OR q.owner_notification_queued IS (i.dispatch_state<>'disabled'))
    AND q.owner_notification_sent IS ${confirmed('owner')}
    AND q.sheet_written IS ${confirmed('sheet')}
    AND q.crm_posted IS ${confirmed('crm')}
    AND ${columns}
  ) END FROM quote_requests AS q
  WHERE q.lead_id=i.website_lead_id OR q.idempotency_key='qrq_'||i.idempotency_key
)`;

// 0011 and 0012. Check the chosen option, the alternatives and the menu.
// A general question must have no capacity row, even a mismatched one.
const choice = v2('coverageChoice');
const alternatives = v2('coverageChoices');
const capacity = `CASE WHEN ${v2('inquiryType')}='general' THEN
  NOT EXISTS(SELECT 1 FROM website_intake_capacity WHERE website_lead_id=i.website_lead_id)
ELSE (
  SELECT count(*)=1 AND min(
    c.policy_version IS ${plan('policyVersion')} AND c.location_mode IS ${event('locationMode')}
    AND c.travel_review IS ${plan('travelReview')} AND c.time_unsure IS ${event('timeUnsure')}
    AND c.requested_start_time IS nullif(${event('startTime')},'')
    AND c.requested_end_time IS nullif(${event('endTime')},'')
    AND c.count_mode IS ${event('countMode')} AND c.participating_children IS ${event('children')}
    AND c.all_services IS ${event('allServices')} AND c.staffing_model IS ${event('staffingModel')}
    AND c.requested_minutes IS ${plan('requestedMinutes')}
    AND c.booking_minutes IS CASE WHEN ${choice}='flexible' THEN ${selected('minutes')}
      ELSE ${plan('bookingMinutes')} END
    AND c.minutes_per_child IS ${plan('minutesPerChild')}
    AND c.children_per_artist IS ${plan('childrenPerArtist')}
    AND c.recommended_artists IS (SELECT json_extract(op.value,'$.artists') FROM json_each(${plan('options')}) AS op
      WHERE json_extract(op.value,'$.id')='recommended')
    AND c.coverage_choice IS ${choice} AND c.coverage_choices_json IS ${alternatives}
    AND (${choice} IS NULL OR chosen.value IS NOT NULL)
    AND c.selected_artists IS ${selected('artists')} AND c.selected_minutes IS ${selected('minutes')}
    AND c.selected_capacity IS ${selected('capacity')} AND c.selected_end_time IS ${selected('endTime')}
    AND c.review_reason IS coalesce(${plan('reviewReason')},CASE WHEN ${alternatives} IS NOT NULL
      THEN 'quote_alternatives' WHEN ${choice} IS NULL THEN 'coverage_not_selected' END)
    AND c.options_json IS ${plan('options')}
  ) FROM website_intake_capacity AS c
  LEFT JOIN json_each(${plan('options')}) AS chosen ON json_extract(chosen.value,'$.id')=${choice}
  WHERE c.website_lead_id=i.website_lead_id
) END`;

// 0007. Each retry consumes a committed failure. A subsequent observation
// advances two versions after an interrupted claim or three after settlement.
// A transport acknowledgement alone never creates a confirmed effect.
const effects = `(
  WITH history AS (
    SELECT h.*, lag(h.version) OVER sequence AS previous_version,
      lag(h.recorded_at) OVER sequence AS previous_time
    FROM website_intake_evidence AS h WHERE h.website_lead_id=i.website_lead_id
    WINDOW sequence AS (PARTITION BY h.effect ORDER BY h.version)
  )
  SELECT count(*)=3 AND count(DISTINCT e.effect)=3 AND min(coalesce(
    e.effect IN ('owner','sheet','crm') AND typeof(e.version)='integer'
    AND typeof(e.attempt_count)='integer' AND e.attempt_count BETWEEN 0 AND 3
    AND e.updated_at>=i.received_at AND strftime('%Y-%m-%dT%H:%M:%fZ',e.updated_at)=e.updated_at
    AND (SELECT count(*) FROM history AS h WHERE h.effect=e.effect)
      = e.attempt_count + (e.state IN ('failed','confirmed'))
    AND NOT EXISTS(SELECT 1 FROM history AS h WHERE h.effect=e.effect AND (
      length(h.evidence_ref)<>64 OR h.evidence_ref GLOB '*[^0-9a-f]*' OR typeof(h.version)<>'integer'
      OR h.recorded_at<coalesce(h.previous_time,i.received_at) OR h.recorded_at>e.updated_at
      OR strftime('%Y-%m-%dT%H:%M:%fZ',h.recorded_at) IS NOT h.recorded_at
      OR CASE WHEN h.previous_version IS NULL THEN h.version<>1 ELSE h.version-h.previous_version NOT IN (2,3) END
      OR (h.evidence_ref IS NOT e.evidence_ref AND (h.state<>'failed' OR h.version>=latest.version))
    ))
    AND CASE WHEN e.version=0 THEN
      e.state='pending' AND e.attempt_count=0 AND e.updated_at=i.received_at
      AND e.evidence_ref IS NULL AND e.failure_code IS NULL
    ELSE latest.website_lead_id=i.website_lead_id AND latest.effect=e.effect AND
      CASE e.state WHEN 'retrying' THEN
        e.attempt_count>0 AND latest.state='failed' AND latest.version=e.version-1 AND e.failure_code IS NULL
      WHEN 'pending' THEN
        e.attempt_count>0 AND latest.state='failed' AND latest.version=e.version-2
        AND (e.failure_code IS NULL OR e.failure_code='ack_unknown')
      ELSE latest.version=e.version AND latest.state=e.state AND latest.recorded_at=e.updated_at
        AND ((e.state='confirmed' AND e.failure_code IS NULL)
          OR (e.state='failed' AND e.failure_code='verified_absent'))
      END
    END
  ,0))
  FROM website_intake_effects AS e
  LEFT JOIN website_intake_evidence AS latest ON latest.evidence_ref=e.evidence_ref
  WHERE e.website_lead_id=i.website_lead_id
)`;

// A missing join, unknown state or NULL comparison must fail the whole check.
export const projectionSQL = `CASE WHEN
  ${v2('version')}='2' AND ${v2('inquiryType')} IN ('general','quote')
  AND i.website_lead_id=${field('leadId')} AND i.received_at=${field('createdAt')}
  AND i.source_page=${field('sourcePage')}
  AND ((i.route='/api/lead' AND ${field('endpoint')}='lead-adapter')
    OR (i.route='/api/quote-request' AND ${field('endpoint')}='quote-request' AND ${v2('inquiryType')}='quote'))
  AND ((i.key_kind='client' AND substr(i.idempotency_key,1,8)='request_'
    AND length(i.idempotency_key)=72 AND substr(i.idempotency_key,9) NOT GLOB '*[^0-9a-f]*')
    OR (i.key_kind='content' AND i.idempotency_key='content_'||i.website_lead_id))
  AND length(i.request_fingerprint)=64 AND i.request_fingerprint NOT GLOB '*[^0-9a-f]*'
  AND strftime('%Y-%m-%dT%H:%M:%fZ',i.received_at)=i.received_at
  AND strftime('%Y-%m-%dT%H:%M:%fZ',i.dispatch_updated_at)=i.dispatch_updated_at
  AND i.dispatch_updated_at>=i.received_at
  AND ((i.dispatch_state IN ('disabled','dispatching') AND i.dispatch_failure_code IS NULL
      AND i.dispatch_updated_at=i.received_at)
    OR (i.dispatch_state='accepted' AND i.dispatch_failure_code IS NULL)
    OR (i.dispatch_state='unknown' AND i.dispatch_failure_code='ack_unknown')
    OR (i.dispatch_state='failed' AND i.dispatch_failure_code IN ('configuration','http_error')))
  AND ${effects} AND ${capacity} AND ${quote}
  THEN 1 ELSE 0 END AS consistent`;
