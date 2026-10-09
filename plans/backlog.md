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
B-number in the archive, or in this file (B434 at this writing).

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
are archived in `plans/history/backlog-landed.md`.

## Found building round 27

### B434 — what the re-measured agents still opened a second guide for

- **Where from:** the round-27 re-measure (B427): four fresh agents with the
  map, each asked what would have saved the most reading.
- **What a user hits:** each answer cost a guide part read whole (~2–3k tokens)
  for one line:
  - insert-if-absent: `createMany({ data: [row], skipDuplicates: true })`
    returns 0 or 1 (likes; it grepped two guides to settle on it);
  - the optimistic-lock outcomes: an `ifVersion` miss is `VersionConflictError`,
    a missing or soft-deleted row `NotFoundError` (editor; it read all of
    `timestamps-versions.md`);
  - a count two relations away (author → posts → comments): in the database or
    summed in code? (report; `projection.md` does not say);
  - a page of N with a next token: read N + 1, slice, `cursorOf` the last or
    `null` — the pieces are in three sections of `pagination.md`, and the
    read-one-more trick is only mentioned for live queries;
  - relation counts and `_max` leave out soft-deleted rows: unstated;
  - whether a live query re-runs when a related table changes (comments behind a
    `_count`, the author behind an `include`): not in the parts it read;
  - "is this database ready for live queries?" took hand-written `psql` against
    `pg_publication_tables`.
- **Candidate fix:** a few lines each where the agent looked — the first two in
  `agents.md` if its budget allows (it is at 9.0 KB of 9 KB: trim first), the
  rest in their parts; a `subscription-setup --check` that exits 1 when the
  publication or a replica identity is missing. Re-measure after.
