# Open Questions

Questions this repository is set up to help with. None is under study here yet. No experiment is scheduled, and nothing below is a result.

## What should the planner read?

A plan can be written from the spec, from the diff, or from both. Each has a predictable weakness:

| Input | Likely to miss |
| --- | --- |
| Spec only | Risks the implementation introduced: a removed guard, a new dependency, a second caller. |
| Diff only | Requested behavior that was never built. |
| Spec and diff | Unknown. It costs more to read, and the diff may anchor the planner to what was built. |

A comparison would hold the change fixed, vary only the input, and ask which plans name the check that catches a known defect.

## How would a plan be scored?

- **Defects caught.** Given a change with known defects, would a planned check have exposed each one? This is the outcome that matters. It needs changes whose defects are established.
- **False alarms.** A plan for a correct change should not demand work that finds nothing. Correct changes must be part of any test set.
- **Cost.** Time, setup and maintenance for the checks the plan asks for. A plan that asks for everything catches everything.
- **Runnable.** Whether each command runs as written.

The number of checks is not a score. Neither is resemblance to a reference plan, because a different plan can be as good.

## Smaller questions

- Does requiring a failure hypothesis change which checks get planned, or only how they are described?
- Does the order of the nine types match how often each type catches a real defect?
- Should a plan be revised once the diff exists, and how should a reader see what changed?
- Which parts can a program decide, and which need judgment?
- How should the format record [what the change did that nobody asked for](choosing-checks.md#cover-the-change-as-well-as-the-request)?
- Can someone who has not read the code judge a merge from the filled plan alone?

## Keeping a test set honest

- Keep changes with known defects, their answers and their graders out of this public repository.
- Include correct changes, and do not label them.
- Record the model, prompt, settings and date for each run.
- Report every run, including the ones that failed for reasons unrelated to planning.
- Do not tune the guidance here on the changes used to score it.
