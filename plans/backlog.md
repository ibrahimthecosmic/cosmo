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
  - **Regenerate:** run `cosmo pull` and `cosmo generate`.
  - **Code:** replace `src/tenancy.ts`'s bound helpers with `db.$scope(...)` in
    `server.ts` and `drive.ts`. `seed.ts` writes through `$unscoped` or a
    `$scope` per workspace, which is the worked example `specs/tenant-scopes.md`
    names.
  - **README:** say what replaced the helpers.
- **Until then:** both examples' artifacts are at format 3 (63e693d), ahead of
  their `#v0.15.0` pin, which refuses format 3. They run at the commit under
  test, as CI runs them, and not at the pin. The re-pin puts them back in step,
  the blog's included, as B226's bump did.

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
  recurrence now fails the job in minutes, with its message. The test now closes
  what it opened in a `finally` (both clients, the writer, the admin connection,
  the node's pool). With an assertion forced after its stream starts,
  `node --test` without `--test-force-exit` exits in 3 s and prints the message;
  before, it hung until a 60 s `timeout` killed it, and printed nothing.
- **Two more on the v0.15.0 tag's CI (2026-10-05), fixed in `298b7b0`:** the
  tag's Node job failed `cancel_test`'s B237 step and `migrate_test`'s first
  B236 step, both on a timer that ran against the test's own work. The B237
  step's `AbortSignal.timeout(200)` fired before the transaction's callback ran
  (a loaded runner took longer than 200 ms to BEGIN), so `abandoned` was never
  set. The B236 step's 500 ms release clock was spent before the ALTER ran, so
  nothing waited. The deadline is now aborted from inside the callback, with the
  reason `AbortSignal.timeout` gives, and the lock is released once the first
  attempt logs its retry. Both files pass on Deno and Node, and on Node beside
  one busy loop per core.
- **One more on main's CI (run 37275516335, `0b001df`):** `relay_test`'s B197
  heartbeat test. Its busy connection's frames were 10 ms apart against a 30 ms
  heartbeat, and the runner once took 30 ms between two of them, so a beat fell
  in the gap. The heartbeat is now 150 ms, and the 30 frames are asserted to
  outlast it. The test passes on Deno, Node and Bun, and 5 runs out of 5 on Node
  beside two busy loops per core.
- **Candidate:** when it recurs, read the step and assertion, then apply B151's
  recipe (`plans/history/backlog-landed.md`). Each wait in the test is a 2 s or
  5 s poll, so a refresh slowed by the runner's load is the first suspect.
