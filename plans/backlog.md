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
B-number in the archive, or in this file (B262 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The thirteenth round (B244–B259) landed 2026-10-02, after the twelfth
(B233–B242, with B243), the eleventh (B225–B232) and the tenth (B208–B224); all
are archived in `plans/history/backlog-landed.md`.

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
- **Decision needed:** the whole shape — spec first, then the user's decisions
  (`spec-first-then-compact`).

### B261 — `examples/blog`'s slug index goes partial at the v0.15.0 re-pin

- **Where from:** B251. `docs/soft-delete.md` recommends a partial unique, and
  the blog example uses a full `UNIQUE` on `posts.slug`.
- **Why not now:** the example installs cosmo `#v0.14.0`, whose `pull` drops a
  partial unique and whose artifact has no `liveUniques`; its CI would fail.
- **Fix:** in the re-pin commit after v0.15.0 is tagged, a migration
  `drop constraint posts_slug_key; create unique index posts_slug_live on posts
  (slug) where deleted_at is null`,
  then `cosmo pull` + `cosmo generate`.

### B262 — a filter on a domain over an enum fails: Postgres has no `=` for it

- **Where from:** building B248 (2026-10-02), probed on PG 18.
- **What a user hits:** a column typed `create domain account_tier as tier`
  (`tier` an enum) cannot be filtered at all: `t = 'basic'`, `t = any(…)` with
  the list cast to the domain or to the enum, and `t = 'basic'::account_tier`
  all fail with `operator does not exist` — the enum's `=` is polymorphic
  (`anyenum`), which a domain does not resolve. `order by t` works.
  Pre-existing: cosmo's filters never compiled anything else for it.
- **Candidate fix:** where a column's type resolves (`typesOf`) to an enum
  through a domain, compare the column cast to the enum
  (`t::"public"."tier" = …`) in `where.ts`; pin `eq`, `in` and an order.
