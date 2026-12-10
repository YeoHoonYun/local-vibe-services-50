CREATE TABLE IF NOT EXISTS s40_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s40_records_owner ON s40_records(owner_id);

CREATE TABLE IF NOT EXISTS s40_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s40_audit_owner ON s40_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s40_audit_record ON s40_audit(record_id);