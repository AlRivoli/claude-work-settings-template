---
name: typeorm-migration
description: Create or review a TypeORM database migration safely on a production database. Use whenever the DB schema changes — new or altered entity, column, index, constraint — or when a data backfill/migration is needed in this backend.
---

# Safe TypeORM migration

This DB is in production. Migrations are the ONLY way to change schema — never `synchronize` on
shared or prod databases. Assume other app versions may run against the schema during deploy.

## Core rules
- Reversibility: every migration has a real, tested `down()`, or a documented reason it can't be reversed.
- Backward compatibility: prefer additive, non-breaking steps so old and new app versions coexist during rollout. Use expand → migrate data → contract across separate deploys rather than a single breaking change.
- No blocking rewrites: adding a NOT NULL column to a large table, rewriting types, or heavy backfills can lock the table. Do it in safe steps (add nullable → backfill in batches → add constraint). Add indexes concurrently where the DB supports it.
- Concurrent DDL and transactions don't mix: TypeORM wraps each migration in a transaction by default, but `CREATE INDEX CONCURRENTLY` (Postgres) must run outside one — set `transaction = false` on that migration and keep it to the single concurrent statement.
- Atomicity: group related statements so a failure can't leave the schema half-applied.
- Backfills: parameterized statements only, batched for large tables; never concatenate values into SQL.

## Data & compliance
- New personal-data columns: justify the field, define retention/expiry, ensure encryption/at-rest handling matches policy, and confirm existing export/erasure flows cover it.
- Never copy PII into logs or into temporary tables that aren't cleaned up after the backfill.
- For anything touching personal data → run the nis2-review skill on the change (or delegate to the security-reviewer subagent).

## Before finishing (do NOT skip)
- READ the generated SQL. Auto-generated TypeORM migrations can silently DROP or rewrite columns. Confirm there is no unintended DROP/ALTER and that it matches your intent.
- State in the summary: the rollback plan, and any locking/downtime risk with its mitigation.
- Add or adjust a migration test / smoke check where feasible; verify up() then down() leave a consistent schema.
