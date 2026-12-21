-- Candidate after 0009. No ingress, dispatcher, booking defaults or backfill.
-- Scope all three Stripe and application identities by account and mode.
CREATE TABLE IF NOT EXISTS stripe_payment_ledger_v1 (
  account_hash TEXT NOT NULL CHECK (length(account_hash)=64 AND account_hash NOT GLOB '*[^0-9a-f]*'),
  livemode INTEGER NOT NULL CHECK (livemode IN (0,1)),
  event_hash TEXT NOT NULL CHECK (length(event_hash)=64 AND event_hash NOT GLOB '*[^0-9a-f]*'),
  reference_hash TEXT NOT NULL CHECK (length(reference_hash)=64 AND reference_hash NOT GLOB '*[^0-9a-f]*'),
  booking_id TEXT NOT NULL CHECK (length(booking_id) BETWEEN 1 AND 128 AND booking_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  installment_id TEXT NOT NULL CHECK (length(installment_id) BETWEEN 1 AND 128 AND installment_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 99999999),
  currency TEXT NOT NULL CHECK (currency='usd'),
  received_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (received_at > 0),
  PRIMARY KEY (account_hash, livemode, reference_hash),
  UNIQUE (account_hash, livemode, event_hash),
  UNIQUE (account_hash, livemode, installment_id),
  CHECK (event_hash <> reference_hash AND account_hash NOT IN (event_hash, reference_hash))
) STRICT;

CREATE TABLE IF NOT EXISTS stripe_writeback_outbox_v1 (
  account_hash TEXT NOT NULL,
  livemode INTEGER NOT NULL,
  reference_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'disabled' CHECK (state='disabled'),
  PRIMARY KEY (account_hash, livemode, reference_hash),
  FOREIGN KEY (account_hash, livemode, reference_hash)
    REFERENCES stripe_payment_ledger_v1(account_hash, livemode, reference_hash)
) STRICT;

-- Reject REPLACE even when recursive delete triggers are off.
CREATE TRIGGER IF NOT EXISTS stripe_payment_ledger_v1_once
BEFORE INSERT ON stripe_payment_ledger_v1
WHEN EXISTS (SELECT 1 FROM stripe_payment_ledger_v1
  WHERE account_hash=NEW.account_hash AND livemode=NEW.livemode AND
    (reference_hash=NEW.reference_hash OR event_hash=NEW.event_hash OR installment_id=NEW.installment_id))
BEGIN
  SELECT RAISE(ABORT, 'payment identity already recorded');
END;

CREATE TRIGGER IF NOT EXISTS stripe_payment_ledger_v1_no_update
BEFORE UPDATE ON stripe_payment_ledger_v1
BEGIN
  SELECT RAISE(ABORT, 'immutable payment');
END;

CREATE TRIGGER IF NOT EXISTS stripe_payment_ledger_v1_no_delete
BEFORE DELETE ON stripe_payment_ledger_v1
BEGIN
  SELECT RAISE(ABORT, 'immutable payment');
END;

CREATE TRIGGER IF NOT EXISTS stripe_writeback_outbox_v1_once
BEFORE INSERT ON stripe_writeback_outbox_v1
WHEN EXISTS (SELECT 1 FROM stripe_writeback_outbox_v1
  WHERE account_hash=NEW.account_hash AND livemode=NEW.livemode AND reference_hash=NEW.reference_hash)
BEGIN
  SELECT RAISE(ABORT, 'writeback already recorded');
END;

CREATE TRIGGER IF NOT EXISTS stripe_writeback_outbox_v1_no_update
BEFORE UPDATE ON stripe_writeback_outbox_v1
BEGIN
  SELECT RAISE(ABORT, 'writeback disabled');
END;

CREATE TRIGGER IF NOT EXISTS stripe_writeback_outbox_v1_no_delete
BEFORE DELETE ON stripe_writeback_outbox_v1
BEGIN
  SELECT RAISE(ABORT, 'immutable writeback');
END;

CREATE TRIGGER IF NOT EXISTS stripe_payment_ledger_v1_queue
AFTER INSERT ON stripe_payment_ledger_v1
BEGIN
  INSERT INTO stripe_writeback_outbox_v1(account_hash,livemode,reference_hash)
    VALUES (NEW.account_hash, NEW.livemode, NEW.reference_hash);
END;
