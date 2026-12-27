---
name: bootstrap-verification
description: Close open verification capability gaps (CG-*) using zero-edit runtime auto-probes, loopback egress proxying, built-in SQLite migration rehearsal, one-command Casework probing, or minimal stack-idiomatic harnesses.
license: Apache-2.0
---

# Bootstrap Verification & Telemetry Capabilities

Many repositories lack the controllability (isolated databases, real HTTP/browser runners, fault seams) or observability (structured logs, SQL query counters, OpenTelemetry traces, outbound egress visibility) needed to produce tamper-evident execution receipts.

Use this skill when `verification-plan contract`, `scan`, or `verdict` surfaces an open `capabilityGaps` (`CG-*`) blocker. **Agents verify locally rather than waiting on centralized CI**, so **prefer zero-edit built-in instrumentation first** (`run --isolated --concurrency 4 --auto-probe auto --proxy --block-egress`, `rehearse`, `probe`, `watch`); only add repository helper code when a real isolation seam is still missing.

## Guiding Rules

1. **Zero-edit first, repo edits second.** Before modifying application code for observability or egress capture, use `tap`/`run --auto-probe auto --proxy --block-egress` and `rehearse`.
2. **Disposable first, maintained only when recurring.** If only this PR needs a probe (for example, reproducing an N+1 query or rehearsing one migration), keep it disposable (`disposable: true`). Commit permanent harness helpers only when future changes will reuse them.
3. **Real boundaries, narrow fakes.** Do not mock your own database queries, router, or auth middleware to avoid setup. Fake only the final external network boundary (payment gateway, third-party SaaS, SMTP).
4. **Leave tracked files clean.** `run` and `verdict` reject gates that mutate tracked files (`dirtyAfter: true`). Write scratch data to temp directories (`os.tmpdir()` / `$TMPDIR`) and clean up in `finally`.

## Capability Recipes

Consult [Telemetry and Logs Playbook](../../docs/playbooks/telemetry-and-logs.md) and [Casework Adapters Playbook](../../docs/playbooks/casework-adapters.md) for stack-specific snippets.

### 1. Zero-Edit Log, Query, Trace & Egress Telemetry (`structured-logs`, `query-telemetry`, `trace-collector`, `egress-capture`)
Capture runtime evidence on an **unmodified repository** with zero source edits:
```sh
verification-plan tap \
  --auto-probe auto \
  --proxy \
  --block-egress \
  --max-queries 10 \
  --no-error-logs \
  --json \
  -- <cmd...>
```
- **`--auto-probe [auto|node|python]`** injects ephemeral preload hooks (`NODE_OPTIONS=--import ...` for Node `diagnostics_channel`/`console.error`/uncaught rejections; `PYTHONPATH` `sitecustomize.py` for Python `logging`/error, `sqlite3.connect` `db.query`, `urllib` `http.out`) and cleans temp directories on exit.
- **`--proxy` + `--block-egress` (or `--allow-host <host>`)** runs an ephemeral loopback HTTP + HTTPS `CONNECT` proxy on `127.0.0.1:0`, records every outbound host, and blocks unauthorized egress with HTTP `403` (failing `ok` via a `blocked-egress` anomaly).
- **`OTEL_EXPORTER_OTLP_ENDPOINT`** and **`VERIFICATION_TELEMETRY_FILE`** are also always exported; if your stack needs deeper SQL query counts (e.g., Postgres driver in Node/Go/Rust/Elixir), add a 3–5 line test-only JSONL emitter to `$VERIFICATION_TELEMETRY_FILE` (see [Telemetry Playbook](../../docs/playbooks/telemetry-and-logs.md)).

### 2. Built-In SQLite & Optional Postgres Migration Rehearsal (`migration-rehearsal`, `isolated-database`)
- **Zero-dependency SQL migration rehearsal (`--engine sqlite`, default):** run `verification-plan rehearse` (backed by Node's built-in `node:sqlite` `DatabaseSync`, or MCP tool `vp_rehearse`) to seed populated tables, apply a migration, verify rolling prior-version queries (`--prior-query`), verify new queries (`--post-query`), and test rollback (`--rollback`):
  ```sh
  verification-plan rehearse \
    --schema sql/schema.sql --seed sql/seed.sql \
    --migration sql/001-migration.sql --rollback sql/001-rollback.sql \
    --prior-query "SELECT id, currency FROM invoices LIMIT 5" \
    --post-query "SELECT COUNT(*) FROM export_jobs" \
    --plan evidence-plan.json --gate EV-3 --write --json
  ```
- **Postgres dialect rehearsal (`--engine postgres`):** point `rehearse` at a local or disposable Postgres instance via an environment variable (`--connection-url-env DATABASE_URL`—never pass raw connection URLs on the CLI). `rehearse` creates a unique temporary schema (`vp_rehearsal_<rand>`), runs all stages via `psql`, and drops the schema in `finally`:
  ```sh
  verification-plan rehearse --engine postgres --connection-url-env DATABASE_URL \
    --schema sql/schema.sql --seed sql/seed.sql \
    --migration sql/001-migration.sql --rollback sql/001-rollback.sql \
    --prior-query "SELECT id, currency FROM invoices LIMIT 5" \
    --post-query "SELECT COUNT(*) FROM export_jobs" \
    --plan evidence-plan.json --gate EV-3 --write --json
  ```
- **MySQL / other databases:** prefer per-run temporary schema (`CREATE SCHEMA test_<rand>`) or ephemeral database against local Docker Compose / Testcontainers; seed realistic rows before applying the migration so `NOT NULL` and lock-risk bugs surface.

### 3. One-Command Casework + Telemetry Boundary Probing (`casework-adapter`, `fault-injection`)
When high-risk refusal, numeric boundaries, optional directories, or multi-rule combinations changed:
1. Generate a minimal JSON Lines adapter for the repo's stack:
   ```sh
   verification-plan casework adapter node > scripts/casework-adapter.mjs
   # Also supports: python, go, rust, elixir
   ```
2. Wire `evaluate(input)` directly to the real handler/boundary (never a re-implementation).
3. Run `verification-plan probe` (or MCP tool `vp_probe`) to execute [`casework`](https://github.com/PathGuided/casework) **inside** the telemetry tap in one command, capturing both minimized counterexamples and runtime telemetry:
   ```sh
   verification-plan probe combinations \
     --plan evidence-plan.json --gate EV-1 --write --json \
     -- node scripts/casework-adapter.mjs
   ```
   (You can also import standalone `casework --json` output with `verification-plan casework import`.)

### 4. Real HTTP / Router Boundary Harness (`http-boundary-harness`)
- Boot the real app/router bound to port `0` (`127.0.0.1:0`) or use the framework's in-process request dispatcher (`supertest`, FastAPI `TestClient`, Go `httptest.NewServer`, Phoenix `ConnCase`) so middleware, auth guards, request parsing, and serialization actually run.
- Always include at least one negative/refusal request (wrong tenant, unauthenticated, malformed input) alongside the happy path.

### 5. Lightweight Browser State Capture (`browser-harness`)
- Use Playwright against a local isolated server for navigation, submitted state, keyboard/focus, and zero-console-error checks.
- Capture changed screen states at representative viewports for visual inspection (`looked-at-it`), and **never** add unit/DOM assertions on CSS classes, copy text, or HTML snapshots.

### 6. Post-Deploy Read-Only Health & Log Watch (`watched-it`)
- Close `post-deploy` observation gates after release using `verification-plan watch` (strictly read-only HTTP `GET` probe + optional structured log-file error scan, emitting a harness-signed receipt):
  ```sh
  verification-plan watch --url https://service.example/healthz --expected-status 200 --max-ms 2000 \
    --log-file logs/release.jsonl --max-errors 0 --release-id rel-42 \
    --commit "$(git rev-parse HEAD)" \
    --plan evidence-plan.json --gate EV-4 --receipt-out receipts/EV-4.receipt.json \
    --sign-key "$HARNESS_SIGN_KEY" --write --json
  ```

## Finish

After closing a capability gap:
1. Execute the unblocked gate locally in clean-slate parallel isolation through `verification-plan run --isolated --concurrency 4 --receipts-dir receipts --sign-key "$HARNESS_SIGN_KEY" --falsify-base <base-ref> --write` (with `--auto-probe` / `--proxy` as needed) or MCP `vp_run` so a harness-signed receipt with falsification is produced.
2. Prove the check can fail (`verification-plan falsify`) on `--base` or a deliberate `--fault-cmd`.
3. Update the `capabilityGaps` entry in `evidence-plan.json` from `status: "open"` to `status: "bootstrapped"`, re-run `verification-plan validate --strict`, and confirm `verification-plan verdict --public-key <public.pem> --require-signature` passes.
