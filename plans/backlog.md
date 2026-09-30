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
B-number in the archive, or in this file (B184 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The seventh round (B176–B184) landed 2026-09-30 and is archived in
`plans/history/backlog-landed.md`.

## The suite on a loaded runner, again (found gating B176–B184, 2026-09-30)

### B185 — two `suppress_test` steps assume the stream beats the refresh under load

- **What happened:** the full `pnpm test` run gating B176–B184 (Node 26, after a
  14-minute Deno coverage run on the same machine) failed two steps of
  `suppress_test.ts`. "a non-settled emit makes the next refresh unconditional"
  failed on "mid-burst emit is non-settled", and "riders and leaders suppress
  independently" on "tier-2 pair shared one statement (got 2)". The file then
  passed 3/3 on its own on Node, and it passed in every Deno run.
- **Why (read, not yet forced):** the first step clears `slowUntil` as soon as
  the no-op write commits. The emit is non-settled only if that write's mark
  reaches the engine while the refresh is still in the resolver, so a slow
  stream lets the refresh finish first. This is B151's `live_test` throttle
  shape. The second likely assumes the tier-2 pair's marks land in one refresh
  window.
- **Candidate fix:** as B151: hold the refresh until the engine has placed the
  mark (poll `$metrics().live.marks`, or a `statementGate`) instead of releasing
  it on a wall-clock condition. Prove it by forcing the slow interleaving (a
  sleep before the mark is placed) and watching the old test fail the way this
  run did.
