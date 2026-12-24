# Choosing Checks

Notes on deciding what to verify and how. They come from running coding agents through a spec-driven workflow. They are working practice, not measured results, except where [field notes](field-notes.md) gives a number.

## Start from the failure

1. Name a credible failure and the observation that would reject it.
2. Look for an existing test, fixture or inspection that already makes that observation.
3. Let one check cover several claims when it really observes them all.
4. Add a new maintained test only when the failure could come back.
5. Stop when each claim that applies has support. Do not invent failures to make the plan look complete.

A failure is worth a check when it is `observed`: an incident, a bug report, a failing run, a reachable counterexample, or a written requirement supports it. If an existing mechanism already prevents it, name the mechanism. If nothing supports it, list it as an accepted risk in one line and build no guard.

## Match evidence to risk

| Risk | What to emphasize |
| --- | --- |
| Low | A focused assertion or inspection at the changed boundary. |
| Medium | Observable acceptance coverage, a real integration check where a boundary is crossed, and credible refusals. |
| High | An answer obtained independently, or an attempt to break the behavior. Recovery proof when stored data or availability is at stake. |
| Critical | All of the above, and a rehearsal of any step that cannot be undone. |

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

## Put the check where the failure lives

| Check | Use it for |
| --- | --- |
| Unit | Rules, calculations, parsing and combinations of inputs. |
| Focused integration | Wiring, stored data, transactions, authorization, serialization. |
| Browser journey | Navigation, submitted data, keyboard and focus behavior. |
| Inspected capture | What a screen looks like. |
| Broad regression | Interactions across the whole branch, usually in CI. |

- A mocked database cannot show that a query is right. Use a real, isolated one.
- Check the exact boundary as well as the values near it.
- If a test supplies something normal startup does not, add a case without that help.
- When a host connects several callbacks, exercise each one through the real host. Testing one and stubbing the rest misses a wiring mistake.

## Ask whether the check can fail

For a check that matters, break the behavior on purpose in a disposable copy, run the command, and record that it failed. That turns "would fail if" from a sentence into an observation. It costs one extra run, so keep it for must-ship claims.

## Cover the change as well as the request

Checks planned from requirements show that a change does what was asked. They cannot notice what it did that nobody asked for. A short standing list covers that:

- files changed outside the plan, with the reason;
- tests deleted, narrowed, skipped or edited after they were written;
- new dependencies, permissions, environment variables, network destinations and migrations;
- requested behavior that was not delivered;
- failures that existed before the change and were left alone.

The format in this repository does not have fields for these yet. See [open questions](open-questions.md).
