CREATE TABLE IF NOT EXISTS s48_records (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s48_records_owner ON s48_records(owner_id);

CREATE TABLE IF NOT EXISTS s48_audit (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  event TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s48_audit_owner ON s48_audit(owner_id);