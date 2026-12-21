-- Manual, single D1 batch after 0008_quote_projection_key. No backfill.
-- Phase 2A website_intake owns identity, consent and deduplication.
-- website_intake_effects is the only authority for deliveries. No new senders.
-- Disable WEB_LEAD_CONVERSION_HANDOFF_ENABLED for a logical rollback.
-- If any permit exists retain this ledger, including consumed permits.
-- A pending permit is not a handoff. Only the atomic NULL -> timestamp
-- transition counts. The successful transition destroys the permit digest.
CREATE TABLE IF NOT EXISTS web_conversion_handoffs_v1 (
  immutable_lead_id TEXT NOT NULL REFERENCES website_intake(website_lead_id),
  conversion_stage TEXT NOT NULL CHECK (conversion_stage = 'web-lead-received'),
  issued_at INTEGER NOT NULL CHECK (typeof(issued_at) = 'integer'),
  permit_sha256 TEXT UNIQUE,
  accepted_at INTEGER,
  PRIMARY KEY (immutable_lead_id, conversion_stage),
  CHECK (
    (accepted_at IS NULL AND permit_sha256 IS NOT NULL
      AND length(permit_sha256) = 64 AND permit_sha256 NOT GLOB '*[^0-9a-f]*')
    OR (typeof(accepted_at) = 'integer' AND permit_sha256 IS NULL
      AND accepted_at >= issued_at AND accepted_at < issued_at + 300)
  )
);

-- Check original grants at issuance and at consumption. The view exposes
-- only allowed lead IDs. No operational payload enters the handoff ledger.
CREATE VIEW IF NOT EXISTS web_conversion_eligible_receipts_v1 AS
  SELECT website_lead_id AS lead_id FROM website_intake
  WHERE key_kind = 'client'
    AND json_type(canonical_payload_json, '$.consentAcknowledgement') = 'true'
    AND json_type(canonical_payload_json, '$.isInternalTest') = 'false'
    AND json_type(canonical_payload_json, '$.duplicateOfLeadId') = 'null'
    AND json_extract(canonical_payload_json, '$.wave4.consent.analytics_storage') = 'granted'
    AND json_extract(canonical_payload_json, '$.wave4.consent.ad_storage') = 'granted'
    AND json_extract(canonical_payload_json, '$.wave4.consent.ad_user_data') = 'granted';

-- Block replacement even when recursive delete triggers are off.
CREATE TRIGGER IF NOT EXISTS web_conversion_handoffs_v1_issue
BEFORE INSERT ON web_conversion_handoffs_v1
WHEN NEW.accepted_at IS NOT NULL OR NEW.issued_at <> unixepoch() OR EXISTS (
  SELECT 1 FROM web_conversion_handoffs_v1
  WHERE immutable_lead_id = NEW.immutable_lead_id OR permit_sha256 = NEW.permit_sha256
) OR NOT EXISTS (
  SELECT 1 FROM web_conversion_eligible_receipts_v1 WHERE lead_id = NEW.immutable_lead_id
)
BEGIN
  SELECT RAISE(ABORT, 'invalid conversion permit');
END;

CREATE TRIGGER IF NOT EXISTS web_conversion_handoffs_v1_accept_once
BEFORE UPDATE ON web_conversion_handoffs_v1
WHEN OLD.accepted_at IS NOT NULL OR NEW.accepted_at IS NOT unixepoch()
  OR NEW.immutable_lead_id <> OLD.immutable_lead_id
  OR NEW.conversion_stage <> OLD.conversion_stage OR NEW.issued_at <> OLD.issued_at
  OR NOT EXISTS (
    SELECT 1 FROM web_conversion_eligible_receipts_v1 WHERE lead_id = OLD.immutable_lead_id
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid conversion handoff change');
END;

CREATE TRIGGER IF NOT EXISTS web_conversion_handoffs_v1_no_delete
BEFORE DELETE ON web_conversion_handoffs_v1
BEGIN
  SELECT RAISE(ABORT, 'conversion handoffs are immutable');
END;
