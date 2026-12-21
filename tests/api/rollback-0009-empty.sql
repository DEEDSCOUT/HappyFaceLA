-- Local rehearsal or a separately authorized empty-schema reversal only.
-- Run in a single D1 batch. A nonempty ledger violates the CHECK and aborts
-- the batch. After issuance, disable the feature and retain all ledger rows.
CREATE TABLE rollback_0009_empty_guard (n INTEGER CHECK (n = 0));
INSERT INTO rollback_0009_empty_guard SELECT count(*) FROM web_conversion_handoffs_v1;
DROP TABLE rollback_0009_empty_guard;
DROP TRIGGER web_conversion_handoffs_v1_no_delete;
DROP TRIGGER web_conversion_handoffs_v1_accept_once;
DROP TRIGGER web_conversion_handoffs_v1_issue;
DROP VIEW web_conversion_eligible_receipts_v1;
DROP TABLE web_conversion_handoffs_v1;
