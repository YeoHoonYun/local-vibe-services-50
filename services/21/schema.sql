CREATE TABLE IF NOT EXISTS s21_records (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s21_records_owner ON s21_records(owner_id);

CREATE TABLE IF NOT EXISTS s21_audit (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_s21_audit_owner ON s21_audit(owner_id);
CREATE INDEX IF NOT EXISTS idx_s21_audit_record ON s21_audit(record_id);