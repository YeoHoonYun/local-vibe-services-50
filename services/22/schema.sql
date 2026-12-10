CREATE TABLE IF NOT EXISTS s22_records (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s22_records_owner ON s22_records(owner_id);
CREATE INDEX IF NOT EXISTS idx_s22_records_status ON s22_records(status);

CREATE TABLE IF NOT EXISTS s22_audit (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  event TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s22_audit_owner ON s22_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s22_audit_record ON s22_audit(record_id);