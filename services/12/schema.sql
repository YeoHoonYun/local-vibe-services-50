CREATE TABLE IF NOT EXISTS s12_records (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s12_records_owner ON s12_records(owner_id);
CREATE INDEX IF NOT EXISTS idx_s12_records_status ON s12_records(status);

CREATE TABLE IF NOT EXISTS s12_audit (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  event TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s12_audit_owner ON s12_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s12_audit_record ON s12_audit(record_id);