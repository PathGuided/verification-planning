-- Additive migration for monthly invoice export jobs (rehearsed in deploy phase).
CREATE TABLE IF NOT EXISTS export_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  billing_month TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  row_count INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
