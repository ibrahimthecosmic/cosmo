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
B-number in the archive, or in this file (B243 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twelfth round (B233–B242) landed 2026-10-02, after the eleventh (B225–B232)
and the tenth (B208–B224); all three are archived in
`plans/history/backlog-landed.md`.

## Found while building the twelfth round (2026-10-02)

### B243 — a deadline on a statement queued inside a transaction fails the whole transaction with a raw `57014`

- **What a user hits:** inside `$transaction(fn)` on a client with
  `queryTimeout`, a statement issued while an earlier one of the same
  transaction is still running waits behind it on the transaction's connection.
  When its deadline fires first, the statement itself rejects with the right
  `QueryTimeoutError` (`started: false`, B238) and the callback can catch it —
  but the transaction then rejects anyway, with
  `Error: 57014: canceling statement due to user request` raised in the driver's
  `Query.cancel` (`../postgres/src/index.js`, the "not yet sent" branch:
  `queries.remove(query); query.reject(Errors.generic('57014', …))`). It is the
  driver's own error, not a cosmo class, though the statement never reached the
  server and the earlier one finished normally.
- **Where:** found writing B238's e2e (`tests/integration/cancel_test.ts`, "a
  timeout that never started says what it waited for", which catches the
  transaction's rejection to stay on topic). Pre-existing: the same flow failed
  the same way before B238.
- **Candidate fix:** decide what a dequeued statement means to its transaction.
  It never ran, so nothing on the server is aborted: the fork's `begin` scope
  should not count a statement it dequeued as a failure of the transaction (fork
  change, then a version bump here). Failing that, cosmo maps the rejection: a
  `57014` from a dequeue inside a scope whose statement already rejected with a
  `QueryTimeoutError` becomes that error, so the caller sees one cosmo class,
  not the driver's.
- **Decision needed:** whether a timed-out queued statement should fail the
  transaction at all (Postgres would not have aborted it) or only itself.
- **Repro:** the B238 step above without its trailing `.catch(() => {})`.
