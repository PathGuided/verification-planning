# Verification Planning (`@pathguided/verification-planning`)

A format, a validator and working notes for deciding **how a code change should be verified**, before anyone runs a check. Built by [PathGuided](https://pathguided.com).

A coding agent can write a change, write its tests, and report that everything passed. The passing tests do not say whether they were the right tests. An export feature can pass every test while its button still calls the old endpoint, or while one customer can download another's invoices. This repository is about the step before the checks run: naming what must be true, how each statement could be false, and what would show it.

| When a plan... | The tools here... |
| --- | --- |
| Makes a claim that no required check would disprove | Name the claim and the failure left uncovered. |
| Links a check to a claim, but not the claim to the check | Report the one-way link, because it reads as coverage that nothing provides. |
| Uses an after-release observation to support a merge | Ask you to split the claim. |
| Has a result that says only "Passed" | Show the check near the top, with "does not say what was seen". |
| Has a result from an earlier commit and no reason it still applies | Show it as stale. |

> **Status: research in progress.** The format will change. PathGuided uses a version of it in its own workflow, but we have not shown that it leads to better verification. Use anything here that helps you. We make no promise of support or stability.

**Contents**
- [Try It](#try-it)
- [What a Plan Looks Like](#what-a-plan-looks-like)
- [What We Know and What We Don't](#what-we-know-and-what-we-dont)
- [How It Fits With Other Work](#how-it-fits-with-other-work)
- [Documentation Map](#documentation-map)

---

## Try It

Requires Node.js `>= 22.19.0`. There is nothing to install and no API key to set.

### 1. Run the `$0` offline demo

It reads three versions of one invented plan: as planned, with five mistakes, and after a run. It never executes the commands inside a plan.

```sh
git clone https://github.com/PathGuided/verification-planning.git
cd verification-planning
npm run demo
```

### 2. Check a plan of your own

Copy [`examples/invoice-export/plan.json`](examples/invoice-export/plan.json), edit it, and validate it:

```sh
node src/cli.mjs validate path/to/plan.json   # lists every problem; exits 1 if there are any
node src/cli.mjs show path/to/plan.json       # the plan as a list a person can read
node src/cli.mjs types                        # the nine ways a check can establish something
```

Once results are filled in, pass the commit you are judging. Results from other commits are then marked stale unless the plan says why they still apply:

```sh
node src/cli.mjs show path/to/plan.json --commit "$(git rev-parse HEAD)"
```

---

## What a Plan Looks Like

Every requirement follows one path:

```text
requirement -> claim -> failure hypothesis -> gate -> observed result
```

For the invented invoice export, one path reads:

| Part | Text |
| --- | --- |
| **Claim** | A person from another account cannot download the file. |
| **Could be false if** | The route checks that someone is signed in, but not which account they belong to. |
| **Gate** | Request account A's export while signed in as the owner of account B. |
| **How we would know** | *Tried to break it.* This shows that the named abuse is refused. It does not show abuses nobody named. |

The failure hypothesis does the most work. It has to be a specific mistake that simple checks would miss, and at least one required gate has to catch it. The [format guide](docs/evidence-plan-format.md) covers every field.

---

## What We Know and What We Don't

**Observed.** In November 2026 we surveyed 457 of our own plans, holding 6,486 checks. The results changed the format:

- The free-text "kind" of check had 541 different values, so it told a reader nothing. There are now nine fixed types.
- 43% of the results that recorded a commit had been observed on an earlier one. The commit now sits beside the result.
- In one month, 8.1% of passed checks had a default sentence where the observation belonged. The reader view now flags the plainest cases.

These numbers describe one team's private work and cannot be checked from this repository. See the [field notes](docs/field-notes.md).

**Not known.**

- Whether a model plans better checks from the spec, the diff, or both.
- Whether naming a failure first changes which checks get planned, or only how they are described.
- Whether our order of the nine types matches how often each catches a real defect.
- Whether someone who has not read the code can judge a merge from a filled plan.

**A valid plan is not a good plan.** The validator checks structure. It cannot tell you that the important failure is missing. The [open questions](docs/open-questions.md) describe what it would take to measure that. No study is under way here.

---

## How It Fits With Other Work

- **Test runners and CI** run checks. A plan says which checks a change needs and what each leaves open.
- **[in-toto test results](https://github.com/in-toto/attestation/blob/v1.0.2/spec/predicates/test-result.md) and [SLSA verification summaries](https://slsa.dev/spec/v1.1/verification_summary)** record that checks happened. They do not say which ones were needed.
- **[Modulator](https://github.com/PathGuided/modulator)** can hold a coding agent's work open until a check passes.
- **[Casework](https://github.com/PathGuided/casework)** runs boundary and replay checks that a plan might call for.
- **[Spec Writing](https://github.com/PathGuided/spec-writing)** and **[Decision Requests](https://github.com/PathGuided/decision-requests)** cover the steps on either side: what to build, and when to ask a person.

---

## Documentation Map

| Guide | What it covers |
| --- | --- |
| **[Evidence Plan Format](docs/evidence-plan-format.md)** | Every field, how results are filled in, and what the validator checks. |
| **[Choosing Checks](docs/choosing-checks.md)** | Working from failures, matching evidence to risk, the nine types, and knowing when to stop. |
| **[Field Notes](docs/field-notes.md)** | The survey numbers and the failure patterns behind the rules. |
| **[Open Questions](docs/open-questions.md)** | What a future comparison could ask, and how a plan might be scored fairly. |
| **[Prior Art](docs/prior-art.md)** | Attestations, assurance cases, mutation testing and code review studies, with reading status. |
| **[Examples](examples/README.md)** | The invented invoice export: planned, filled and broken. |
| **[Provenance](PROVENANCE.md)** | Where the first contents came from, what changed, and what was left out. |

## Development

```sh
npm test      # Validator, ordering, staleness and schema tests
npm run demo  # Offline walkthrough of the example plans
```

## License

[Apache-2.0](LICENSE).
