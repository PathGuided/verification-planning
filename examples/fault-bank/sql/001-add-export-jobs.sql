-- Safe additive migration: creates export_jobs table and index without altering existing columns.
CREATE TABLE IF NOT EXISTS export_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  billing_month TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  row_count INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_export_jobs_account_month
  ON export_jobs (account_id, billing_month);
