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
B-number in the archive, or in this file (B439 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twenty-seventh round (B424–B433, agents as the users and going public)
landed 2026-10-09, after the twenty-sixth (B413–B423, the last assessment before
1.0) and the twenty-fifth (B404–B412), which landed the same day, the
twenty-fourth (B395–B402) and B403 (`LazyBytes`, requested), which landed the
same day, the twenty-third (B379–B394) and the twenty-second (B365–B378), which
landed 2026-10-08, B364 (found building round 21), the twenty-first round
(B353–B363), the twentieth (B340–B352) and the nineteenth (B328–B339), which
landed 2026-10-07, and the eighteenth (B318–B327), the seventeenth (B299–B310)
and B316/B317, the sixteenth (B290–B298), the fifteenth (B282–B289), the
fourteenth (B263–B278), the thirteenth (B244–B259, with B262), the twelfth
(B233–B242, with B243), the eleventh (B225–B232) and the tenth (B208–B224); all
are archived in `plans/history/backlog-landed.md`, with the two items found
building the twenty-seventh (B434–B436; landed 2026-10-10) and B437 (found
cutting 1.0, landed the same day). One item is open: B438, below.

## Found after 1.0

### B438 — the relay-stall e2e step hung once on Node under khidmat

- **Where:** CI run 38044240293 (`7f56105`, the first all-khidmat run),
  2026-10-10, the job "e2e on Node". `tests/integration/network_test.ts`'s step
  "B197: a live query whose relay link stalls reports one outage and catches up"
  failed with `a 'data' event did not settle in 15000 ms` after 15.8 s. The
  other 1981 tests in that job passed, and the same step passed in the run's
  Deno e2e job.
- **Not reproduced:** re-running only that job on khidmat went green. Locally it
  passed 6 times alone, 12 times beside 16 busy loops (about 1.3 s each), and in
  3 full `pnpm test` runs (one failed on an unrelated step: B439, fixed).
- **Unknown:** which of the step's two `data` waits hung. It is either the first
  read, which comes before the relay connects, or the catch-up after the
  reconnect (`hasUser('Relay 1')`). Only the second would be a product bug: a
  change committed during the stall, missing from a resumed connection. A local
  timeline of a passing run: first data at 21 ms, the relay's connection 1 ready
  at about 60 ms, the stall, the outage at about 350 ms, connection 2
  `ready (resumed, since …)`, then connection 1 dropped by its pings at about 1
  s. Reading `src/relay/mod.ts#hello` and `src/client/relay.ts` turned up no
  window in which a resumed connection misses a transaction.
- **Candidate:** when it recurs, apply the flake-hunting recipe
  (`plans/history/backlog-landed.md`, B85 and B151) from the failure, not from
  load. First make the step say where it hung:
  - label each wait (`first data`, `lost`, `catch-up`);
  - on failure, print the relay's `logs`, `client.$metrics().live` (its
    `relay.reconnects`, `resumed`, `positionLsn`) and whether a `data` event
    arrives within 20 s more.

  With that, a hang after `ready (resumed, …)` points at the replay. No
  reconnect points at the client's watchdog or backoff.
