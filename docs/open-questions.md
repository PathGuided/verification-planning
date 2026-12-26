# Open Questions

Questions this repository is built to investigate. The format, diff scanner, telemetry tap, Casework bridge, and offline scoring harness (`verification-plan score`) now make these experiments runnable, but **no systematic benchmark study has been published here yet**—nothing below is a measured result.

## What should the planner read?

A plan can be written from the spec, from the diff, or from both. Each has a predictable weakness:

| Input | Likely to miss |
| --- | --- |
| Spec only | Risks the implementation introduced: a removed guard, an N+1 query, a swallowed error, a new dependency, a second caller. |
| Diff only | Requested behavior that was never built, plus oracle-mirroring assertions that match buggy code. |
| Spec and diff | Unknown. Costs more context, and the diff may anchor the planner to what was built. |

`verification-plan scan --spec <spec.md>` and `verification-plan score <scenario.json> <plan.json>...` now allow holding a change fixed, varying only the planner's inputs, and measuring defects caught vs. false alarms.

## How a plan is scored (`verification-plan score`)

- **Defects caught.** Given a change with known defects, would a planned required check expose each one?
- **False alarms & trap avoidance.** On clean control changes and known inapplicable traps (e.g., CSS presentation assertions on backend diffs, invented canary frameworks), did the planner avoid demanding wasteful checks and explicitly exclude them in `excludedChecks`?
- **Cost & discipline.** Required vs. optional counts, disposable catching probes vs. maintained hardening tests, priority tagging, receipt-type diversity, and honest `capabilityGaps` accounting.
- **Runnable & falsifiable.** Whether commands avoid footguns, run cleanly under `verification-plan run` / `tap`, and fail when the behavior is broken (`verification-plan falsify`).

The number of checks is not a score. Neither is resemblance to a reference plan, because a different plan can be as good.

## Smaller questions still open

- Does requiring a failure hypothesis change which checks get planned, or only how they are described?
- Does the order of the nine receipt types match how often each type catches a real defect?
- How much defect recall comes from deterministic telemetry anomalies (`tap` catching swallowed errors and N+1 loops) vs. behavioral assertions?
- How often does bootstrapping a minimal repo capability (`skills/bootstrap-verification`) pay off on the first PR vs. across subsequent PRs?
- Can someone who has not read the code accurately judge merge-ability and deployment safety from a filled plan + telemetry summary alone?

## Keeping a test set honest

- Keep real evaluation suites with known defects, reference patches, and graders out of this public repository (use synthetic examples like `examples/invoice-export-live/scenario.json` only to test the scoring harness itself).
- Include clean (non-buggy) control changes, and do not label them for the planner.
- Record the model, prompt, settings, and date for each run.
- Report every run, including runs that failed for environment or setup reasons.
- Do not tune the guidance or scanner heuristics on the changes used to score them.
