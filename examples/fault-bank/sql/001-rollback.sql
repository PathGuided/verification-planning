-- Clean rollback for 001-add-export-jobs.sql.
DROP INDEX IF EXISTS idx_export_jobs_account_month;
DROP TABLE IF EXISTS export_jobs;
