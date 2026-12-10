CREATE TABLE IF NOT EXISTS s42_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s42_records_owner ON s42_records(owner_id);
CREATE INDEX IF NOT EXISTS idx_s42_records_status ON s42_records(status);

CREATE TABLE IF NOT EXISTS s42_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s42_audit_record ON s42_audit(record_id);
CREATE INDEX IF NOT EXISTS idx_s42_audit_owner ON s42_audit(owner_id);