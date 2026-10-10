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
B-number in the archive, or in this file (B437 at this writing).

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
building the twenty-seventh (B434–B436; landed 2026-10-10).

## Found cutting 1.0 (2026-10-10)

### B437 — `subscription-setup --check` says ready while a tenant-key identity is missing

- **Where it came from:** re-pinning `examples/tasks` to v1.0.0. Its dogfood
  database had B280's `tenant_column_everywhere` migration pending; `migrate`
  applied it and warned "public.comments, public.task_labels: no tenant-key
  replica identity yet … run `cosmo subscription-setup`".
  `subscription-setup
  --check` then answered "ready", exit 0. A real
  `subscription-setup` built `task_labels_cosmo_ri`, and only the pull after it
  got the `Unique<…, 'taskLabelsCosmoRi'>` tags back.
- **What a user hits:** a deploy step that gates on `--check` (what
  `docs/live-queries/prerequisites.md` recommends) passes a database whose
  tenant-scoped live queries still lack the identity (B86, B260). It also passes
  a `pull` that reads the schema without the index's unique.
- **Candidate fix:** with `tenantKey` configured, `subscriptionCheck` reports
  each table `pendingTenantKey` (src/cli/subscription.ts) returns, one line per
  table, as a gap. The guide's list of what `--check` reports gains the line.
  Pin it in the `--check` e2e with a table missing its identity.
