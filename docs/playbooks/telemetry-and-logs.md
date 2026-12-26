# Playbook: Gleaning Logs & Telemetry During Verification

Passing exit codes hide real defects: swallowed exceptions logged at error level, N+1 database queries inside loops, unexpected outbound network calls, and middleware that never executed.

`verification-plan tap` runs any command with a zero-dependency local collector on `127.0.0.1:<ephemeral-port>` and parses three channels simultaneously:

1. **stdout/stderr** — structured JSON logs (Pino, Winston, `slog`, `zap`, `structlog`, `tracing` JSON) and plain-text error/warn/SQL/URL lines.
2. **OpenTelemetry OTLP/HTTP JSON** — automatic via injected `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`.
3. **Lightweight JSONL file** — `$VERIFICATION_TELEMETRY_FILE` (for repositories without OpenTelemetry).

```sh
verification-plan tap \
  --max-queries 10 \
  --no-error-logs \
  --allow-host localhost \
  --require-span exportInvoices.authz \
  --out evidence/telemetry.json \
  -- <your check command>
```

---

## Minimal JSONL Telemetry Event Format

When a repository does not use OpenTelemetry, emit one JSON object per line to `process.env.VERIFICATION_TELEMETRY_FILE` (only when that variable is set, so production has zero overhead):

```json
{"kind":"db.query","sql":"SELECT id FROM invoices WHERE account_id = $1","duration_ms":1.4}
{"kind":"http.out","host":"api.stripe.com","status":200,"duration_ms":84}
{"kind":"span","name":"authz.check_account","duration_ms":0.3}
{"kind":"log","level":"error","msg":"refund sign fallback triggered"}
{"kind":"metric","name":"exported_rows","value":50}
```

---

## Stack Snippets

### Node.js / TypeScript

```js
import { appendFileSync } from 'node:fs';

export function emitTelemetry(event) {
  const file = process.env.VERIFICATION_TELEMETRY_FILE;
  if (file) appendFileSync(file, `${JSON.stringify(event)}\n`);
}
```

- **Prisma / pg / Drizzle / Knex:** attach `emitTelemetry({ kind: 'db.query', sql, duration_ms })` in the test client's query event hook (`prisma.$on('query', ...)` or pool `query` wrapper).
- **Existing OpenTelemetry SDK (`@opentelemetry/exporter-trace-otlp-http`):** no code change required; `tap` injects `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_BSP_SCHEDULE_DELAY=50`.
- **Pino / Winston JSON logs:** write JSON lines to stdout/stderr; `tap` parses `level`, `msg`, and `err` automatically.

### Python (`pytest`, SQLAlchemy, `structlog`)

```python
import json, os

def emit_telemetry(event: dict) -> None:
    path = os.environ.get("VERIFICATION_TELEMETRY_FILE")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(event) + "\n")
```

- **SQLAlchemy query counter in `conftest.py`:**
  ```python
  from sqlalchemy import event

  @event.listens_for(engine, "before_cursor_execute")
  def _record_sql(conn, cursor, statement, params, context, executemany):
      emit_telemetry({"kind": "db.query", "sql": statement})
  ```
- **`opentelemetry-exporter-otlp-proto-http`:** automatically exports spans to `tap`'s `/v1/traces` endpoint when JSON protocol is enabled.

### Go (`go test`, `database/sql`, `slog`)

```go
func emitTelemetry(event map[string]any) {
	path := os.Getenv("VERIFICATION_TELEMETRY_FILE")
	if path == "" {
		return
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_ = json.NewEncoder(f).Encode(event)
}
```

- **`log/slog`:** use `slog.NewJSONHandler(os.Stderr, nil)` in tests so `tap` automatically counts warnings, errors, and deduplicated error signatures.

### Rust (`cargo test`, `tracing`)

- Emit JSON logs with `tracing_subscriber::fmt().json().init()` during integration tests, or append JSONL lines to `std::env::var("VERIFICATION_TELEMETRY_FILE")` in test harnesses.

### Elixir / Phoenix (`mix test`, Ecto)

Attach a tiny `:telemetry` handler in `test/test_helper.exs` when `VERIFICATION_TELEMETRY_FILE` is set:

```elixir
if path = System.get_env("VERIFICATION_TELEMETRY_FILE") do
  :telemetry.attach("vp-ecto", [:my_app, :repo, :query], fn _ev, meas, meta, _ ->
    ms = System.convert_time_unit(meas[:total_time] || 0, :native, :millisecond)
    line = Jason.encode!(%{kind: "db.query", sql: meta.query, duration_ms: ms})
    File.write!(path, line <> "\n", [:append])
  end, nil)
end
```

### Playwright / Browser Checks

Capture console errors, uncaught page errors, and outbound network requests directly into `VERIFICATION_TELEMETRY_FILE`:

```js
page.on('console', msg => {
  if (msg.type() === 'error') emitTelemetry({ kind: 'log', level: 'error', msg: msg.text() });
});
page.on('pageerror', err => emitTelemetry({ kind: 'log', level: 'error', msg: err.message }));
page.on('request', req => emitTelemetry({ kind: 'http.out', url: req.url() }));
```

Running Playwright under `verification-plan tap --no-error-logs --allow-host localhost` turns silent browser console errors and stray third-party requests into immediate, structured receipt failures.
