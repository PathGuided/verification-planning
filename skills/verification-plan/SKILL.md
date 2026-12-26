---
name: verification-plan
description: Derive a deterministic safety contract (Q1) from a spec and unmerged diff, collect tamper-evident signed execution receipts with zero-edit telemetry and falsification, and decide SAFE vs. UNSAFE deploy safety (Q2) with zero opinions.
license: Apache-2.0
---

# Verification Planning (Q1 Safety Contract -> Q2 Signed Deploy Verdict)

Answer two questions with **hard machine evidence—never human judgement, opinions, or self-certified JSON prose**:

1. **What would tell us if this code were safe to deploy?**
2. **Based on that, is it safe to deploy now?**

**Decentralized agent-as-CI:** do not defer verification, affected regression tests, typechecking, or deploy rehearsals to a centralized CI queue. Agents run clean-slate, parallel verification locally inside isolated Git worktrees (`run --isolated --concurrency 4`), and the local harness/sandbox holds the signing key (`private.pem`) outside the coding agent's read access to gate completion and merge on `verdict --require-signature`.

Never plan from the spec alone when code exists (you will miss diff-introduced hazards and untouched callers), and never plan from the diff alone when a spec exists (you will miss requested behavior that was never built).

## Step 1: Derive the Safety Contract & Scan the Change (Q1)

Run the deterministic contract builder and scanner first to capture changed surfaces, cross-file semantic impact (removed/changed exports with untouched callers, untested changed modules, dangling DDL references, and exact `affectedTestFiles`), diff-introduced hazards, and repo capabilities (including local `typecheckCommand` and `buildCommand`):

```sh
# Deterministic Q1 safety contract (obligations, diff-verified exclusions, blockers, cross-file impact)
verification-plan contract <repo> --base <base-ref> --head <head-ref> --spec <spec.md> --json

# Or scaffold a structurally valid starting plan from scan + impact
verification-plan scan <repo> --base <base-ref> --spec <spec.md> --scaffold evidence-plan.json
# For uncommitted local work:
verification-plan scan <repo> --working-tree --spec <spec.md> --scaffold evidence-plan.json
```

(If connected over MCP via `verification-plan mcp`, call `vp_safety_contract` and `vp_scan`.)

Read both:
1. The spec (`<spec.md>`) in full.
2. Every changed non-generated file in full, plus every unupdated caller or dangling schema reference surfaced by `contract` / `scan`.

## Step 2: Author & Validate the Evidence Plan

Work strictly from credible failures, separating three phases:

### A. Merge-ability receipts (`phase: "merge"`)
Ask: *"How could this change break a requirement, an existing caller, or a runtime boundary while simple happy-path tests still pass?"*
- **Start from both origins:** tag each failure hypothesis with `origin: "spec"` (missing/wrong requested behavior) or `origin: "diff"` (risk introduced by the code: removed guard, unupdated caller, N+1 loop, swallowed error, dangling schema ref, new dependency/env var).
- **Prefer sharper receipt types for high-consequence claims:**
  - Security / tenant / permission / error-refusal -> `tried-to-break-it` (or `verification-plan probe` with Casework).
  - Calculations / queries / formatting -> `compared-it` against an independent oracle or hand-worked fixture (never copy implementation logic into expectations).
  - Wiring / routes / jobs / CLI / impacted callers -> `used-it` through real application composition (real isolated DB, only faking the final external network boundary).
  - Performance / query-count / scale -> `measured-it` wrapped in `verification-plan tap --auto-probe auto --proxy --block-egress --max-queries <N> --no-error-logs`.
  - Visual layout / copy / styling -> `looked-at-it` inspected capture of rendered states, paired with pure logic tests for state derivation.
- **Cover local affected scope & build checks:** include the exact `affectedTestFiles` surfaced by `contract`/`scan` plus the repo's `typecheckCommand` / `buildCommand` when production code changed—never punt affected regression to a centralized CI server.
- **Set `scopePaths` accurately:** list the exact repository-relative files exercised by each gate so `verdict` can verify carry-forward against real Git diffs across commits.
- **Separate catching checks from hardening tests:** set `disposable: true` for one-off probes written to verify or falsify this specific PR and `disposable: false` only when recurrence warrants long-term maintenance.
- **Tag claim `priority` honestly:** reserve `must-ship` for the core user outcome plus every security, auth, tenant-isolation, and data-integrity claim.

### B. Deployment-safety receipts (`phase: "deploy"` and `phase: "post-deploy"`)
Consult [Deployment Safety Playbook](../../docs/playbooks/deployment-safety.md). Add deployment-phase receipts **only** when the diff or release model actually triggers them:
- Schema/DDL migration or persistent state format change -> `deploy` gate of type `rehearsed-it` (run `verification-plan rehearse` locally on populated `node:sqlite`, or `--engine postgres --connection-url-env DATABASE_URL` against a disposable Postgres schema; flag destructive/locking DDL for expand/contract rollout).
- Container, startup, healthcheck, or IaC/deploy config change -> `deploy` gate of type `rehearsed-it` (isolated boot + healthcheck).
- New production env vars, secrets, IAM/bucket permissions, or external hosts -> `post-deploy` gate of type `watched-it` (stays `pending` before release; never blocks `SAFE` merge/deploy verdict; closed after release with `verification-plan watch`).

### C. Diff-verifiable exclusions (`excludedChecks`) & Capability gaps (`capabilityGaps`)
- Record candidate checks ruled out in `excludedChecks` (`EX-*`: `inapplicable-boundary`, `low-value-presentation`, `already-covered`, `redundant-layer`, `hypothetical-risk`, `design-enforced`, `disposable-data`). **Do not punt locally runnable affected tests, typechecks, or builds to centralized CI.** **Never claim `inapplicable-boundary` for a surface the diff actually touched**—`verdict` cross-checks exclusions against live `git diff` and fails closed (`exclusion-contradicted-by-diff`).
- Never silently downgrade a needed integration, telemetry, or browser check into a mocked unit test because the repo lacks infrastructure. Record a `capabilityGaps` entry (`CG-*`), close it via [Bootstrap Verification](../bootstrap-verification/SKILL.md) (or zero-edit `--auto-probe` / `--proxy` / `rehearse`), and mark it `bootstrapped`. Open merge/deploy gaps fail `verdict` closed as `UNSAFE`.

Validate before running:
```sh
verification-plan validate evidence-plan.json --strict --json
```

## Step 3: Collect Harness-Signed Execution Receipts Locally in Parallel

1. Provision an Ed25519 signing keypair once (in a harness/sandbox setup, the harness holds `private.pem` outside the coding agent's read access and exposes `public.pem` for verification; or configure `--hmac-env`):
   ```sh
   verification-plan keygen --out-dir "$HARNESS_KEYS_DIR"
   ```
2. Run merge gates locally inside clean detached Git worktrees in parallel (`--isolated --concurrency 4`) with zero-edit probes, egress blocking, automatic `must-ship` falsification (`--falsify-base`), and tamper-evident signed execution receipts:
   ```sh
   verification-plan run evidence-plan.json --repo <repo> --phase merge \
     --isolated --concurrency 4 --base <base-ref> --falsify-base <base-ref> \
     --auto-probe auto --proxy --block-egress \
     --receipts-dir receipts --sign-key "$HARNESS_KEYS_DIR/private.pem" --write --json
   ```
3. Run Casework boundary/combination probes wrapped in telemetry when high-risk refusal/boundary logic changed:
   ```sh
   verification-plan probe boundary --plan evidence-plan.json --gate EV-2 --write --json -- <target-cmd...>
   ```
4. Rehearse SQL migrations locally on real populated data via built-in `node:sqlite` (or optional `--engine postgres --connection-url-env DATABASE_URL`) when schema files changed:
   ```sh
   verification-plan rehearse \
     --schema <schema.sql> --seed <seed.sql> --migration <mig.sql> [--rollback <down.sql>] \
     --prior-query "<prior SQL>" --post-query "<post SQL>" \
     --plan evidence-plan.json --gate EV-3 --write --json
   ```
5. Prove every `must-ship` check actually rejects its failure hypothesis (`falsified.observed: true`):
   ```sh
   verification-plan falsify --repo <repo> --base <base-ref> --head <head-ref> \
     --plan evidence-plan.json --gate EV-1 --write --json -- <command...>
   ```
6. Compare base vs. head telemetry deltas when investigating regressions:
   ```sh
   verification-plan diff-check --repo <repo> --base <base-ref> --head <head-ref> --max-queries 10 --no-error-logs -- <command...>
   ```
7. After release, close any `post-deploy` `watched-it` gates with a strictly read-only health/log check:
   ```sh
   verification-plan watch --url <health-url> --expected-status 200 --max-ms 2000 \
     [--body-includes <text>] [--log-file <path> --max-errors 0] \
     --release-id <id> --commit "$(git -C <repo> rev-parse HEAD)" \
     --plan evidence-plan.json --gate EV-4 --receipt-out receipts/EV-4.receipt.json \
     --sign-key "$HARNESS_KEYS_DIR/private.pem" --write --json
   ```

## Step 4: Decide Deploy Safety (Q2) & Optional PR Receipt Sync

Run the fail-closed verdict engine across the local harness trust boundary (and optionally emit a SLSA VSA attestation or sync a PR receipt block):

```sh
# Fail-closed zero-opinion verdict (exit 0 SAFE, 1 UNSAFE/INCOMPLETE, 2 error)
verification-plan verdict evidence-plan.json --receipts receipts \
  --repo <repo> --base <base-ref> --head HEAD \
  --public-key "$HARNESS_KEYS_DIR/public.pem" --require-signature \
  --slsa-vsa evidence/vsa.json --json

# Optional plan-level policy gate & idempotent PR receipt block sync
verification-plan policy-gate evidence-plan.json --commit "$(git -C <repo> rev-parse HEAD)" --profile automated-merge --json
verification-plan pr-sync evidence-plan.json --body-file pr-body.md --commit "$(git -C <repo> rev-parse HEAD)" --in-place
```

(Over MCP via the 12-tool server, call `vp_run`, `vp_tap`, `vp_probe`, `vp_rehearse`, `vp_diff_check`, `vp_deploy_verdict`, and `vp_policy_gate`.)

If `verdict` or `policy-gate` exits non-zero, read every item in `blockers[]`, repair the underlying code, test, or missing receipt, and re-run until `verdict === "SAFE"` (`exit 0`).
