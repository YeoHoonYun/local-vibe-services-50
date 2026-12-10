CREATE TABLE IF NOT EXISTS s01_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s01_records_owner ON s01_records(owner_id);

CREATE TABLE IF NOT EXISTS s01_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s01_audit_owner ON s01_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s01_audit_record ON s01_audit(record_id);