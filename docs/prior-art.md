# Prior Art

Work on judging software from evidence, and what each source gave this format. "Read" means the source, or the part described, was opened. "Summary" means the claim comes from an abstract or a search summary, so check the source before you quote it.

This list came from a few targeted searches, not a systematic review. In them we found no benchmark for **choosing** which checks a change needs. That is not evidence that none exists.

## Recording that a check happened

| Source | What it offers | Status |
| --- | --- | --- |
| [in-toto test-result predicate](https://github.com/in-toto/attestation/blob/v1.0.2/spec/predicates/test-result.md) | A signed statement of which tests ran and whether they passed. | Read |
| [SLSA verification summary](https://slsa.dev/spec/v1.1/verification_summary) | A short signed verdict, so a consumer need not read every attestation. | Read |

Both record results. Neither says which checks a change needed or what a missing one leaves open. A filled evidence plan could be exported to these formats. Nothing here does that yet.

## Arguing from evidence

- **Assurance cases** ([GSN](https://scsc.uk/gsn), summary) break a top claim into smaller claims that end in evidence. The claim, failure and gate chain has the same structure.
- **[Eliminative argumentation](https://sei.cmu.edu/blog/eliminative-argumentation-a-means-for-assuring-confidence-in-safety-critical-systems/)** (read) builds confidence by removing reasons for doubt. A failure hypothesis is one such reason.
- **[Assurance 2.0](https://arxiv.org/abs/2004.10474)** (opening sections read) says evidence must discriminate between a claim and its opposite. That is the test behind "would fail if".
- **[The Nimrod Review](https://assets.publishing.service.gov.uk/government/uploads/system/uploads/attachment_data/file/229037/1025.pdf)** (summary) describes a safety case that had become paperwork. It is a warning about any format like this one.

## Checks that cannot fail

- **[Mutation testing at Google](https://research.google/pubs/state-of-mutation-testing-at-google/)** (summary) puts small faults into changed code and shows reviewers the ones no test noticed.
- **[Pseudo-tested methods](https://arxiv.org/pdf/1611.07163.pdf)** (summary) can have their whole body removed without a test failing.

## Agents and tests

- **[ImpossibleBench](https://arxiv.org/abs/2510.20270)** (summary) gives agents tests that contradict the spec, so any pass is a shortcut. It is a reason to record where an expected result came from and who wrote the check.
- **[Are "Solved Issues" in SWE-bench Really Solved Correctly?](https://arxiv.org/abs/2503.15223)** (abstract read) reports that 7.8% of patches counted as correct fail the developers' own tests.
- **[StrongDM's software factory](https://factory.strongdm.ai/)** (read) keeps scenarios outside the codebase so agents cannot rewrite them.

## What human review is for

- **[Bacchelli and Bird, 2013](https://web.eecs.umich.edu/~weimerw/2018-481/readings/codereview.pdf)** (read) classified 570 review comments at Microsoft. 14% concerned defects, mostly small ones.
- **[Czerwonka, Greiler and Tilford, 2015](https://microsoft.com/en-us/research/wp-content/uploads/2015/05/PID3556473.pdf)** (read) report that at least half of review comments concern maintainability.

Evidence can take over some of the defect finding. It does not replace shared understanding of the code.
