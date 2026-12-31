-- Isolated qualification stores only. No automatic migration or live binding.
-- The private recovery database and its independent rescue store share this layout.
CREATE TABLE intake_continuity_v1 (
  ticket TEXT PRIMARY KEY,
  owner_hash TEXT,
  intent_hash TEXT NOT NULL,
  scope_hash TEXT NOT NULL,
  requested TEXT NOT NULL,
  route TEXT NOT NULL CHECK(route IN ('/api/lead','/api/quote-request')),
  status TEXT NOT NULL CHECK(status IN ('pending','held','refused','rescue','settled')),
  payload TEXT,
  payload_hash TEXT NOT NULL,
  CHECK ((status='settled') = (payload IS NULL))
);
CREATE INDEX continuity_owner_idx ON intake_continuity_v1(owner_hash,status);
CREATE INDEX continuity_open_idx ON intake_continuity_v1(scope_hash,status);
