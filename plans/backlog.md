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
B-number in the archive, or in this file (B281 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The fourteenth round (B263–B278) landed 2026-10-05, after the thirteenth
(B244–B259, with B262), the twelfth (B233–B242, with B243), the eleventh
(B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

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

## Found cutting v0.15.0 (2026-10-05)

### B281 — `replicas_test`'s live-refresh test failed once on Node in CI, and hid why

- **Where from:** CI run 37261986963 on `59270a8`, the v0.15.0 release commit.
  "e2e on Node" failed
  `read replicas: a live refresh runs on a node proven
  caught up` (17.8 s).
  The file's last test then passed, and the job ran into its 30-minute timeout.
  A rerun of the job passed, and so did the Deno e2e job in the same run.
  Locally, 3 runs of the file under `node --test`, and 4 of the test beside one
  busy-loop per core, all passed.
- **Why the message is missing:** the test has no `try`/`finally`. A failed
  assertion leaves its client (with its replication stream), the writer, the
  admin connection and the node's pool open. `node --test` then held the file's
  process until the job was cancelled, and the runner prints a failure's detail
  only in its end-of-run summary, so the log names the failed test but not the
  step or assertion.
- **Done so far:** `--test-force-exit` on every `node --test` run
  (`package.json#test`, the CI's TZ step; `docs/testing.md` recommends it). A
  recurrence now fails the job in minutes, with its message.
- **Candidate:** when it recurs, read the step and assertion, then apply B151's
  recipe (`plans/history/backlog-landed.md`). Each wait in the test is a 2 s or
  5 s poll, so a refresh slowed by the runner's load is the first suspect. Also
  wrap the test's resources in `finally`, so a failure leaves the next tests a
  clean server.
