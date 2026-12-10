CREATE TABLE IF NOT EXISTS s17_records (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s17_records_owner ON s17_records(owner_id);
CREATE INDEX IF NOT EXISTS idx_s17_records_status ON s17_records(status);

CREATE TABLE IF NOT EXISTS s17_audit (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  event TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s17_audit_record ON s17_audit(record_id);
CREATE INDEX IF NOT EXISTS idx_s17_audit_owner ON s17_audit(owner_id);