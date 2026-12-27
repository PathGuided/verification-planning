# Playbook: Deployment-Safety Receipts

Passing merge tests proves that the new code works in isolation. **Deployment safety** is a separate question: *will rolling this change out onto real data, in-flight traffic, and production configuration succeed—and can you recover if it does not?*

Keep `merge`, `deploy`, and `post-deploy` claims strictly separate in `evidence-plan.json`. Never invent deployment ceremony when the diff does not touch a deployment boundary.

---

## Diff-Signal Decision Table

| Diff or context signal | Phase | Receipt type | Required proof | When it does NOT apply |
| --- | --- | --- | --- | --- |
| **Additive SQL/schema migration** (`CREATE TABLE`, nullable `ADD COLUMN`) | `deploy` | `rehearsed-it` | Apply migration to a populated disposable copy; verify prior-version reads/writes still succeed. | Disposable test-only fixtures with no retained database. |
| **Destructive or locking DDL** (`DROP COLUMN/TABLE`, `ALTER TYPE`, `NOT NULL` without `DEFAULT`, non-concurrent `CREATE INDEX`, `RENAME`) | `deploy` | `rehearsed-it` | **Block single-step rollout** under rolling deploys; split into 3-phase expand -> migrate -> contract, and rehearse each phase on a realistic copy. | Offline single-instance maintenance window explicitly authorized by operator. |
| **Container, entrypoint, port, healthcheck, or IaC/deploy config edit** | `deploy` | `rehearsed-it` | Build artifact/container and boot it in isolation; verify startup and health endpoint respond cleanly with zero fatal logs. | No build/deploy/runtime packaging files changed. |
| **Queue, cache, or serialized session format change** | `merge` + `deploy` | `compared-it` + `rehearsed-it` | Prove new code reads old payloads AND (under rolling deploy) old code tolerates or does not receive incompatible new payloads. | Ephemeral cache wiped on deploy with no cross-version sharing. |
| **New environment variable, secret, IAM role, or storage bucket** | `post-deploy` | `watched-it` | Verify fail-fast startup error when missing (`merge`), and observe first live traffic/error metrics after release (`post-deploy`, stays `pending` before release). | Variable has a safe, tested default and requires no production secret/permission. |
| **New external API / webhook / egress destination** | `merge` + `post-deploy` | `tried-to-break-it` + `watched-it` | Test timeout/500 refusal locally (`merge`), and watch real egress/auth errors after release (`post-deploy`). | Strictly local/internal change (`verification-plan tap --allow-host localhost`). |

---

## Local Rehearsal & Post-Deploy Watch Commands

Agents run deployment rehearsals locally rather than waiting on a centralized CI deploy job, and close the `post-deploy` loop with read-only signed receipts after release:

```sh
# 1. Rehearse a SQL migration locally on a populated disposable SQLite copy (zero external deps)
verification-plan rehearse \
  --schema sql/schema.sql --seed sql/seed.sql \
  --migration sql/001-migration.sql --rollback sql/001-rollback.sql \
  --prior-query "SELECT id, currency FROM invoices LIMIT 5" \
  --post-query "SELECT COUNT(*) FROM export_jobs" \
  --plan evidence-plan.json --gate EV-3 --write --json

# 2. Or rehearse against a disposable schema on local/staging Postgres (URL read strictly from env var)
verification-plan rehearse --engine postgres --connection-url-env DATABASE_URL \
  --schema sql/schema.sql --seed sql/seed.sql \
  --migration sql/001-migration.sql --rollback sql/001-rollback.sql \
  --prior-query "SELECT id, currency FROM invoices LIMIT 5" \
  --post-query "SELECT COUNT(*) FROM export_jobs" \
  --plan evidence-plan.json --gate EV-3 --write --json

# 3. Close the post-deploy watched-it gate after release with a strictly read-only GET + log check
verification-plan watch \
  --url https://service.example/healthz --expected-status 200 --body-includes ok --max-ms 2000 \
  --log-file logs/release.jsonl --max-errors 0 \
  --release-id rel-2026-12-26 --commit "$(git rev-parse HEAD)" \
  --plan evidence-plan.json --gate EV-4 --receipt-out receipts/EV-4.receipt.json \
  --sign-key "$HARNESS_SIGN_KEY" --write --json
```

---

## Keeping Deployment Safety Honest

1. **A runbook or SQL review is `read-it`, not `rehearsed-it`.** Reading a migration does not prove it runs on existing non-empty data.
2. **A `deploy` rehearsal proves the disposable copy, not live production.** State the copy's row counts, database engine/dialect (SQLite vs. Postgres), and differences in `boundary`.
3. **A `post-deploy` check stays `pending` until release.** Never mark a `watched-it` gate passed before deployment, and never let a pending post-deploy check falsely mark a valid merge `blocked`. Once deployed, run `verification-plan watch` so post-deploy verification produces a signed, read-only machine receipt instead of prose.
4. **Record exclusions explicitly (`EX-*`).** When a change touches no schema, config, permissions, or external services, add an `inapplicable-boundary` exclusion so reviewers—and `verdict`—can verify deployment safety was evaluated against the live diff rather than forgotten.
