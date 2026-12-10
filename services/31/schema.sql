CREATE TABLE IF NOT EXISTS s31_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s31_records_owner ON s31_records(owner_id);

CREATE TABLE IF NOT EXISTS s31_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s31_audit_owner ON s31_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s31_audit_record ON s31_audit(record_id);