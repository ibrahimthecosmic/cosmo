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
B-number in the archive, or in this file (B364 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twenty-first round (B353–B363), the twentieth (B340–B352) and the nineteenth
(B328–B339) landed 2026-10-07, after the eighteenth (B318–B327), the seventeenth
(B299–B310) and B316/B317, the sixteenth (B290–B298), the fifteenth (B282–B289),
the fourteenth (B263–B278), the thirteenth (B244–B259, with B262), the twelfth
(B233–B242, with B243), the eleventh (B225–B232) and the tenth (B208–B224); all
are archived in `plans/history/backlog-landed.md`.

## Found building round 21 (2026-10-07)

### B364 — `patch` on an untyped `Json<JsonPure>` column is TS2589

- **Where from:** building B360 (`probe/round21b/p.ts`); `main` before round 21
  fails the same way.
- **What a user hits:** a model with `any: Json<JsonPure>` (what `pull` emits
  for every `json` / `jsonb` column until the entry narrows it), and
  `update({ where: { id: 1 }, data: { any: { patch: [] } } })` fails to compile
  with "Type instantiation is excessively deep and possibly infinite" on the
  whole call. A narrowed shape (`Json<{ a: number }>`) patches fine; the
  recursive `JsonPure` union is what `JsonUpdate`'s path machinery expands
  without a bound.
- **Candidate fix:** give `JsonUpdate` (and the patch path types under it) a
  fast branch for an unnarrowed document: when the shape is `JsonPure` itself, a
  patch op's path is `readonly (string | number)[]` and its value `JsonPure`,
  with no shape walk. Pin the call in `tests/type-tests.ts` and measure it in
  `bench:types`.
