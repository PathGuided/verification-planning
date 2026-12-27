# Monthly Invoice Export (Runnable Example Spec)

## Requirements

- **AC-1**: An account owner can export last month's invoices for their account as CSV (`examples/invoice-export-live/export-service.mjs`).
- **AC-2**: Exported totals equal the invoice ledger totals, with refunds recorded as negative amounts.
- **AC-3**: A caller from another account is refused with status `404` and no exported rows.
- **AC-4**: Exporting 250 invoices completes in a single batched query (no N+1 per-invoice query loop) and emits zero error logs.
- **AC-5**: Adding the `export_jobs` table migration (`examples/invoice-export-live/migrations/001_export_jobs.sql`) applies cleanly on an existing database copy without breaking prior reads.
