# Migrations

cosmo's schema workflow keeps the database as the source of truth. You write
schema changes as plain SQL files; `cosmo migrate` applies the pending ones in
order, records each in a ledger table, and then runs `cosmo pull` so the
generated base interfaces follow the database. Nothing is generated from your
TypeScript models toward the database, and there is no diff engine: the SQL you
review is the SQL that runs. The contract is
[`specs/migrations.md`](../../specs/migrations.md).

## In this guide

- [The loop](loop.md) — also: Files · Statements that refuse a transaction
- [What the ledger enforces](ledger.md) — also: Waiting for a lock · Long
  statements · Stopping a migration · Adopting migrations on an existing
  database
- [From code: cosmo/migrate](from-code.md) — also: Squashing history
- [Working as a team](teams.md) — also: CI
