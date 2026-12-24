# Provenance

The first contents were adapted on 2026-12-24 from PathGuided's private agent tooling repository, at revision `c774ba6640c3345beea261335c7252387323e88a`. That repository is still where the workflow runs. This one is a copy for study, and the two will drift.

| Here | Adapted from | What changed |
| --- | --- | --- |
| `src/plan.mjs` | `skills/spec-work-tour/scripts/validate-evidence-plan.mjs` | Rewritten without dependencies. Reports every problem instead of stopping at the first. Accepts version 2 only. Leaves out fields that serve the private runtime. The two command checks are smaller versions of the originals. |
| `src/receipt-types.mjs`, `src/receipts.mjs` | `skills/spec-work-tour/scripts/receipts.mjs` | The nine types and their order are unchanged. Placeholder detection is generic. Type guessing for older plans is left out. |
| `src/render.mjs`, `src/cli.mjs`, `schema/` | None | New here. |
| `docs/evidence-plan-format.md`, `docs/choosing-checks.md` | `skills/spec-work-tour/references/executable-evidence.md`, `rules/unit-testing.md`, internal notes on receipts | Rewritten for readers outside the private workflow. |
| `docs/field-notes.md` | An internal survey, November 2026, and run reviews | Totals only. Names of projects and packages are removed. |
| `docs/prior-art.md` | Internal research notes and later searches | Reading status kept. |
| `examples/` | None | Invented for this repository. |

**Compared with the original.** We ran both validators on 53 private plans. The port accepted every plan the original accepted. It also accepted ten that the original rejects. The original's extra rules cover start-up time limits and decision logs in the private runtime, and shell syntax, which the port does not check.

**Not included:** benchmark scenarios, hidden graders, model transcripts and real spec packages. Publishing them would spoil them as tests, and some describe private products.
