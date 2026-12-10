CREATE TABLE IF NOT EXISTS s43_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s43_records_owner ON s43_records(owner_id);

CREATE TABLE IF NOT EXISTS s43_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s43_audit_owner ON s43_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s43_audit_record ON s43_audit(record_id);