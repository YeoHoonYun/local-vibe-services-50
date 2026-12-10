CREATE TABLE IF NOT EXISTS s03_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s03_records_owner ON s03_records(owner_id);
CREATE INDEX IF NOT EXISTS idx_s03_records_status ON s03_records(status);

CREATE TABLE IF NOT EXISTS s03_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s03_audit_owner ON s03_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s03_audit_record ON s03_audit(record_id);