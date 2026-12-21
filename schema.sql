-- Times are stored as Unix seconds (UTC). The sheet's tz is used for display and for generating slots.
-- Admin and cancel tokens are stored only as SHA-256 hashes.

CREATE TABLE IF NOT EXISTS sheets (
  id               TEXT PRIMARY KEY,
  admin_token      TEXT NOT NULL UNIQUE,
  admin_token_hash TEXT,
  title            TEXT NOT NULL,
  note             TEXT NOT NULL DEFAULT '',
  tz               TEXT NOT NULL,
  ranges_json      TEXT NOT NULL,
  recovery_email   TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sheets_admin_hash ON sheets (admin_token_hash);
CREATE INDEX IF NOT EXISTS idx_sheets_created ON sheets (created_at);

CREATE TABLE IF NOT EXISTS slots (
  id        TEXT PRIMARY KEY,
  sheet_id  TEXT NOT NULL REFERENCES sheets(id),
  starts_at INTEGER NOT NULL,
  ends_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slots_sheet ON slots (sheet_id, starts_at);

-- One claim per slot. The UNIQUE constraint on slot_id is what prevents double-booking.
CREATE TABLE IF NOT EXISTS claims (
  id                TEXT PRIMARY KEY,
  slot_id           TEXT NOT NULL UNIQUE REFERENCES slots(id),
  name              TEXT NOT NULL,
  email             TEXT,
  email_verified    INTEGER NOT NULL DEFAULT 0,
  verify_token_hash TEXT,
  remind_before_min INTEGER NOT NULL DEFAULT 0,
  cancel_token      TEXT NOT NULL UNIQUE,
  cancel_token_hash TEXT,
  reminded_at       INTEGER,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claims_reminders ON claims (reminded_at, remind_before_min);
CREATE INDEX IF NOT EXISTS idx_claims_cancel_hash ON claims (cancel_token_hash);
CREATE INDEX IF NOT EXISTS idx_claims_verify_hash ON claims (verify_token_hash);

CREATE TABLE IF NOT EXISTS rate_limits (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         TEXT PRIMARY KEY,
  sheet_id   TEXT,
  action     TEXT NOT NULL,
  ip         TEXT,
  created_at INTEGER NOT NULL
);
