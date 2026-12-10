CREATE TABLE IF NOT EXISTS s05_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s05_records_owner ON s05_records(owner_id);

CREATE TABLE IF NOT EXISTS s05_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (record_id) REFERENCES s05_records(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_s05_audit_owner ON s05_audit(owner_id);