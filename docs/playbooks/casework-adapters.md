# Playbook: Pairing Verification Planning with Casework

[`PathGuided/casework`](https://github.com/PathGuided/casework) is a zero-LLM command-line toolkit for discovering, minimizing, and replaying concrete counterexamples to a software contract. It is the natural execution engine for **`tried-to-break-it`** receipts.

## When to Reach for Casework

| Contract or diff risk | Casework check | What it establishes |
| --- | --- | --- |
| Inclusive/exclusive numeric limits (`1..50`, pagination, upload caps) | `casework check boundary` | Checks one below, the exact boundary, and one above. |
| Optional directory or attachment path | `casework check optional-dir` | Checks empty directory as control, then absent directory on isolated copies. |
| Property or invariant over an integer range | `casework check integers` | Samples seeded integers, bisects failures, confirms in two fresh adapters. |
| Rules that interact (role x state x refund x currency) | `casework check combinations` | Varies 1, 2, then more inputs; minimizes to `needed` inputs and `cause`. |

Do **not** write a Casework adapter for trivial CRUD pass-through or visual layout; reserve it for real boundary, authorization, parser, or multi-rule interaction failure hypotheses.

---

## Step 1: Generate a Telemetry-Aware Adapter

`verification-plan` generates minimal JSON Lines adapters for Node, Python, Go, Rust, and Elixir:

```sh
verification-plan casework adapter node > scripts/invoice-casework-adapter.mjs
# Supported languages: node, python, go, rust, elixir
```

Every adapter speaks Casework's exact protocol:
- Reads one JSON object per line on stdin: `{"id": 1, "input": ...}`
- Writes one JSON object per line on stdout: `{"id": 1, "ok": true}` or `{"id": 1, "ok": false, "reason": "..."}`
- Sends diagnostics to stderr, exits `0` on EOF.
- Emits structured telemetry lines (`db.query`, `span`, `log`) to `$VERIFICATION_TELEMETRY_FILE` when wrapped by `verification-plan tap`.

---

## Step 2: Run Casework and Capture Both Findings and Telemetry

Wrap Casework in `verification-plan tap` so you get both minimized counterexamples **and** query/error telemetry:

```sh
verification-plan tap --no-error-logs -- \
  casework --json check combinations \
    --vary role=owner,other_account \
    --vary refund=0,1 \
    -- node scripts/invoice-casework-adapter.mjs
```

Or save Casework's raw JSON output directly to import into your evidence plan:

```sh
casework --json check combinations \
  --vary role=owner,other_account \
  --vary refund=0,1 \
  -- node scripts/invoice-casework-adapter.mjs > evidence/cw-authz.json
```

---

## Step 3: Import the Casework Result as a `tried-to-break-it` Receipt

```sh
verification-plan casework import evidence-plan.json \
  --gate EV-1 \
  --from-json evidence/cw-authz.json \
  --commit "$(git rev-parse HEAD)" \
  --write
```

What `casework import` records automatically:
- Sets `type: "tried-to-break-it"` and maps `passed` / `failed` / `inconclusive` to `passed` / `failed` / `blocked`.
- Populates concrete `proof` with the exact case/combination count (on pass) or the minimized `input`, `needed` factors, `cause`, and replay `id` (on failure).
- Populates an honest scope-aware `boundary`:
  - `scope: "complete"` -> exhausted declared inputs only.
  - `scope: "sampled"` -> bounded sample; unsampled combinations not tested.
  - `scope: "replay"` -> replayed one counterexample + control only; reminds the reviewer to run `casework recheck <id>`.
