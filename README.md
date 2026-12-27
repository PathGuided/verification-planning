# Verification Planning (`@pathguided/verification-planning`)

A zero-dependency toolkit, evidence-plan format, signed execution-receipt engine, local telemetry tap, and agent skills for answering two questions with **hard machine evidence—not human judgement, opinions, or self-certified JSON prose**:

1. **What would tell us if this code were safe to deploy?**
   `contract` and `scan` inspect the Git diff, cross-file semantic impact (removed/changed exports with untouched callers, untested modules, dangling schema references, and exact `affectedTestFiles`), spec, and repo capability inventory (including local `typecheckCommand` and `buildCommand`) to derive machine-checkable safety obligations, diff-backed exclusions, and capability gaps; `eval` grades plans by injecting real faults in isolated worktrees.
2. **Based on that, is it safe to deploy now?**
   Agents do what CI would do—locally, isolated, and in parallel (`run --isolated --concurrency 4 --auto-probe auto --proxy --block-egress --receipts-dir receipts`), alongside `rehearse` (`sqlite` or optional `postgres`), `falsify`, `probe`, and post-deploy `watch`. A local harness/sandbox boundary holds the signing key (`private.pem`) outside the coding agent's read access and emits tamper-evident, Ed25519/HMAC-signed `verification-planning.receipt.v1` bundles; `verdict --require-signature` and `policy-gate` fail closed on hand-typed passes, unverified `applicability` prose, tampered artifacts, swallowed error logs, unfalsified must-ship checks, and exclusions contradicted by the live Git diff—and export in-toto/SLSA VSA attestations.

Built by [PathGuided](https://pathguided.com).

A coding agent can write a change, write its tests, and report that everything passed. Passing tests do not prove they were the right checks, or that the diff did not silently delete assertions, break an untouched caller, introduce an N+1 query loop, swallow an error behind HTTP 200, leak traffic to an unexpected host, or ship a locking `DROP COLUMN` migration. Instead of punting verification to a centralized CI queue, **agents run clean-slate, parallel verification locally inside isolated Git worktrees, and nothing passes on say-so**: every required gate is backed by a harness-signed execution receipt bound to the commit SHA, gate contract digest, artifact SHA-256, and runtime telemetry.

| Question / Job | Tooling |
| --- | --- |
| **Q1:** What proves this diff is safe to deploy? | `contract` (`buildSafetyContract`) and `scan` (`scanChange` + cross-file `analyzeDiffImpact`) turn live Git diffs, specs, and repo capabilities into concrete merge/deploy obligations, exact local `affectedTestFiles` + `typecheckCommand`/`buildCommand`, diff-verified exclusions, and capability gaps—and scaffold a valid v2 plan. |
| **Q1:** Does this plan actually catch real faults? | `eval` runs the plan's required gates in clean detached Git worktrees against clean `head` (measuring false alarms) and real injected fault patches (measuring empirical kill rate and runtime cost); `score` grades static scenarios offline. |
| **Q2:** Capture runtime evidence without editing repo code | `tap --auto-probe --proxy --block-egress` wraps any command behind a loopback OTLP/JSONL/log collector, zero-edit Node/Python instrumentation, and an HTTP/HTTPS `CONNECT` egress proxy catching N+1 loops, swallowed error logs, and stray outbound hosts. |
| **Q2:** Rehearse SQL migrations on real populated data | `rehearse` uses Node's built-in `node:sqlite` (`DatabaseSync`) by default—or optional `--engine postgres --connection-url-env DATABASE_URL` inside a disposable schema—to seed populated tables, apply a migration, verify rolling prior-version compatibility (`priorQueries`), post-migration queries, and rollback, emitting a `deploy`-phase `rehearsed-it` receipt. |
| **Q2:** Prove checks can fail & probe boundaries | `falsify` and `diff-check` execute checks on `--base` vs. `--head` (or `--fault-cmd`) in clean detached worktrees; `probe` runs [`PathGuided/casework`](https://github.com/PathGuided/casework) inside the telemetry tap in one command. |
| **Q2:** Verify post-deploy health & logs read-only | `watch` performs a strictly read-only HTTP `GET` health/status/body/latency check plus optional structured log-file error scan, emitting a digest-bound/signed `post-deploy` `watched-it` receipt. |
| **Q2:** Execute locally in parallel & decide `SAFE` vs. `UNSAFE` | `keygen` + `run --isolated --concurrency 4 --receipts-dir --sign-key` run each gate in its own clean detached Git worktree in parallel and emit tamper-evident `verification-planning.receipt.v1` bundles; `verdict --require-signature --slsa-vsa` verifies harness signatures, gate contract digests, artifact SHA-256s, real Git scope diffs, live diff hazards, and exclusion honesty. |
| **Automation:** Agent Loops, MCP & Local Harnesses | `mcp` exposes a 12-tool stdio JSON-RPC 2.0 server (including `vp_run`); drop-in local harness finish-gate lives in [`integrations/modulator/verification-gate.mjs`](integrations/modulator/verification-gate.mjs), plus idempotent Markdown PR receipt sync via `pr-sync`. |

> **Status: active practical toolkit, research ongoing.** The format, CLI, isolated parallel runner, signed receipt engine, fail-closed verdict engine, telemetry tap, egress proxy, zero-edit probes, SQLite/Postgres migration rehearsal, post-deploy watch, fault-bank evaluator, 12-tool MCP server, and skills are tested and usable today with zero dependencies. Measuring how much structured verification planning improves real-world defect recall across repositories remains an open empirical question ([open questions](docs/open-questions.md)).

**Contents**
- [Try It](#try-it)
- [Core Workflow (Q1 Contract -> Q2 Signed Verdict)](#core-workflow-q1-contract---q2-signed-verdict)
- [CLI Commands](#cli-commands)
- [Automated Systems, MCP & Integrations](#automated-systems-mcp--integrations)
- [Agent Skills & Stack Playbooks](#agent-skills--stack-playbooks)
- [What We Know and What We Don't](#what-we-know-and-what-we-dont)
- [How It Fits With Other Work](#how-it-fits-with-other-work)
- [Documentation Map](#documentation-map)

---

## Try It

Requires Node.js `>= 22.19.0` (includes built-in `node:sqlite`) and `git`. Zero npm dependencies and no API key required.

### 1. Run the `$0` offline demo

Validates static examples, runs the live telemetry tap against a buggy vs. fixed invoice export (catching a 51-query N+1 loop and swallowed error behind exit `0`), rehearses an additive vs. breaking `DROP COLUMN` SQLite migration, and demonstrates a signed Ed25519 deploy-safety verdict rejecting hand-edited and tampered claims:

```sh
git clone https://github.com/PathGuided/verification-planning.git
cd verification-planning
npm run demo
```

### 2. Answer Q1: Derive the safety contract for an unmerged branch

```sh
# Deterministic safety contract (obligations, diff-verified exclusions, blockers, cross-file impact)
node src/cli.mjs contract /path/to/repo --base main --spec path/to/spec.md --json

# Or inspect diff hazards + capability inventory and scaffold a starter plan
node src/cli.mjs scan /path/to/repo --base main --spec path/to/spec.md --scaffold evidence-plan.json
```

### 3. Answer Q2: Collect harness-signed execution receipts locally in parallel and decide deploy safety

In the decentralized agent-as-CI model, the **local harness or sandbox** holds `private.pem` outside the coding agent's read access, runs gates inside clean detached Git worktrees in parallel, and enforces `verdict --require-signature`:

```sh
# Generate an Ed25519 signing keypair once (keep private.pem outside the coding agent's sandbox)
node src/cli.mjs keygen --out-dir .verification-keys

# Run merge gates locally in isolated parallel worktrees with telemetry, zero-edit probes, egress blocking, and signed receipts
node src/cli.mjs run evidence-plan.json --repo /path/to/repo --phase merge \
  --isolated --concurrency 4 --base main --falsify-base main \
  --auto-probe auto --proxy --block-egress \
  --receipts-dir receipts --sign-key .verification-keys/private.pem --write

# Fail-closed verdict (exit 0 SAFE, 1 UNSAFE/INCOMPLETE, 2 error) + SLSA VSA attestation
node src/cli.mjs verdict evidence-plan.json --receipts receipts \
  --repo /path/to/repo --base main \
  --public-key .verification-keys/public.pem --require-signature \
  --slsa-vsa evidence/vsa.json --json

# After release: close post-deploy watched-it gates with a strictly read-only health/log check
node src/cli.mjs watch --url https://service.example/healthz --expected-status 200 --max-ms 2000 \
  --commit "$(git -C /path/to/repo rev-parse HEAD)" \
  --plan evidence-plan.json --gate EV-4 --receipt-out receipts/EV-4.receipt.json \
  --sign-key .verification-keys/private.pem --write --json
```

---

## Core Workflow (Q1 Contract -> Q2 Signed Verdict)

Every material requirement or diff-introduced risk follows one tamper-evident path:

```text
requirement / diff / impact -> claim -> failure hypothesis -> gate -> signed execution receipt -> verdict
     AC-3 / diff / caller       CL-3           FH-3            EV-3    digest + telemetry + sig    SAFE / UNSAFE
```

Plans support three modes via `subject.mode`:
- **`pre-code`** (default): written from a spec before implementation (`ownerStep` required).
- **`spec-and-diff`**: written or revised from both a spec and an unmerged implementation (`changeReceipts`, `excludedChecks`, `capabilityGaps`, `falsified`, and `telemetry` supported; `ownerStep` optional).
- **`diff-review`**: evaluating an existing PR/branch with inline context and no separate spec file.

A single plan keeps **merge readiness**, **deployment safety** (`deploy` phase `rehearsed-it`), and **post-deploy observation** (`post-deploy` phase `watched-it`) strictly separate, distinguishes **disposable catching checks** (`disposable: true`) from **maintained hardening tests**, and records both **diff-verifiable exclusions** (`EX-*`) and **missing repo infrastructure** (`CG-*`).

---

## CLI Commands

```sh
# Q1: What would tell us if this code were safe to deploy?
verification-plan contract [repo] [--base <ref>] [--head <ref>] [--working-tree] [--spec <file>] [--json]
verification-plan scan [repo] [--base <ref>] [--head <ref>] [--working-tree] [--spec <file>] [--scaffold <out.json>] [--json]
verification-plan validate <plan.json>... [--strict] [--json]
verification-plan eval <manifest.json> <plan.json> [--repo <dir>] [--head <ref>] [--json]
verification-plan score <scenario.json> <plan.json>... [--json]

# Q2: Collect verifiable execution evidence (isolated parallel runs, zero-edit telemetry, egress proxy, SQLite/Postgres rehearsal, falsification, post-deploy watch)
verification-plan keygen --out-dir <dir> [--json]
verification-plan tap [--cwd <dir>] [--auto-probe [auto|node|python]] [--proxy] [--block-egress] [--max-queries <n>] [--no-error-logs] [--allow-host <host>] [--require-span <name>] [--out <file>] [--json] -- <cmd...>
verification-plan run <plan.json> [--repo <dir>] [--gate <EV-n>] [--phase merge|deploy] [--isolated] [--concurrency <n>] [--ref <git-ref>] [--receipts-dir <dir>] [--sign-key <pem>] [--hmac-env <ENV>] [--key-id <id>] [--base <ref>] [--falsify-base <ref>] [--auto-probe [auto|node|python]] [--proxy] [--block-egress] [--allow-host <host>] [--write] [--no-artifacts] [--json]
verification-plan rehearse --migration <sql> [--engine sqlite|postgres] [--connection-url-env <VAR>] [--schema <sql>] [--seed <sql>] [--prior-query <sql>...] [--post-query <sql>...] [--rollback <sql>] [--target-engine <name>] [--temp-file] [--plan <plan.json> --gate <EV-n> --commit <sha> --write] [--json]
verification-plan watch --url <http(s)://...> [--expected-status 200] [--body-includes <text>] [--max-ms 5000] [--timeout <sec>] [--log-file <path>] [--max-errors 0] [--release-id <id>] [--commit <sha>] [--plan <plan.json> --gate <EV-n> --write] [--receipt-out <file>] [--sign-key <pem>] [--hmac-env <ENV>] [--key-id <id>] [--json]
verification-plan diff-check [--repo <dir>] --base <ref> [--head <ref>] [--max-queries <n>] [--no-error-logs] [--json] -- <cmd...>
verification-plan falsify [--repo <dir>] (--base <ref> | --fault-cmd <cmd>) [--head <ref>] [--plan <plan.json> --gate <EV-n> --write] [--json] -- <cmd...>
verification-plan probe <kind> [--plan <plan.json> --gate <EV-n> --write] [--commit <sha>] [--cwd <dir>] [--json] -- <target-cmd...>
verification-plan casework adapter <node|python|go|rust|elixir>
verification-plan casework import <plan.json> --gate <EV-n> --from-json <file> [--commit <sha>] [--write]

# Q2: Decide SAFE / UNSAFE and publish machine/PR outputs
verification-plan verdict <plan.json> --receipts <dir|file>... [--repo <dir>] [--base <ref>] [--head <ref>] [--working-tree] [--spec <file>] [--artifact-dir <dir>] [--public-key <pem>] [--hmac-env <ENV>] [--require-signature] [--no-falsify-required] [--no-deploy-required] [--slsa-vsa <out.json>] [--json]
verification-plan policy-gate <plan.json> [--profile default|strict|automated-merge] [--phase merge|deploy|all] [--commit <sha>] [--json]
verification-plan pr-sync <plan.json> --body-file <file> [--commit <sha>] [--title <text>] [--in-place] [--json]
verification-plan show <plan.json> [--commit <sha>] [--format text|markdown|json]
verification-plan mcp
verification-plan types
```

---

## Automated Systems, MCP & Integrations

Designed for **decentralized agent-as-CI**—unattended coding-agent loops, MCP hosts, and isolated local harnesses where the local harness/sandbox holds `private.pem` outside the coding agent's read access and gates completion or merge on `verdict --require-signature` (see [Automated Systems Integration Guide](docs/automated-systems.md)):

- **MCP Server (`verification-plan mcp` / `npm run mcp`)**: stdio JSON-RPC 2.0 server exposing 12 tools (`vp_safety_contract`, `vp_deploy_verdict`, `vp_scan`, `vp_validate`, `vp_assess`, `vp_policy_gate`, `vp_tap`, `vp_run`, `vp_diff_check`, `vp_rehearse`, `vp_eval`, `vp_probe`) for Claude Code, Codex, Pi, Antigravity, and custom agent harnesses.
- **Modulator / Local Harness Finish-Gate**: drop-in zero-dependency hook at [`integrations/modulator/verification-gate.mjs`](integrations/modulator/verification-gate.mjs) returning one JSON verdict on stdout (`0` allow, `1` block, `2` invalid input) across the local harness/sandbox trust boundary.
- **PR Receipt Sync (`pr-sync`)**: call `verification-plan pr-sync` locally from an agent or harness to upsert idempotent Markdown receipt blocks into PR descriptions or handoff summaries—no CI server required.

---

## Agent Skills & Stack Playbooks

Portable, Apache-2.0 skills ready for coding agents (no private paths or external services):

| Skill / Playbook | Purpose |
| --- | --- |
| [`skills/verification-plan`](skills/verification-plan/SKILL.md) | Derive a safety contract (Q1), plan merge & deploy receipts, run checks with signed telemetry receipts + falsification, and decide `SAFE` vs. `UNSAFE` (Q2). |
| [`skills/bootstrap-verification`](skills/bootstrap-verification/SKILL.md) | Close `CG-*` capability gaps using zero-edit `--auto-probe` / `--proxy` / `rehearse` first, or minimal stack-idiomatic DB/HTTP/browser/Casework harnesses. |
| [`skills/receipt-triage`](skills/receipt-triage/SKILL.md) | Audit signed execution receipts and unmerged diffs fail-closed—catching spoofed passes, tampered artifacts, stale carry-forwards, swallowed errors, and contradicted exclusions. |
| [`docs/playbooks/telemetry-and-logs.md`](docs/playbooks/telemetry-and-logs.md) | Minimal zero-SaaS telemetry hooks for Node/TS, Python, Go, Rust, Elixir/Phoenix, and Playwright. |
| [`docs/playbooks/casework-adapters.md`](docs/playbooks/casework-adapters.md) | Pairing `verification-plan` with [`PathGuided/casework`](https://github.com/PathGuided/casework) for boundary and combination falsification. |
| [`docs/playbooks/deployment-safety.md`](docs/playbooks/deployment-safety.md) | Diff-signal decision table for migrations, expand/contract splits, deploy rehearsals, and post-deploy watches. |

---

## What We Know and What We Don't

**Observed.** In November 2026 we surveyed 457 of our own plans, holding 6,486 checks ([field notes](docs/field-notes.md)):
- Free-text `kind` had 541 distinct values -> replaced by nine fixed receipt `type`s.
- 43% of commit-bearing results came from an earlier commit -> `observedCommit`, `scopePaths`, and Git-verified carry-forward (`verdict`) replace unverified prose `applicability`.
- 8.1% of passed checks carried a placeholder sentence -> flagged in `show` and rejected by `policy-gate` and `verdict`.
- 321 of 330 final plans matched the pre-code plan -> motivated `contract`, `scan`, cross-file `impact`, `changeReceipts`, and `spec-and-diff` planning.
- 0 of 335 finished packages had a passed post-deploy observation -> motivated explicit merge vs. deploy vs. post-deploy separation.

**Still unmeasured.**
- Whether a model plans higher-kill-rate checks from the spec, the diff, or both across a blinded defect + clean-control fault bank (`verification-plan eval`).
- Whether naming a failure first changes which checks get planned, or only how they are described.
- Whether our order of the nine receipt types matches empirical defect-catching rates.

---

## How It Fits With Other Work

- **Local test runners, isolated Git worktrees, and agent harnesses** execute checks in parallel without a centralized CI queue. `verification-planning` selects which checks earn their keep (`contract`/`scan` + exact `affectedTestFiles`, `typecheckCommand`, `buildCommand`), runs them in clean-slate parallel worktrees (`run --isolated --concurrency N`), collects harness-signed runtime receipts, and decides `SAFE` vs. `UNSAFE` without relying on prose claims (Q2).
- **[Casework](https://github.com/PathGuided/casework)** runs systematic boundary, optional-directory, integer, and combination falsification checks (`tried-to-break-it`); `verification-plan probe` wraps Casework inside the telemetry tap in one command.
- **[Modulator](https://github.com/PathGuided/modulator)** holds a coding agent's work open until checks pass (see [`integrations/modulator/verification-gate.mjs`](integrations/modulator/verification-gate.mjs)).
- **[in-toto test results](https://github.com/in-toto/attestation/blob/v1.0.2/spec/predicates/test-result.md) and [SLSA verification summaries](https://slsa.dev/spec/v1.1/verification_summary)** are emitted directly by `src/attestation.mjs` and `verdict --slsa-vsa` from verified receipt bundles.
- **[Spec Writing](https://github.com/PathGuided/spec-writing)** and **[Decision Requests](https://github.com/PathGuided/decision-requests)** cover the adjacent stages: specifying what to build, and escalating only decisions that need a person.

---

## Documentation Map

| Guide | What it covers |
| --- | --- |
| **[Automated Systems](docs/automated-systems.md)** | Decentralized agent-as-CI loops, local harness/sandbox trust boundary, 12-tool MCP server (`vp_run`), isolated parallel `run`, `rehearse` (SQLite/Postgres), post-deploy `watch`, `eval`, Modulator finish-gate hook, `pr-sync`, and anti-gaming invariants. |
| **[Evidence Plan Format](docs/evidence-plan-format.md)** | Version 2 schema, diff-aware sections, signed `verification-planning.receipt.v1` bundles, in-toto/SLSA VSA export, and validator rules. |
| **[Choosing Checks](docs/choosing-checks.md)** | Spec + diff planning, catching vs. hardening checks, risk matching, the nine receipt types, telemetry, and when to stop. |
| **[Playbooks](docs/playbooks/telemetry-and-logs.md)** | Concrete recipes for [telemetry & logs](docs/playbooks/telemetry-and-logs.md), [Casework adapters](docs/playbooks/casework-adapters.md), and [deployment safety](docs/playbooks/deployment-safety.md). |
| **[Field Notes](docs/field-notes.md)** | Survey totals from 457 plans / 6,486 checks and observed failure patterns. |
| **[Open Questions](docs/open-questions.md)** | Experimental design and fair scoring criteria (`verification-plan eval` and `score`). |
| **[Prior Art](docs/prior-art.md)** | Attestations, assurance cases, catching JiTTests, ACH, DiffTestGen, oracles, Voas PIE, trace-based testing, and deployment safety. |
| **[Examples](examples/README.md)** | Static plans (`invoice-export/`), runnable live telemetry example (`invoice-export-live/`), and offline execution-graded fault bank (`fault-bank/`). |
| **[Provenance](PROVENANCE.md)** | Origin of the initial format and differences from the private workflow. |

## Development

```sh
npm test      # Full zero-dependency test suite across all modules and CLI integration
npm run demo  # Zero-dependency offline walkthrough (telemetry, SQLite rehearsal, signed verdict)
npm run mcp   # Start the stdio JSON-RPC 2.0 MCP server
```

## License

[Apache-2.0](LICENSE).
