# Changelog

## v0.1.0 — 2026-09-03

First tagged release: every spec in `specs/` implemented and gated at 100 %
line/branch e2e coverage.

- Type layer: tagged interfaces as the schema; `Select`/`Include`/`Where`/
  `OrderBy`/mutation payloads/results inferred end to end.
- Runtime client: single‑statement reads (LATERAL + jsonb), CTE‑chain mutations,
  transactions (callback, batch, manual; savepoints), soft delete, i18n fallback
  chains, PostGIS, ranges, full‑text search, custom columns (app resolvers and
  SQL expressions, also as class statics), compiled‑ statement cache.
- Live queries: invalidation + re‑query over the driver fork's transaction
  events; predicate trie with adaptive discriminants, shared refreshes, emit
  suppression, include precision, dynamic membership, self‑write fast path,
  durable (named) replication slots, `client.$disconnect()`.
- CLI: `cosmo pull`, `cosmo generate` (`--check`, `--classes`),
  `cosmo subscription-setup` (`--tenant-key`, `--replica-identity-full`,
  `--drop-slot`).
- Driver: postgres.js fork v3.7.2 (transaction events, durable slots with
  consumer‑driven acks, NULL array elements decode as null).
