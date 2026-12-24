# Field Notes

Observations from PathGuided's own use of evidence plans. In November 2026 we read the plans and final reports from four private workspaces. The packages themselves stay private, so these numbers cannot be checked from this repository. They describe one team's workflow and are not estimates for anyone else's.

## The survey

457 version 2 plans held 6,486 checks. 335 finished packages had a version 2 final report.

| Observation | Number |
| --- | --- |
| Median plan | 9 claims, 10 failure hypotheses, 10 checks |
| Largest tenth of plans | 28 checks or more |
| Reports whose checks were exactly the planned ones | 321 of 330 packages with both files |
| Checks marked required | 6,483 of 6,486 |
| Claims with no priority | 4,244 of 4,627 (92%) |
| Different values in the free-text `kind` field | 541 |
| Checks whose description describes a refusal | 40% |
| Results observed on an earlier commit and carried forward | 1,088 of 2,532 that recorded a commit (43%) |
| Reports with a passed observation after release | 0 of 335 |

## What we changed because of it

- **A fixed `type`.** With 541 values, `kind` told a reader nothing. It names the test layer, not the kind of confidence.
- **A plain `title`.** The checks had ids and descriptions, but no name a person could disagree with.
- **Reports of empty passes.** In one month, 8.1% of passed checks carried a default sentence where the observation belonged, and 11.3% carried one where the limit belonged. A structural validator accepts those, because the field is not empty. `show` now flags the plainest forms.
- **`observedCommit` beside the result.** "Passed" otherwise reads as "passed on this commit".

## Failure patterns

Each of these appeared in at least one run review and led to a rule. We have no rate for any of them.

- **Prose in the command.** A command field held a shell command followed by an inspection note, so it could not run as written.
- **Absence checks that cannot fail.** `! grep` passes when the file is missing or the search itself errors.
- **Restoring generated files.** A check rebuilt a tracked file and then restored it, which hid the difference it had made.
- **An invariant checked once.** A rule was tested only in the step that introduced it. A later edit broke it, and an unrelated review found the break five steps later.
- **A neighbor's failure.** A required check included a test that already failed before the change.

## The gap this leaves

The plans were written from the spec, before a diff existed. In 321 of 330 packages the final list was the planned list. That is consistent with good planning. It is also consistent with risks found during the work never becoming checks. The survey cannot separate the two.
