# Examples

All examples here describe an invented monthly invoice export feature. No product, customer, or result is real.

## Static format examples (`examples/invoice-export/`)

| File | What it shows |
| --- | --- |
| [`plan.json`](invoice-export/plan.json) | A pre-code v2 plan: five claims, failure hypotheses, and checks. |
| [`filled.json`](invoice-export/filled.json) | The same plan after a run, with one failure, one stale result, and one pass that says nothing. |
| [`broken.json`](invoice-export/broken.json) | The same plan with five deliberate mistakes for the validator to report. |

## Runnable spec + diff + telemetry example (`examples/invoice-export-live/`)

| File | What it shows |
| --- | --- |
| [`spec.md`](invoice-export-live/spec.md) | Five requirements (`AC-1`..`AC-5`) covering CSV export, refund math, account isolation, query budget, and an additive migration. |
| [`export-service.mjs`](invoice-export-live/export-service.mjs) | Runnable Node service with `buggy` mode (auth bypass, positive refunds, N+1 query loop, swallowed error log) and `fixed` mode. |
| [`verify.mjs`](invoice-export-live/verify.mjs) | Focused check script runnable under `verification-plan tap`. |
| [`migrations/001_export_jobs.sql`](invoice-export-live/migrations/001_export_jobs.sql) | Additive schema migration backing the `deploy` phase `rehearsed-it` gate. |
| [`diff-plan.json`](invoice-export-live/diff-plan.json) | Full `spec-and-diff` v2 plan with `merge`, `deploy`, and `post-deploy` phases, `changeReceipts`, `excludedChecks`, `capabilityGaps`, `falsified`, and `telemetry`. |
| [`scenario.json`](invoice-export-live/scenario.json) | Synthetic evaluation scenario (4 seeded defects + 2 inapplicable traps) for `verification-plan score`. |

```sh
# Validate static and diff-aware plans
node src/cli.mjs validate examples/invoice-export/plan.json examples/invoice-export-live/diff-plan.json
node src/cli.mjs validate examples/invoice-export/broken.json   # exits 1

# Run telemetry tap against buggy vs. fixed mode (catches 51-query N+1 + swallowed error log!)
node src/cli.mjs tap --max-queries 5 --no-error-logs -- node examples/invoice-export-live/verify.mjs --scale --buggy
node src/cli.mjs tap --max-queries 5 --no-error-logs -- node examples/invoice-export-live/verify.mjs --scale

# Render PR Markdown receipt block and score the plan
node src/cli.mjs show examples/invoice-export-live/diff-plan.json --commit 9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05 --format markdown
node src/cli.mjs score examples/invoice-export-live/scenario.json examples/invoice-export-live/diff-plan.json
```
