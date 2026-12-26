# Evidence Plan Format & Signed Execution Receipts

An evidence plan is a JSON file written before coding, against an unmerged diff, or from both a spec and an unmerged implementation. It declares what must be true about a change (Q1: *"What would tell us if this code were safe to deploy?"*), how each statement could be false, which check would show it, what the diff did that nobody asked for, which checks were ruled inapplicable, and which missing repository capabilities still block proof.

For zero-opinion deploy-safety gating (Q2: *"Based on that, is it safe to deploy now?"*), gate executions produce separate tamper-evident `verification-planning.receipt.v1` files—cryptographically bound to the plan contract, Git commit/tree SHAs, artifact SHA-256 digests, and runtime telemetry—so `verification-plan verdict` never trusts hand-edited status or prose.

The plan schema is in [`schema/evidence-plan.schema.json`](../schema/evidence-plan.schema.json). The validator in [`src/plan.mjs`](../src/plan.mjs) checks links and emits non-blocking quality advisories (or errors under `--strict`); [`src/attestation.mjs`](../src/attestation.mjs) and [`src/verdict.mjs`](../src/verdict.mjs) create and verify signed execution receipts.

```text
requirement / diff / impact -> claim -> failure hypothesis -> gate -> signed execution receipt -> verdict
     AC-3 / diff / caller       CL-3           FH-3            EV-3    digest + telemetry + sig    SAFE / UNSAFE
```

## Planning modes (`subject`)

Optional `subject` declares what the plan evaluates:

| `subject.mode` | When to use | Required fields |
| --- | --- | --- |
| `pre-code` (default when omitted) | Planning from a spec before implementation exists. | `spec`, `context.path`, `ownerStep` on every gate. |
| `spec-and-diff` | Revising or authoring a plan from both a spec and an unmerged implementation. | `spec`, `context.path` or `context.summary`; `ownerStep` optional. |
| `diff-review` | Evaluating an existing PR or local diff when no separate spec exists. | `context.path` or `context.summary`; `spec` and `ownerStep` optional. |

## Core parts

**Claim (`CL-n`).** A behavior that someone could show to be false. "A person from another account cannot download the file" is a claim. "Permissions are handled" is not.

- `phase`: when the claim is decided (`merge`, `deploy`, or `post-deploy`).
- `requirements`: the acceptance criteria or diff obligations it serves.
- `priority`: `must-ship`, `important` (default), or `nice-to-have`.
- `fallback`: simpler acceptable behavior if the full behavior proves expensive. Not allowed on `must-ship`.

**Failure hypothesis (`FH-n`).** One specific way the claim could be false while simple checks still pass. Optional `origin` (`spec`, `diff`, `context`, or `incident`) records whether the failure came from the spec or from inspecting the implementation diff.

**Gate (`EV-n`).** A check that would reject the failure.

| Field | What it holds |
| --- | --- |
| `title` | The behavior in product words. Up to 160 characters, and not an id. |
| `type` | How the check establishes its result. One of nine [receipt types](choosing-checks.md#nine-ways-to-know). |
| `kind` | The layer of the test stack, in your own words. |
| `description`, `command`, `environment` | What is done, how to run it, and where. |
| `independence` | Where the expected result comes from, if not from the code being checked. |
| `effects`, `authorization` | What running the check changes, and what permits it. |
| `artifact` | Relative output path or list of relative paths. |
| `phase`, `required` | When it decides, and whether it must pass then. |
| `disposable` | Optional boolean: `true` for a catching check run for this PR and discarded; `false` for a maintained hardening test. |
| `scopePaths` | Optional repository-relative paths exercised by the check, used for Git-verified scope staleness across commits. |
| `ownerStep`, `authorStep` | Implementation step ownership (required in `pre-code` mode; optional in diff-aware modes). |
| `claims`, `rejects` | The claims it supports and the failures it would catch. |

**Posture.** The risk of the change and why, what it touches, how hard it is to undo, and what remains uncertain.

## Diff-aware sections (optional)

**Change receipts (`CR-n` in `changeReceipts`).** Standing checks on what the implementation did that nobody asked for (seeded by `scan` and cross-file `impact`):
- `category`: `scope-drift`, `test-integrity`, `new-dependencies`, `permissions-and-auth`, `env-and-config`, `network-and-egress`, `schema-and-migrations`, `undelivered-scope`, or `preexisting-failures`.
- `status`: `clean`, `attention`, `blocked`, or `not-checked`.
- `summary`, optional `items`, `disposition`, and linked `gates` (`EV-*`).

**Excluded checks (`EX-n` in `excludedChecks`).** Candidate checks explicitly evaluated and declined so reviewers—and `verdict`—can verify intentional exclusions against the live diff:
- `category`, optional `target`, `explanation` (non-placeholder), optional `coveredBy` (required when `reason` is `already-covered`).
- `reason`: `inapplicable-boundary`, `low-value-presentation`, `already-covered`, `hypothetical-risk`, `design-enforced`, `ci-or-operator-owned`, `redundant-layer`, or `disposable-data`.
- Under `verification-plan verdict`, any `inapplicable-boundary` exclusion contradicted by the live Git diff (e.g., claiming no migrations or UI changed when `.sql` or UI files changed) fails closed as `UNSAFE`.

**Capability gaps (`CG-n` in `capabilityGaps`).** Missing repository verification or telemetry infrastructure that blocks high-signal receipts:
- `capability`: `isolated-database`, `http-boundary-harness`, `browser-harness`, `structured-logs`, `query-telemetry`, `trace-collector`, `egress-capture`, `fault-injection`, `migration-rehearsal`, `casework-adapter`, or `other`.
- `status`: `open`, `bootstrapped`, or `accepted-limit` (requires a non-placeholder `rationale`).
- `impact`, optional `blocksGates` (`EV-*`), and `bootstrap` hint.

## Filling in plan results, falsification, and telemetry

Summary results live on the gate for human review (`show`, `pr-sync`, `policy-gate`):

| Field | What it holds |
| --- | --- |
| `status` | `planned`, `passed`, `failed`, `blocked`, `stale`, or `pending`. |
| `proof` | Concrete observation, then counts. "Refused acct-b with 404; 4 rows totaled 31,000 cents", not "Passed". |
| `boundary` | The nearest thing a reader might assume that the check does not show. |
| `observedCommit` | The commit the check ran on. |
| `applicability` | Concrete (non-placeholder) reason an earlier commit's result still applies (informational only; `verdict` requires Git-verified `scopePaths` instead of prose). |
| `falsified` | Optional `{ observed, fault, result, command?, commit? }` proving the check fails when the behavior is broken. |
| `telemetry` | Optional `{ durationMs, exitCode, queryCount, errorLogs, warnLogs, spanCount, outboundHosts, metrics, summary, artifact }` gleaned during execution (populated automatically by `run`, `tap`, `probe`, and `rehearse`). |

## Tamper-evident execution receipts (`verification-planning.receipt.v1`)

Running `verification-plan run <plan.json> --receipts-dir <dir> [--base <ref>] [--falsify-base <ref>] [--sign-key <pem> | --hmac-env <ENV>]` writes one canonical, tamper-evident receipt file (`<gate.id>.receipt.json`) per executed gate (automatically binding must-ship falsification results into the signed receipt when `--falsify-base` is set):

| Field | Purpose |
| --- | --- |
| `schema` | `"verification-planning.receipt.v1"` |
| `receiptId`, `observedAt`, `gateId`, `phase`, `required` | Identity and execution phase of the check. |
| `gateDigest` | SHA-256 over the gate's immutable contract (`id`, `phase`, `required`, `type`, `command`, `claims`, `rejects`, `scopePaths`, and linked claim/failure statements). Weakening a command or claim after the run invalidates prior receipts. |
| `repo` | `{ baseSha, headSha, treeSha, dirtyBefore, dirtyAfter }`. Rejects runs that dirtied tracked files. |
| `execution` | `{ command, exitCode, timedOut, durationMs, ok }`. |
| `telemetry` | Normalized `{ queries, logs, spans, outboundHosts, anomalies, metrics }`. Any error log, error span, or anomaly (including `blocked-egress`) fails closed. |
| `artifact` | Optional `{ path, sha256, bytes }`. `verifyExecutionReceipt` confines `path` strictly within `artifactBaseDir` (blocking relative or absolute escapes) and recomputes SHA-256 on disk. |
| `falsification` | Optional verified `{ observed, fault, result, command, commit }` bound inside the signed payload. |
| `receiptDigest` | SHA-256 over canonical sorted-key JSON of the payload (excluding `signature`). |
| `signature` | Optional `{ algorithm: "ed25519" \| "hmac-sha256", keyId, value }` created by `keygen` private PEM or `--hmac-env`. |

### in-toto & SLSA VSA Export

- `exportInTotoTestResult(receipt, { subjectName })` emits an [in-toto v1 Statement](https://in-toto.io/Statement/v1) (`https://in-toto.io/attestation/test-result/v0.1`) for an individual verified execution receipt.
- `exportSlsaVsa(verdictReport, { subjectName, verifierId })` (and `verification-plan verdict ... --slsa-vsa <out.json>`) emits a [SLSA v1 Verification Summary Attestation](https://slsa.dev/verification_summary/v1) recording `PASSED`/`FAILED` and verified merge/deploy safety levels directly from the machine verdict.

## What the validator and verdict engine check

**`validate` (structure & advisories):**
- Every claim has a failure hypothesis and a **required** same-phase gate that rejects it; all links are reciprocal.
- `must-ship` claims cannot carry a `fallback`.
- Commands do not restore tracked files (`git checkout --`, `git restore`) or use `! grep` / `! rg` for absence.
- Paths are relative, and placeholder text is flagged in `proof`, `boundary`, `applicability`, `falsified`, and `excludedChecks.explanation`.
- Quality advisories (errors with `--strict`) warn on omitted `type`/`title`, unprioritized plans, high-risk plans lacking high-discrimination receipt types, passed gates emitting error logs, and schema/deploy postures with no `deploy`/`post-deploy` claims.

**`verdict` (zero-opinion fail-closed gate):**
- Never accepts hand-typed `gate.status: "passed"`, prose `proof`, or prose `applicability` without matching verified `verification-planning.receipt.v1` records.
- Verifies digests, Ed25519/HMAC signatures (`--require-signature`), gate contract digests, artifact SHA-256s, falsification on `must-ship` merge gates, real Git scope diffs for carry-forward, live diff hazards, exclusion honesty, and open merge/deploy capability gaps.

See [Automated Systems Integration Guide](automated-systems.md) for the complete automated pipeline and CLI exit codes.
