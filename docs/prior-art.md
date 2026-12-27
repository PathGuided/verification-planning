# Prior Art

Work on judging software from evidence, choosing checks for a code change, and building the observability needed to verify them. "Read" means the source, or the part described, was opened. "Summary" means the claim comes from an abstract or a search summary, so check the source before you quote it.

This list came from targeted searches, not a systematic review. Across these subfields, we still found no single public benchmark specifically for **planning** the minimal merge-ability and deployment-safety receipts from a spec and an unmerged diff together.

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

## Catching vs. hardening tests and diff-directed verification

- **Harden and Catch for Just-in-Time Assured LLM-Based Software Testing** ([arXiv:2504.16472](https://arxiv.org/abs/2504.16472), Harman, O'Hearn & Sengupta, summary) and **Just-in-Time Catching Test Generation at Meta** ([arXiv:2601.22832](https://arxiv.org/abs/2601.22832), Becker, Harman et al., summary) distinguish *hardening tests* (kept permanently to prevent future regressions) from *catching JiTTests* (generated for a PR diff to fail if the change is buggy, then discarded). Both highlight false-positive filtering as the main determinant of practical adoption. This repo mirrors that split with `gate.disposable` and `verification-plan diff-check`.
- **Mutation-Guided LLM-based Test Generation at Meta (ACH)** ([arXiv:2501.12862](https://arxiv.org/abs/2501.12862), summary) generates concern-targeted mutants (for specific privacy/compliance concerns) and tests that kill them, plus equivalent-mutant filtering. This is an executable twin of naming a specific failure hypothesis and falsifying the check (`verification-plan falsify`).
- **DiffTestGen** ([arXiv:2607.16024](https://arxiv.org/abs/2607.16024), Hu, Cadar & Pradel, summary) uses static call graphs, project docs, and union coverage to steer LLM tests at behavioral differences across pull requests.
- **SWT-Bench** ([arXiv:2406.12952](https://arxiv.org/abs/2406.12952), Mündler et al., summary) evaluates generating fail-to-pass tests from issue descriptions to validate patches, roughly doubling patch precision when used as a filter.
- **Predictive Test Selection** ([arXiv:1810.05286](https://arxiv.org/abs/1810.05286), Machalica et al., Facebook, summary) selects existing CI tests from diff features and failure history, cutting test cost ~50% while retaining >99.9% fault detection.
- **A Taxonomy of Risk-Based Testing** (Felderer & Schieferdecker, 2014, summary) organizes risk drivers, risk assessment, and risk-based test selection/prioritization.

## Oracles, specs, and checks that cannot fail

- **The Oracle Problem in Software Testing: A Survey** (Barr, Harman et al., IEEE TSE 2015, summary) categorizes specified, derived (differential/reference), implicit, and metamorphic oracles, explaining why diff-only test generation falls into *oracle-mirroring*.
- **Specification Grounding Drives Test Effectiveness for LLM Code** ([arXiv:2607.06636](https://arxiv.org/abs/2607.06636), Haeri & Ghelichi, summary) reports that grounding generated tests in an explicit specification checklist—not sheer test count—drives defect catching and reduces false alarms.
- **What the Specification Did Not Say** ([arXiv:2610.30635](https://arxiv.org/abs/2610.30635), Fei Ding, summary) audits hidden test dependencies on unstated paths, constants, and internal names—a warning against brittle, low-value receipts.
- **DiffSpec** ([arXiv:2410.04249](https://arxiv.org/abs/2410.04249), summary) combines natural-language specifications and code artifacts for differential testing without hardcoded oracles.
- **[Mutation testing at Google](https://research.google/pubs/state-of-mutation-testing-at-google/)** (summary) puts small faults into changed code and shows reviewers the ones no test noticed.
- **[Pseudo-tested methods](https://arxiv.org/pdf/1611.07163.pdf)** (summary) can have their whole body removed without a test failing.

## Testability, observability, and repo verification infrastructure

- **PIE Model (Execution, Infection, Propagation)** (Voas & Miller, 1990s, summary) formalizes why defects escape tests: even if a test executes buggy code and infects state, the fault is missed unless it propagates to an observable output. Missing controllability and observability are why under-instrumented repositories collapse into low-value mocked unit tests.
- **Trace-Based Testing & Runtime Verification** (OpenTelemetry, Malabi, Deterministic Simulation Testing at FoundationDB/Antithesis, summary) assert on structured execution traces and logs (spans, DB queries, outbound HTTP, error logs) rather than brittle internal mocks. This motivates `verification-plan tap` and `gate.telemetry`.
- **Automated Repo Environment Setup** (**ExecutionAgent**, Bouzenia & Pradel; **Repo2Run**, Hu et al.; **EnvBench**, Eliseeva et al., summaries) demonstrates that even running *existing* tests in arbitrary repos is a major bottleneck—before adding missing boundary harnesses or telemetry.

## Deployment safety and continuous change-safety

- **Making Deployments Safe at Meta: Health Checks for Continuous Change-Safety** (ISSRE, summary) describes automated rollout health checks and rollbacks, highlighting alert fatigue, check drift, and uncovered regressions.
- **Google SRE Workbook / Kayenta** and **Microsoft Safe Deployment Practices (SDP)** (summaries) formalize progressive exposure rings, statistical canary-vs-baseline comparison, and automated health-gated rollbacks.

## Agents and tests

- **[ImpossibleBench](https://arxiv.org/abs/2510.20270)** (summary) gives agents tests that contradict the spec, so any pass is a shortcut. It is a reason to record where an expected result came from and who wrote the check.
- **[Are "Solved Issues" in SWE-bench Really Solved Correctly?](https://arxiv.org/abs/2503.15223)** (abstract read) reports that 7.8% of patches counted as correct fail the developers' own tests.
- **[StrongDM's software factory](https://factory.strongdm.ai/)** (read) keeps scenarios outside the codebase so agents cannot rewrite them.

## What human review is for

- **[Bacchelli and Bird, 2013](https://web.eecs.umich.edu/~weimerw/2018-481/readings/codereview.pdf)** (read) classified 570 review comments at Microsoft. 14% concerned defects, mostly small ones.
- **[Czerwonka, Greiler and Tilford, 2015](https://microsoft.com/en-us/research/wp-content/uploads/2015/05/PID3556473.pdf)** (read) report that at least half of review comments concern maintainability.

Evidence can take over some of the defect finding. It does not replace shared understanding of the code.
