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
B-number in the archive, or in this file (B311 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The seventeenth round (B299–B310) landed 2026-10-06, after the sixteenth
(B290–B298), the fifteenth (B282–B289), the fourteenth (B263–B278), the
thirteenth (B244–B259, with B262), the twelfth (B233–B242, with B243), the
eleventh (B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## Filed while building B260 (2026-10-05)

### B280 — `examples/tasks` moves to `$scope` at the re-pin after B260's tag

- **Where from:** stage 4 of B260's build plan. The user decided on 2026-10-05
  to defer it to a re-pin item, as B261 was.
- **Why not now:** the example installs cosmo `#v0.15.0`, which has no `Tenant`
  tag, no `tenantKey` and no `$scope`. Its CI would fail on a migrated example
  until a tag carries B260.
- **Fix:** do it in the re-pin commit after that tag:
  - **Config:** in `cosmo.json`, move `subscription.tenantKey` to a top-level
    `tenantKey: "workspace_id"`.
  - **Migration:** add `workspace_id` to `comments` and `task_labels`. Backfill
    it from `tasks`, then make it NOT NULL with a foreign key; B260's `generate`
    warns about both tables until this lands.
  - **Regenerate:** run `cosmo pull` and `cosmo generate`. Since round 15,
    `generate` also warns for each tenant table's FK into another that leaves
    `workspace_id` out (B283): make those keys composite in the same migration
    (`docs/tenancy.md`), and check the artifact records `workspaces` as the
    tenant root (B284).
  - **Code:** replace `src/tenancy.ts`'s bound helpers with `db.$scope(...)` in
    `server.ts` and `drive.ts`. `seed.ts` writes through `$unscoped` or a
    `$scope` per workspace, which is the worked example `specs/tenant-scopes.md`
    names.
  - **README:** say what replaced the helpers.
- **Until then:** both examples' artifacts are at format 3 (63e693d), ahead of
  their `#v0.15.0` pin, which refuses format 3. They run at the commit under
  test, as CI runs them, and not at the pin. The re-pin puts them back in step,
  the blog's included, as B226's bump did.
