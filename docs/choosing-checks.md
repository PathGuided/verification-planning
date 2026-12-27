# Choosing Checks

Notes on deciding what to verify, what to skip, and what telemetry to glean. They come from running coding agents through a spec-driven workflow and from surveying empirical literature on catching vs. hardening tests. They are working practice, not measured universal laws, except where [field notes](field-notes.md) gives a number.

## Read both the spec and the diff

- **Spec only** misses risks the implementation introduced: a removed auth guard, an N+1 query loop, a swallowed error in a `catch` block, a modified shared helper, a new dependency, or a locking migration.
- **Diff only** misses requested behavior that was never built, and falls into *oracle-mirroring* (writing assertions that copy what the buggy code does).
- **Spec + diff** lets you start with `verification-plan scan --spec <spec.md>` to capture repo capabilities and diff-introduced hazards, then combine spec-derived claims (`origin: "spec"`) with diff-derived failure hypotheses (`origin: "diff"`).

## Start from the failure, then decide whether to keep the test

1. Name a credible failure and the observation that would reject it.
2. Look for an existing test, fixture, or inspection that already makes that observation.
3. Let one check cover several claims when it really observes them all.
4. Separate **catching checks** (`disposable: true` — run to falsify or verify this specific PR, then discard) from **hardening tests** (`disposable: false` — add a permanently maintained test only when the failure could plausibly recur).
5. Explicitly record low-value or inapplicable candidate checks in `excludedChecks` (`EX-*`), and record missing harnesses or observability in `capabilityGaps` (`CG-*`) rather than silently downgrading to a fake/mocked test.
6. Stop when each applicable claim has support. Do not invent failures to make the plan look complete.

A failure is worth a check when it is `observed`: an incident, a bug report, a failing run, a diff-introduced hazard, a reachable counterexample, or a written requirement supports it. If an existing mechanism already prevents it, record `design-enforced` or `already-covered`. If nothing supports it, record `hypothetical-risk` in `excludedChecks` and build no guard.

## Match evidence to risk

| Risk | What to emphasize |
| --- | --- |
| Low | A focused assertion or inspection at the changed boundary. |
| Medium | Observable acceptance coverage, a real integration check where a boundary is crossed, telemetry check for zero swallowed errors, and credible refusals. |
| High | An independent answer (`compared-it`) or an attempt to break the behavior (`tried-to-break-it` / Casework), plus falsification (`verification-plan falsify`). Recovery or migration rehearsal (`rehearsed-it`) when stored data or availability is at stake. |
| Critical | All of the above, expand/contract verification for destructive or locking DDL, and an isolated rehearsal of any step that cannot be undone. |

Size is a poor guide. A one-line permission change can be high risk. A schema change over throwaway fixtures may not be.

## Nine ways to know

The type says how a check establishes its result. Each has a limit that holds before anyone writes a specific one.

| Type | Shows | Does not show |
| --- | --- | --- |
| **Tried to break it** | The named abuse or failure is refused. | Abuses nobody named. |
| **Compared it** | Agreement with an independent answer. | Cases not compared, or cases where both are wrong. |
| **Rehearsed it** | The procedure works on a disposable copy. | That it was run for real. |
| **Used it** | The path works end to end in that environment. | Cases the path did not visit. |
| **Ran it** | The behavior for the cases in the check. | That the running application reaches that code. |
| **Measured it** | The measurement, on that machine and data. | Behavior under other load. |
| **Read it** | A named concern was looked for in named code. | Concerns not named. |
| **Looked at it** | What appeared, in the states captured. | That anything was saved, permitted or correct underneath. |
| **Watched it** | What happened after release. | Anything before release. |

The order is a judgment about how sharply each type separates a true claim from a false one. Two checks of different types usually say more about a must-ship behavior than three of the same type.

## Put the check where the failure lives—and glean its telemetry

| Check | Use it for | Avoid using it for |
| --- | --- | --- |
| Unit | Rules, calculations, parsing, and combinations of inputs. | SQL correctness over mocks, DOM/CSS copy assertions. |
| Focused integration | Wiring, stored data, transactions, authorization, serialization. | Duplicating every pure input permutation. |
| Telemetry tap (`verification-plan tap`) | Query counts (N+1), swallowed error logs behind HTTP 200, unexpected outbound hosts, required middleware spans. | Replacing behavioral assertions on return values. |
| Casework probe | Exact numeric boundaries, optional directories, interacting multi-rule combinations. | Trivial pass-through getters or layout checks. |
| Browser journey / inspected capture | Navigation, submitted data, keyboard/focus, and rendered appearance (`looked-at-it`). | Brittle unit/DOM assertions on CSS classes, labels, or snapshots. |
| Deploy rehearsal (`rehearsed-it`) | Migrations on populated copies (`rehearse` on built-in SQLite or optional `--engine postgres`), rolling-deploy compatibility, container/config boot. | Changes with no schema, persistent format, or deploy edits. |
| Post-deploy watch (`watched-it`) | Read-only live health, status, latency, and error-log checks after release (`verification-plan watch`). | Treating pre-release merge checks as proof of production permissions or config. |
| Local affected-scope & build checks | Exact `affectedTestFiles` referencing changed modules/exports plus local `typecheckCommand`/`buildCommand`, run in parallel isolated worktrees (`run --isolated --concurrency 4`). | Deferring regression to a centralized CI queue, or running unrelated full-repo suites on every edit. |

- **Agents do what CI would do—locally and in parallel.** Do not punt affected regression, typechecking, or deploy rehearsal to a centralized CI server. Use `contract`/`scan` to select the exact `affectedTestFiles` and build/typecheck checks, execute gates in clean detached Git worktrees (`verification-plan run --isolated --concurrency 4`), and let the local harness sign receipts and enforce `verdict --require-signature`.
- A mocked database cannot show that a query is right. Use a real, isolated one—or record an `isolated-database` capability gap.
- Check the exact boundary as well as the values near it.
- Wrap integration and scale checks with `verification-plan tap` (see [Telemetry and Logs Playbook](playbooks/telemetry-and-logs.md)) so swallowed errors and N+1 loops cannot hide behind exit code `0`.

## Ask whether the check can fail

For a check that matters, prove it fails when the behavior is broken using `verification-plan falsify` (against `--base` or a disposable `--fault-cmd`) and store the result in `gate.falsified`. That turns "would fail if" from a sentence into an observation.

## Cover the change as well as the request

Checks planned from requirements show that a change does what was asked. They cannot notice what it did that nobody asked for. Record these in `changeReceipts` (`CR-*`)—seeded automatically by `verification-plan scan`:

- files changed outside the spec/plan (`scope-drift`);
- tests deleted, narrowed, skipped, or weakened (`test-integrity`);
- new dependencies (`new-dependencies`), permissions/auth edits (`permissions-and-auth`), environment variables (`env-and-config`), outbound network destinations (`network-and-egress`), and schema/migrations (`schema-and-migrations`);
- requested behavior not delivered (`undelivered-scope`);
- failures that existed before the change and were left alone (`preexisting-failures`).
