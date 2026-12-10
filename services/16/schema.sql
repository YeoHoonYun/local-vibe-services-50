CREATE TABLE IF NOT EXISTS s16_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s16_records_owner ON s16_records(owner_id);
CREATE INDEX IF NOT EXISTS idx_s16_records_status ON s16_records(status);

CREATE TABLE IF NOT EXISTS s16_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s16_audit_record ON s16_audit(record_id);
CREATE INDEX IF NOT EXISTS idx_s16_audit_owner ON s16_audit(owner_id);