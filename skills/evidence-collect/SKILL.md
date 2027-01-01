---
name: evidence-collect
description: Collect standardized, reviewable multi-modal verification evidence (visual app screenshots, diff test coverage, InfoSec/Casework audits, performance latency/SQL reports, and migration rehearsals) conforming to verification-planning.evidence.v1 and attach it to signed gate receipts.
license: Apache-2.0
---

# Collecting Multi-Modal Reviewable Evidence (`verification-planning.evidence.v1`)

Raw exit codes tell you a command returned `0`, not **what a human reviewer can inspect** or **what that check cannot prove**. Use `verification-plan evidence collect` and deterministic `casework` checks to turn verification outputs into standardized, Ed25519-signable evidence artifacts.

## Evidence Kinds & Epistemic Pairing

| Evidence Kind | Receipt Type | Recommended Producer | What it proves / Honest limit |
| --- | --- | --- | --- |
| `visual` | `looked-at-it` | `uishot` captures (Desktop/Mobile/Before-After) + DOM UX audit | Shows rendered states captured; does **not** prove backend persistence or authz |
| `coverage` | `ran-it` | LCOV output (`mix test --cover`, `vitest --coverage`, `pytest --cov-report=lcov`) + `git diff` | Shows changed lines executed by tests; does **not** prove production reaches that code |
| `security` | `tried-to-break-it` / `read-it` | `casework --json security` + `casework --json check combinations` + `--block-egress` | Refuses named abuse/secret/egress hazards; does **not** catch unnamed abuse classes |
| `performance` | `measured-it` | `casework --json latency --p95-ms <budget> --baseline <file>` + `verification-plan tap` | Measures latency & SQL counts on this machine/data; does **not** prove prod peak load |
| `migration` | `rehearsed-it` | `verification-plan rehearse` + queued `post-deploy` `watched-it` | Proves up/prior-compat/rollback on a disposable copy; does **not** guarantee unseen prod data |

## Commands

```sh
# 1. Visual screenshots from uishot output
uishot http://127.0.0.1:4107/billing/webhooks --viewport 1440x900 > uishot.txt
verification-plan evidence collect --kind visual --input uishot.txt \
  --plan evidence-plan.json --gate EV-1 --write --json

# 2. Diff test coverage from LCOV against base branch
verification-plan evidence collect --kind coverage --input coverage/lcov.info \
  --repo . --base origin/main --plan evidence-plan.json --gate EV-2 --write --json

# 3. Deterministic InfoSec & secret scan via Casework
casework --json security --root . --fail-on high > security.json
verification-plan evidence collect --kind security --input security.json \
  --plan evidence-plan.json --gate EV-3 --write --json

# 4. Deterministic latency percentiles & regression budget via Casework
casework --json latency --samples 20 --warmup 2 --p95-ms 150 --baseline main-lat.json \
  -- node bench.mjs > latency.json
verification-plan evidence collect --kind performance --input latency.json \
  --plan evidence-plan.json --gate EV-4 --write --json

# 5. Validate any evidence artifact
verification-plan evidence validate evidence.json --json
```

Apply `--block-egress` during `verification-plan run` or `tap`. Collecting saved scan output cannot enforce network policy retroactively.

Gate reports are read separately from the 16 KiB log preview. Keep JSON reports within 8,388,608 characters. Larger recognized reports fail the gate.

When a gate in `evidence-plan.json` invokes `casework --json latency ...`, `casework --json security ...`, or outputs a `verification-planning.evidence.v1` JSON object directly, `verification-plan run --receipts-dir receipts --sign-key private.pem` automatically detects, embeds, and Ed25519-signs the structured evidence payload inside the gate receipt.
