---
name: receipt-triage
description: Audit signed execution receipts, evidence plans, and unmerged diffs fail-closed to decide merge-ability and deploy safety without trusting prose claims, catching unattested passes, tampered receipts/artifacts, stale carry-forwards, swallowed errors, unfalsified must-ship checks, and contradicted exclusions.
license: Apache-2.0
---

# Receipt Triage (Fail-Closed Merge-Ability & Deploy Safety Audit)

Judge whether an unmerged change is **safe to merge** and **safe to deploy** from **verified machine evidence—never prose or self-certified JSON status**.

In the **decentralized agent-as-CI model**, the trust boundary is the **local harness / sandbox split** (the harness holds `private.pem` outside the coding agent's read access, runs gates in clean-slate isolated Git worktrees via `run --isolated --concurrency 4`, and enforces `verdict --public-key public.pem --require-signature`)—not a centralized CI server.

Remember: **a structurally valid plan with green prose can still be `UNSAFE`.**

## Step 1: Run Mechanical Zero-Opinion Checks First

```sh
# 1. Q1: Recompute live safety contract (diff hazards + cross-file unupdated callers / dangling DDL)
verification-plan contract <repo> --base <base-ref> --head HEAD --spec <spec.md> --json

# 2. Q2: Fail-closed verdict over signed execution receipts (never trusts hand-edited gate.status)
verification-plan verdict evidence-plan.json --receipts receipts \
  --repo <repo> --base <base-ref> --head HEAD \
  --public-key <public.pem> --require-signature --json

# 3. Plan-level policy gate & human-ordered view
verification-plan policy-gate evidence-plan.json --commit "$(git -C <repo> rev-parse HEAD)" --profile automated-merge --json
verification-plan show evidence-plan.json --commit "$(git -C <repo> rev-parse HEAD)"
```

(Over MCP via the 12-tool server `verification-plan mcp`, call `vp_safety_contract`, `vp_deploy_verdict`, `vp_policy_gate`, and `vp_assess`.)

## Step 2: Audit Six High-Signal Failure Modes

1. **Unattested or tampered evidence (`unattested-gate`, `tampered-receipt`, `gate-definition-changed`):**
   - Reject any required `merge` or `deploy` gate that merely claims `status: "passed"` in `evidence-plan.json` without a verified `verification-planning.receipt.v1` execution receipt signed across the local harness trust boundary.
   - Verify harness signature (`--require-signature`), `receiptDigest`, `gateDigest` (catches post-run command/claim weakening), and on-disk artifact SHA-256 containment.
2. **Diff-introduced hazards & cross-file impact absent from verified receipts (`uncovered-diff-hazard`):**
   - Did the diff delete/skip/weaken tests (`test-integrity`)?
   - Did it remove an auth/tenant guard, break untouched callers outside the diff (`unupdatedCallers`), leave changed production modules untested (`untestedModules`), skip exact `affectedTestFiles` or local `typecheckCommand`/`buildCommand`, or add destructive/locking DDL or dangling SQL references (`danglingSchemaRefs`) without a verified required receipt covering the hazard?
3. **Stale receipts, dirty checkouts & deceptive carry-forward (`stale-receipt`):**
   - A receipt from an earlier commit is valid ONLY when real `git diff --name-only` proves zero changed files (committed or uncommitted) overlap `gate.scopePaths`. Never accept prose `applicability` ("only comments changed") without Git proof.
   - Confirm every gate ran against clean state (`dirtyBefore: false`, `dirtyAfter: false`); prefer `run --isolated` so untracked local files cannot fake a pass.
4. **Telemetry anomalies hidden behind exit code 0:**
   - Reject any passing receipt with `telemetry.logs.errors > 0` (swallowed exceptions), `telemetry.spans.errorCount > 0`, `blocked-egress`, unexpected `outboundHosts`, or N+1 query bursts.
   - Reject placeholder `proof` (`"Passed."`, `"OK"`) or missing `boundary` limits.
5. **Unfalsified must-ship checks & weak plans:**
   - Every `must-ship` merge gate must carry verified `falsification.observed === true` inside its execution receipt (proving it actually fails on `--base` or under a deliberate fault).
   - When evaluating planner quality offline, run `verification-plan eval <manifest.json> <plan.json>` to verify empirical fault kill rate and zero false alarms.
6. **Contradicted or CI-deferral exclusions, phase conflation & open capability gaps:**
   - Reject any `EX-*` claiming `inapplicable-boundary` for UI, migrations/DDL, deploy configs, env vars, or external egress when live `git diff` touched those surfaces (`exclusion-contradicted-by-diff`), and reject `ci-or-operator-owned` exclusions used to punt locally runnable affected tests, typechecks, or builds to a centralized CI queue.
   - Keep **merge readiness**, **deployment safety** (`deploy` `rehearsed-it` via SQLite or optional Postgres `rehearse`), **post-deploy watch** (`post-deploy` `watched-it`, pending before release and closed via `verification-plan watch` after release), and **human release authorization** strictly separate: pending `post-deploy` watches do not block `SAFE` merge/deploy, while open merge/deploy `CG-*` capability gaps fail closed as `UNSAFE`.

## Step 3: Emit the Verdict & Optional PR Receipt Sync

Render the Markdown receipt summary (and optionally upsert it into a PR description if using GitHub PRs):

```sh
verification-plan show evidence-plan.json --commit "$(git -C <repo> rev-parse HEAD)" --format markdown
verification-plan pr-sync evidence-plan.json --body-file pr-body.md --commit "$(git -C <repo> rev-parse HEAD)" --in-place
```

Report four concise items to the operator:
1. **Zero-opinion verdict** (`SAFE`, `UNSAFE`, or `INCOMPLETE`), `safeToMerge`, `safeToDeploy`, and every blocker code/gate.
2. **Evidence integrity summary** (`verifiedReceipts`, `unattestedGates`, `tamperedReceipts`, `staleReceipts`, `unfalsifiedMustShip`).
3. **Live diff cross-checks** (`contradictedExclusions`, `uncoveredDiffHazards`, cross-file impact findings, and open `CG-*` capability gaps).
4. **Deployment & post-deploy state** (`deployPhase.status`, `postDeployWatch.status`, and any SLSA VSA artifact generated).
