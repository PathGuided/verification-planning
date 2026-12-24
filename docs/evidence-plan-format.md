# Evidence Plan Format

An evidence plan is a JSON file written before the code. It says what must be true about a change, how each statement could be false, and which check would show it. The shape is in [`schema/evidence-plan.schema.json`](../schema/evidence-plan.schema.json). The validator in [`src/plan.mjs`](../src/plan.mjs) also checks the links between the parts.

```text
requirement -> claim -> failure hypothesis -> gate -> observed result
   AC-3        CL-3         FH-3              EV-3     proof, boundary, commit
```

## The parts

**Claim (`CL-n`).** A behavior that someone could show to be false. "A person from another account cannot download the file" is a claim. "Permissions are handled" is not.

- `phase`: when the claim is decided. `merge`, `deploy` or `post-deploy`.
- `requirements`: the acceptance criteria it serves.
- `priority`: `must-ship`, `important` or `nice-to-have`. An absent priority reads as `important`.
- `fallback`: simpler behavior that is acceptable if the full behavior proves expensive. Write it while the intent is clear. A `must-ship` claim cannot have one.

**Failure hypothesis (`FH-n`).** One specific way the claim could be false while simple checks still pass. Prefer a mistake this codebase makes likely. "The route checks that someone is signed in, but not which account they belong to" is useful. "The feature is broken" is not.

**Gate (`EV-n`).** A check that would reject the failure.

| Field | What it holds |
| --- | --- |
| `title` | The behavior in product words. Up to 160 characters, and not an id. |
| `type` | How the check establishes its result. One of nine [receipt types](choosing-checks.md#nine-ways-to-know). |
| `kind` | The layer of the test stack, in your own words. |
| `description`, `command`, `environment` | What is done, how to run it, and where. |
| `independence` | Where the expected result comes from, if not from the code being checked. |
| `effects`, `authorization` | What running the check changes, and what permits it. |
| `artifact` | Where the output goes. A relative path or a list of them. |
| `phase`, `required` | When it decides, and whether it must pass then. |
| `ownerStep`, `authorStep` | The step that must make it pass, and an earlier step that writes it, if different. |
| `claims`, `rejects` | The claims it supports and the failures it would catch. |

**Posture.** The risk of the change and why, what it touches, how hard it is to undo, and what remains uncertain. It explains why the plan is as large or small as it is.

## Filling in results

Results go on the same gate, so the list a reader sees at the end is the list that was planned.

| Field | What it holds |
| --- | --- |
| `status` | `planned`, `passed`, `failed`, `blocked`, `stale` or `pending`. |
| `proof` | What was seen, then the count. "Four rows, none from the month before", not "Passed". |
| `boundary` | The nearest thing a reader might assume that the check does not show. |
| `observedCommit` | The commit the check ran on. |
| `applicability` | Why a result from an earlier commit still applies. |

`verification-plan show` lists failed, missing and stale checks first, then passes that say nothing. Checks that wait for a release come last. If a pass has no real `proof` or `boundary`, the output says so.

## What the validator checks

- Every claim has a failure hypothesis, and a **required** gate that would reject it.
- Every link points both ways. A one-way link reads as coverage that nothing provides.
- A claim and its gates are decided in the same phase. A post-release observation cannot support a merge.
- Commands do not restore tracked files, which can hide what the check changed. They do not use `! grep` for absence, which also passes when the file is missing.
- Paths are relative.

The validator reads text. It never runs a command and does not check shell syntax, so a command with an unclosed quote passes. And **it cannot tell whether the plan is a good one**. A plan can be valid and still miss the failure that matters. Judging that is the [open question](open-questions.md) this repository exists for.
