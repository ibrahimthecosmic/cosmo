# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix.

**When an item lands**, record what the build did in its entry (the commit, what
the fix turned out to be, what it found on the way), mark its heading
`(landed <date>)`, and move the entry — with its section intro, once the whole
section has landed — to the top of `plans/history/backlog-landed.md`. An item
decided against moves there too, with the reason in the entry and, where it
settles a contract, in the relevant spec. Numbering continues from the highest
B-number in the archive, or in this file (B317 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The seventeenth round (B299–B310) landed 2026-10-06, after the sixteenth
(B290–B298), the fifteenth (B282–B289), the fourteenth (B263–B278), the
thirteenth (B244–B259, with B262), the twelfth (B233–B242, with B243), the
eleventh (B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## Found shipping v0.16.0 (2026-10-06)

Two small things the re-pin of `examples/tasks` (B280) showed. Neither blocks
anything.

### B316 — `subscription-setup` adds a replica-identity index a unique already covers

- **Where from:** B280's database built from empty. The migration adds
  `unique (workspace_id, id)` to `tasks` and `labels` as composite foreign-key
  targets (B312's shape). `subscription-setup` then created `tasks_cosmo_ri` and
  `labels_cosmo_ri` on `(id, workspace_id)`: the same columns, so a second index
  on every write.
- **Candidate fix:** before creating `<table>_cosmo_ri`, use an existing unique
  index (not partial, not deferrable, every column NOT NULL) whose columns are
  exactly the key plus the tenant column, in any order. `pull` then reads that
  unique as it does today. Pin in `subscription_test.ts`.

### B317 — `migrate`'s hand-off names `subscription.tenantKey` when the config set `tenantKey`

- **Where from:** B280 moved `examples/tasks/cosmo.json` to the top-level
  `tenantKey`. `cosmo migrate` still says "no tenant-key replica identity yet
  (subscription.tenantKey = workspace_id)". The top-level key implies the
  subscription one (docs/tenancy.md), but the user never wrote that name.
- **Candidate fix:** name the key the config actually set (`tenantKey` when
  top-level, `subscription.tenantKey` otherwise), in `migrate` and anywhere else
  that echoes it.
