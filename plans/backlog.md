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
B-number in the archive, or in this file (B279 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The fourteenth round (B263–B278) landed 2026-10-05, after the thirteenth
(B244–B259, with B262), the twelfth (B233–B242, with B243), the eleventh
(B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## Filed while building the fourteenth round (2026-10-05)

### B279 — `durable_test`'s resumed-reconnect step timed out once under load

- **Where from:** the round-14 merge gate (2026-10-05). One full `test:coverage`
  run failed the step "a resumed reconnect replays the gap, no reset" of
  `M11 durable slots` with `timed out waiting for 'data'` (it saw `loading`,
  `data`, `error`): the outage was reported, and the gap's write never refreshed
  the affected query within the helper's wait. The full run before passed it,
  and so did the file alone 5 times; under `--coverage` beside six to eight
  busy-loop CPU hogs it failed once in 16 runs.
- **Why (unknown):** nothing round 14 changed sits on the reconnect path that is
  plausibly involved (the B263 coverage check runs every 30 s; the step takes 8
  s). The step sleeps 150 ms for "the first onsubscribe" before it terminates
  the walsender, which is a timing assumption of the kind B151 replaced
  elsewhere.
- **Candidate:** B151's recipe (`plans/history/backlog-landed.md`): an in-test
  diagnostic of which event the affected query got and when the slot resumed,
  then a jittered single-scenario harness; replace the `sleep(150)` with a wait
  on the state it stands for.

## Filed while building the thirteenth round (2026-10-02)

### B260 — tenant scopes: a default `where` per model, stamped on create

- **Where from:** B258's decision (2026-10-02): tenancy stays by hand for now,
  and the "scopes" alternative the RLS brainstorm (2026-09-27, kept closed)
  floated gets a spec of its own.
- **What a user hits:** a multi-tenant app writes the tenant `where` at every
  call site; `examples/tasks/src/tenancy.ts` concentrates it in bound helpers,
  and one forgotten call site reads another tenant's rows.
- **Candidate:** a client-side scope per model — a `where` ANDed into every read
  and write, a column stamped on every create (like soft delete's visibility and
  `UpdatedAt`'s stamp) — with exact live matching and no transaction per read,
  but not enforced by the database. Open questions for the spec: how a scope is
  bound (a scoped client, `db.$scope({ workspaceId })`), its interaction with
  relations into unscoped models, `$raw`, the read cache key, and the self-write
  images.
- **Specified (2026-10-03):** `specs/tenant-scopes.md`, with the user's four
  decisions: a `Tenant<…>` tag `pull` writes from `cosmo.json#tenantKey`; the
  root client refuses tagged models (`$unscoped` is the escape); direct column
  only (`generate` warns about a child without it); one value per scope. Next:
  the four-stage build in the spec's "Build plan", in a fresh session.

### B261 — `examples/blog`'s slug index goes partial at the v0.15.0 re-pin

- **Where from:** B251. `docs/soft-delete.md` recommends a partial unique, and
  the blog example uses a full `UNIQUE` on `posts.slug`.
- **Why not now:** the example installs cosmo `#v0.14.0`, whose `pull` drops a
  partial unique and whose artifact has no `liveUniques`; its CI would fail.
- **Fix:** in the re-pin commit after v0.15.0 is tagged, a migration
  `drop constraint posts_slug_key; create unique index posts_slug_live on posts
  (slug) where deleted_at is null`,
  then `cosmo pull` + `cosmo generate`.
