# Automated Systems Integration Guide

Wiring `@pathguided/verification-planning` into **decentralized agent-as-CI** loops—where coding agents and local harnesses execute clean-slate, parallel verification inside isolated Git worktrees without a centralized CI server—to answer two questions with **machine evidence—not prose or human opinion**:

1. **What would tell us if this code were safe to deploy?** (`contract`, `scan`, `eval`)
2. **Based on that, is it safe to deploy now?** (`keygen`, `run --isolated --concurrency 4 --receipts-dir --sign-key`, `tap --auto-probe --proxy --block-egress`, `rehearse`, `falsify`, `probe`, `watch`, `verdict --require-signature --slsa-vsa`, `policy-gate`)

Zero npm dependencies; Node `>= 22.19.0`; deterministic exit codes and JSON output across Linux, macOS, and Windows.

---

## 1. Decentralized Agent-as-CI Loop & Local Harness Trust Boundary

Agents do what centralized CI used to do—selecting exact affected tests (`impact.affectedTestFiles`), running local `typecheckCommand`/`buildCommand`, executing gates in clean-slate parallel Git worktrees, rehearsing migrations, falsifying must-ship checks, and observing post-deploy health—without waiting on a central CI queue.

### Trust Boundary: Local Harness / Sandbox Split

Cryptographic verification does not require a centralized CI server. Instead, the **local harness / sandbox split** establishes the trust boundary:

- The **local harness** (e.g., [Modulator](https://github.com/PathGuided/modulator), a sandboxed runner, or an operator-controlled wrapper) holds `private.pem` (or the `--hmac-env` secret) **outside the coding agent's read access**.
- The harness executes `verification-plan run --isolated --concurrency 4 ... --receipts-dir receipts --sign-key "$HARNESS_SIGN_KEY"` inside clean detached Git worktrees (so untracked files or dirty working-tree state in the agent's checkout can never spoof a pass, and concurrent gates never collide on disk).
- The harness gates task completion and merge on `verification-plan verdict --public-key public.pem --require-signature`. The coding agent can inspect `public.pem` and act on structured `blockers[]` and remediation commands, but cannot forge receipt signatures or self-certify passes.

```text
  Q1: contract / scan (--base, --spec, --scaffold) -> obligations, affectedTestFiles, typecheck/build
         |
         v
  plan + validate (--strict)
         |
         v
  bootstrap missing capabilities (CG-*)   <-- or zero-edit tap/run --auto-probe --proxy --block-egress
         |
         v
  execute locally in parallel:
    run --isolated --concurrency 4 --receipts-dir --sign-key (harness-held key)
    + rehearse (sqlite / optional postgres) + probe (Casework + telemetry)
         |
         v
  falsify must-ship gates (--base or --fault-cmd)
         |
         v
  Q2: verdict (--receipts, --public-key, --require-signature, --slsa-vsa)
      + policy-gate (--profile automated-merge)
         |
    exit 0 -> SAFE / merge-ready (-> optional pr-sync; after release -> watch)
    exit 1 -> read blockers[] (+ nextCommands[]), repair, re-run
    exit 2 -> fix invalid invocation, malformed JSON, or invalid plan
```

Typical machine-readable sequence:

```sh
# 0. Harness generates an Ed25519 signing keypair once (private.pem 0600 outside agent read access; public.pem readable)
verification-plan keygen --out-dir "$HARNESS_KEYS_DIR"

# 1. Q1: Derive safety contract (obligations, diff-verified exclusions, cross-file impact, affectedTestFiles, typecheck/build)
verification-plan contract . --base origin/main --spec spec.md --json
verification-plan scan . --base origin/main --spec spec.md --scaffold evidence-plan.json --json

# 2. Refine claims, failure hypotheses, gates, exclusions (EX-*), and gaps (CG-*), then validate
verification-plan validate evidence-plan.json --strict --json

# 3. Execute merge gates in clean-slate parallel worktrees with zero-edit probes, egress blocking, falsification, and harness-signed receipts
verification-plan run evidence-plan.json --repo . --phase merge \
  --isolated --concurrency 4 --base origin/main --falsify-base origin/main \
  --auto-probe auto --proxy --block-egress \
  --receipts-dir receipts --sign-key "$HARNESS_KEYS_DIR/private.pem" --key-id harness-ed25519 \
  --write --json

# 4. Run Casework boundary/combination falsification + telemetry when applicable
verification-plan probe boundary --plan evidence-plan.json --gate EV-2 --write --json -- node verify.mjs

# 5. Rehearse SQL migrations locally on populated SQLite (default) or optional Postgres via env var
verification-plan rehearse \
  --schema sql/schema.sql --seed sql/seed.sql \
  --migration sql/001-migration.sql --rollback sql/001-rollback.sql \
  --prior-query "SELECT id, currency FROM invoices LIMIT 5" \
  --post-query "SELECT COUNT(*) FROM export_jobs" \
  --plan evidence-plan.json --gate EV-3 --write --json

# 6. Prove must-ship checks actually fail when the bug is present
verification-plan falsify --repo . --base origin/main \
  --plan evidence-plan.json --gate EV-1 --write --json -- node --test test/auth.test.mjs

# 7. Q2: Fail-closed harness-verified verdict + SLSA VSA attestation (zero opinions)
verification-plan verdict evidence-plan.json \
  --receipts receipts --repo . --base origin/main \
  --public-key "$HARNESS_KEYS_DIR/public.pem" --require-signature \
  --slsa-vsa evidence/vsa.json --json

# 8. Optional plan-level policy gate (default | strict | automated-merge)
verification-plan policy-gate evidence-plan.json \
  --commit "$(git rev-parse HEAD)" --profile automated-merge --json

# 9. After release: close post-deploy watched-it gates with a strictly read-only GET + log check
verification-plan watch \
  --url https://service.example/healthz --expected-status 200 --body-includes ok --max-ms 2000 \
  --log-file logs/release.jsonl --max-errors 0 \
  --release-id rel-42 --commit "$(git rev-parse HEAD)" \
  --plan evidence-plan.json --gate EV-4 --receipt-out receipts/EV-4.receipt.json \
  --sign-key "$HARNESS_KEYS_DIR/private.pem" --write --json
```

### Signed Receipts (`verification-planning.receipt.v1`) & in-toto/SLSA Export

`run --receipts-dir <dir>` writes one `<gate.id>.receipt.json` per executed gate binding:
- `gateDigest`: SHA-256 over the gate's immutable contract (`id`, `phase`, `required`, `type`, `command`, `claims`, `rejects`, `scopePaths`, linked claim/failure statements). Weakening a command or claim after execution invalidates prior receipts.
- `repo`: `{ baseSha, headSha, treeSha, dirtyBefore, dirtyAfter }`.
- `execution` & `telemetry`: exit code, timeout, duration, query counts, error logs, error spans, outbound hosts, and anomalies (including `blocked-egress`).
- `artifact`: `{ path, sha256, bytes }`, verified strictly inside `--artifact-dir` (no relative or absolute path escapes).
- `falsification`: verified `{ observed, fault, result, command, commit }`.
- `signature`: Ed25519 (`--sign-key <pem>` / `--public-key <pem>`) or HMAC-SHA256 (`--hmac-env <ENV>`—never pass raw secrets on the CLI).

Passing `--slsa-vsa <out.json>` to `verdict` emits a standards-aligned [SLSA v1 Verification Summary Attestation](https://slsa.dev/verification_summary/v1); `exportInTotoTestResult` emits [in-toto v1 Test Result Statements](https://in-toto.io/Statement/v1) per receipt.

Policy profiles (`policy-gate --profile`):

| Profile | Enforces |
| --- | --- |
| `default` | Valid plan, required merge gates passed & fresh, non-placeholder `proof`/`boundary`, zero swallowed error logs, zero `blocked` change receipts, zero open merge-blocking `capabilityGaps`. |
| `strict` | Everything in `default`, plus fails on unaddressed `attention` change receipts. |
| `automated-merge` | Everything in `strict`, plus requires `falsified.observed === true` on every `must-ship` merge gate. |

---

## 2. MCP Server Integration (`verification-plan mcp`)

`verification-plan mcp` (or `npm run mcp`) runs a zero-dependency stdio JSON-RPC 2.0 server (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) with strict stdout hygiene (never emits non-JSON-RPC logs to stdout).

### Exposed Tools (12)

| Tool | Purpose |
| --- | --- |
| `vp_safety_contract` | **Q1:** Derive deterministic safety obligations, diff-verified exclusions, cross-file impact blockers, exact `affectedTestFiles`, and capability gaps (`buildSafetyContract` + `analyzeDiffImpact`). |
| `vp_deploy_verdict` | **Q2:** Fail-closed deploy-safety verdict (`SAFE` / `UNSAFE` / `INCOMPLETE`) from verified execution receipts, harness signatures, artifact SHA-256s, real Git scope diffs, and live diff cross-checks (`decideDeploySafety`). |
| `vp_scan` | Scan a Git diff, cross-file semantic impact (`affectedTestFiles`, unupdated callers, untested modules, dangling schema refs), optional spec, and repo capability inventory (`typecheckCommand`, `buildCommand`, runners); return risk posture, change receipts, exclusions, and capability gaps. |
| `vp_validate` | Validate an evidence plan structurally and emit quality advisories (`strict` optional). |
| `vp_assess` | Compute separate `merge`, `deploy`, and `postDeploy` readiness verdicts for a candidate commit. |
| `vp_policy_gate` | Evaluate `default`, `strict`, or `automated-merge` policy rules; returns `mergeAllowed`, `deployAllowed`, `exitCode`, `blockers`, and `nextCommands`. |
| `vp_tap` | Execute a command behind the loopback telemetry collector (with optional auto-probe and egress proxy) and assert query count, error log, latency, span, and outbound host budgets. |
| `vp_run` | Execute selected plan gates locally—optionally in clean-slate detached Git worktrees (`isolated: true`) and in parallel (`concurrency: N`)—with telemetry, auto-probes, egress blocking, and receipt emission (`runPlanGates`). |
| `vp_diff_check` | Run the same command in clean detached worktrees of `base` vs. `head` and compare outcomes and telemetry deltas. |
| `vp_rehearse` | Run a real disposable SQLite migration rehearsal (`node:sqlite`) verifying populated-table seeding, rolling prior-version compatibility, post-migration queries, and rollback (for Postgres dialect rehearsal, use `verification-plan rehearse --engine postgres --connection-url-env <VAR>` or `rehearseSqlMigration`). |
| `vp_eval` | Grade an evidence plan by executing its required gates against clean `head` and injected faults in detached Git worktrees. |
| `vp_probe` | Run [`PathGuided/casework`](https://github.com/PathGuided/casework) wrapped in the telemetry tap in one command to capture minimized counterexamples + runtime telemetry. |

### Client Configuration

Standard MCP stdio configuration (works with Claude Code, Codex, Pi, Antigravity, and custom JSON-RPC hosts):

```json
{
  "mcpServers": {
    "verification-planning": {
      "command": "npx",
      "args": ["--yes", "@pathguided/verification-planning", "mcp"]
    }
  }
}
```

From a local checkout (zero network fetches):

```json
{
  "mcpServers": {
    "verification-planning": {
      "command": "node",
      "args": ["path/to/verification-planning/src/cli.mjs", "mcp"]
    }
  }
}
```

---

## 3. Zero-Edit Telemetry & Egress Proxy

Unmodified repositories rarely ship OpenTelemetry or structured DB logging on day one. Combine `--auto-probe` with `--proxy` and `--block-egress` in `tap` or `run` to capture runtime evidence without editing target source code:

```sh
verification-plan tap \
  --auto-probe auto \
  --proxy \
  --block-egress \
  --max-queries 5 \
  --no-error-logs \
  --json \
  -- node test/export.test.mjs
```

- **`--auto-probe [auto|node|python]`**:
  - **Node.js**: writes a temporary ESM preload module and appends `--import <fileURL>` to `NODE_OPTIONS` (preserving existing flags). Hooks `diagnostics_channel` (`undici:request:create`, `http.client.request.start`), `console.error`, `uncaughtExceptionMonitor`, and `unhandledRejection` to stream JSONL events into `$VERIFICATION_TELEMETRY_FILE`.
  - **Python**: prepends a temporary `sitecustomize.py` directory to `PYTHONPATH` (preserving existing entries with the platform delimiter). Hooks `logging.Logger.error`/`critical`, `sqlite3.connect` (`db.query` events), and `urllib.request.urlopen` (`http.out` hosts).
  - Temporary preload directories are always cleaned up in `finally`.
- **`--proxy` / `--block-egress` / `--allow-host <host>`**:
  - Starts an ephemeral loopback proxy (`127.0.0.1:0`) supporting both HTTP requests and HTTPS `CONNECT` tunneling, exporting `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (upper and lower case) and `NO_PROXY=localhost,127.0.0.1,::1`.
  - Records every non-local outbound host (`http.out`).
  - Refuses disallowed outbound traffic with HTTP `403 Forbidden`, records a `blocked-egress` telemetry anomaly, and fails `ok` when `--block-egress` is enabled or a destination falls outside `--allow-host`.

---

## 4. Fault-Bank Evaluation, SQLite/Postgres Rehearsal & Post-Deploy Watch

### Fault-Bank Evaluation (`eval`)

Instead of grading a verification plan by prose keywords, `eval` runs the plan's required gates inside clean detached Git worktrees against both clean `head` and injected faults:

```sh
verification-plan eval examples/fault-bank/manifest.json examples/fault-bank/plan.json --repo . --json
```

- **Clean baseline**: proves all required merge gates pass cleanly (`baselinePassed: true`) with zero false alarms (`falseAlarm: false`) on clean controls.
- **Fault kill rate**: applies each fault patch or command in a fresh isolated worktree, runs required gates for that fault's phase, and computes real `killRate` (`killed / total`) alongside execution cost (`requiredGates`, `disposableGates`, `maintainedGates`, `baselineDurationMs`, `totalDurationMs`).
- Try the offline runnable fixture in [`examples/fault-bank/`](../examples/fault-bank/).

### Real SQLite & Optional Postgres Migration Rehearsal (`rehearse`)

By default (`--engine sqlite`), `rehearse` uses Node's built-in `node:sqlite` (`DatabaseSync`, zero external packages) to test schema migrations on a real populated disposable database:

```sh
verification-plan rehearse \
  --schema examples/fault-bank/sql/schema.sql \
  --seed examples/fault-bank/sql/seed.sql \
  --migration examples/fault-bank/sql/001-add-export-jobs.sql \
  --rollback examples/fault-bank/sql/001-rollback.sql \
  --prior-query "SELECT id, currency FROM invoices WHERE account_id = 'acct-a'" \
  --post-query "SELECT COUNT(*) FROM export_jobs" \
  --json
```

For Postgres-specific DDL, locking, or dialect checks, pass `--engine postgres --connection-url-env DATABASE_URL` (connection strings are read **strictly from environment variables**, never raw CLI flags):

```sh
verification-plan rehearse --engine postgres --connection-url-env DATABASE_URL \
  --schema sql/schema.sql --seed sql/seed.sql \
  --migration sql/001-migration.sql --rollback sql/001-rollback.sql \
  --prior-query "SELECT id, currency FROM invoices LIMIT 5" \
  --post-query "SELECT COUNT(*) FROM export_jobs" \
  --plan evidence-plan.json --gate EV-3 --write --json
```

When `--engine postgres` is selected, `rehearse` checks for `process.env[connectionUrlEnv]` and `psql` on `PATH`, returning a clean `postgres-unavailable` `blocked` receipt instead of crashing if either is absent. When both are present, it creates a unique disposable schema (`CREATE SCHEMA vp_rehearsal_<rand>`), sets `search_path`, runs all five stages below, and always executes `DROP SCHEMA ... CASCADE` in `finally`.

1. Applies `--schema` and `--seed` (checking populated rows).
2. Runs `--migration` inside a timed stage.
3. Executes `--prior-query` statements to verify rolling prior-version compatibility (catches breaking `DROP COLUMN` / `RENAME`).
4. Executes `--post-query` statements to verify new-version reads/writes on migrated rows.
5. Optionally runs `--rollback` and re-verifies `--prior-query`.

Classifies failures (`sqlite-unavailable`, `postgres-unavailable`, `seed-error`, `migration-error`, `prior-compat-broken`, `post-query-failed`, `rollback-failed`) and emits a ready-to-attach `deploy`-phase `rehearsed-it` gate receipt (`--plan <plan.json> --gate <EV-n> --write`) with concrete counts and honest engine/dialect `boundary` limits.

### Post-Deploy Read-Only Health & Log Verification (`watch`)

Close the `post-deploy` `watched-it` loop after release using `verification-plan watch` (`runPostDeployWatch`):

```sh
verification-plan watch \
  --url https://service.example/healthz \
  --expected-status 200 --body-includes ok --max-ms 2000 \
  --log-file logs/release.jsonl --max-errors 0 \
  --release-id rel-42 --commit "$(git rev-parse HEAD)" \
  --plan evidence-plan.json --gate EV-4 \
  --receipt-out receipts/EV-4.receipt.json \
  --sign-key "$HARNESS_KEYS_DIR/private.pem" --write --json
```

- Issues a strictly read-only HTTP `GET` probe with `AbortSignal.timeout`, checks HTTP status, optional body substring, and latency budget (`--max-ms`), and optionally scans `--log-file` with the structured log parser to count error logs and deduplicated error signatures.
- Redacts URL credentials and sensitive tokens before recording receipts, and emits both a `watched-it` gate update (`--write`) and a signed/digest-bound `verification-planning.receipt.v1` file (`--receipt-out`).

---

## 5. Local Harness Finish-Gate Hook & PR Receipt Sync

### Local Harness / Modulator Finish-Gate Hook (`integrations/modulator/verification-gate.mjs`)

Primary decentralized enforcement boundary for local agent harnesses (such as [Modulator](https://github.com/PathGuided/modulator), sandbox runners, or local `.git/hooks/pre-push` gates).

CLI invocation:

```sh
node integrations/modulator/verification-gate.mjs /path/to/repo \
  --base origin/main \
  --head HEAD \
  --spec spec.md \
  --plan evidence-plan.json
```

Programmatic ESM import:

```js
import { runVerificationGate } from './integrations/modulator/verification-gate.mjs';

const result = runVerificationGate({
  repoDir: '.',
  base: 'origin/main',
  head: 'HEAD',
  specPath: 'spec.md',
  planPath: 'evidence-plan.json',
});
```

Stdout emits a single JSON verdict (`0` on `allow`, `1` on `block`, `2` on invalid input):

```json
{
  "allow": false,
  "verdict": "block",
  "blockers": [
    {
      "code": "REMOVED_AUTH_GUARD",
      "message": "Authorization/guard condition removed in diff: src/routes/export.mjs: removed \"if (!req.user) return 403;\"",
      "remediation": "Restore the removed authorization guard, or prove refusal with a passing tried-to-break-it gate and pass --allow-removed-auth-guards if the removal is intentional."
    }
  ],
  "warnings": [],
  "scanSummary": { "mode": "spec-and-diff", "risk": "high", "changedFilesCount": 1 },
  "planVerdict": { "merge": { "status": "ready" } }
}
```

Default fail-closed guardrails (each individually overridable when intentionally authorized):

- Deleted test files (`--allow-deleted-tests` / `blockOnDeletedTests: false`)
- Removed authorization/ownership guards (`--allow-removed-auth-guards` / `blockOnRemovedAuthGuards: false`)
- Destructive or locking DDL lacking a required `deploy`-phase `rehearsed-it` gate (`--allow-destructive-ddl` / `blockOnDestructiveDdl: false`)
- When `--plan` is supplied: invalid plan structure, failed/stale/missing required merge gates (including uncommitted working-tree edits overlapping `scopePaths`), placeholder `proof`/`boundary`, swallowed error logs (`telemetry.errorLogs > 0` on passed gates), `blocked` change receipts, failed/stale deploy gates, and open merge-blocking `capabilityGaps`.

### Local PR Receipt Sync (`pr-sync`)

Verification runs entirely inside local agent loops and harnesses—no CI server or hosted workflow is needed. When publishing a pull request or local handoff summary, invoke `pr-sync` directly from the agent or harness to upsert the rendered Markdown receipt block:

```sh
verification-plan pr-sync evidence-plan.json \
  --body-file pr-body.md --commit "$(git rev-parse HEAD)" --in-place
```

`pr-sync` idempotently inserts or replaces only the marker-delimited block (`<!-- verification-planning:receipts -->` ... `<!-- /verification-planning:receipts -->`), preserving all surrounding human PR prose without disturbing formatting or exposing tokens.

---

## 6. Deterministic Exit Codes & Anti-Gaming Invariants

### Exit Code Contract

| Exit Code | Meaning | Automation Action |
| --- | --- | --- |
| `0` | `SAFE` / allow / valid / all required checks passed / falsification observed | Proceed to merge, deploy, PR update, or next pipeline stage. |
| `1` | `UNSAFE` / `INCOMPLETE` (in `verdict`) / block / failed check / policy violation / fault survived (plus structural plan errors in `validate` and `verification-gate.mjs`) | Parse stdout JSON (`blockers[]`, `nextCommands[]`), repair, and re-run. |
| `2` | Invalid input / bad CLI flags / missing file / non-Git directory / malformed JSON / runtime error (and invalid plans in `policy-gate`) | Surface configuration, schema, or harness error; do not treat as a code pass. |

> **Note on invalid plans:** `verification-plan policy-gate` exits `2` when an evidence plan fails structural validation (`validatePlan`), while `verification-plan validate`, `verification-plan verdict`, and `integrations/modulator/verification-gate.mjs` exit `1` on structural plan problems (and reserve exit `2` for bad CLI flags, missing paths, non-Git directories, or unreadable/malformed JSON).

### Anti-Gaming Invariants

Automated systems cannot rely on an agent's self-report. The toolkit enforces these invariants mechanically:

1. **Zero self-certified passes (`verdict`)**: Hand-edited `gate.status: "passed"` and prose `proof` without matching verified `verification-planning.receipt.v1` bundles fail closed (`UNSAFE`, `unattested-gate`).
2. **Local harness key separation & cryptographic integrity**: The local harness/sandbox holds `private.pem` (or the `--hmac-env` secret) outside the coding agent's read access. Any byte change to a receipt, modified/deleted artifact file (confined strictly inside `--artifact-dir`), invalid Ed25519/HMAC signature, or post-run weakening of a gate's `command`/claims (`gateDigest` mismatch) fails closed (`tampered-receipt` / `gate-definition-changed`).
3. **No placeholder passes**: `proof` or `boundary` values such as `"Passed."`, `"OK"`, `"LGTM"`, or `"see logs"` fail `observationGap` and are blocked by `policy-gate` and `verification-gate.mjs`.
4. **Git-verified freshness**: Passed receipts must match the candidate `headSha`. Carry-forward from an earlier commit is accepted ONLY when real `git diff --name-only` proves zero changed files (committed or uncommitted) overlap `gate.scopePaths`—prose `applicability` alone never proves carry-forward in `verdict`.
5. **Swallowed-error & blocked-egress rejection**: A check that exits `0` while emitting error logs (`telemetry.logs.errors > 0`), error spans (`telemetry.spans.errorCount > 0`), or blocked outbound egress (`blocked-egress`) fails closed.
6. **Clean-slate worktree isolation & command hygiene**: `run --isolated --concurrency N` runs each gate in its own clean detached Git worktree so untracked local files cannot fake a pass and parallel gates never collide on disk. `run` checks `git status --porcelain` before and after each gate and rejects passes that mutate tracked files (`dirtyAfter: true`). `validate` rejects commands that restore tracked files (`git checkout --`, `git restore`) or use `! grep` / `! rg` for absence checks.
7. **Mandatory falsification**: Under `verdict` (default) and `policy-gate --profile automated-merge`, every `must-ship` merge gate must carry verified `falsification.observed === true`, proving the check actually fails on `--base` or under a deliberate fault.
8. **Diff-grounded guardrails & exclusion honesty**: Live Git diffs (plus cross-file semantic impact for unupdated callers, untested modules, and dangling schema refs) catch deleted tests, removed auth guards, destructive DDL without rehearsal, and any `EX-*` `inapplicable-boundary` exclusion contradicted by what actually changed (`exclusion-contradicted-by-diff`).
9. **Secret hygiene**: Captured stdout/stderr, `watch` URLs/logs, and telemetry redact common credential/token patterns; `--hmac-env` and `rehearse --connection-url-env` read secrets and database URLs strictly from environment variables (never CLI flags).
