# Benchmarks

The repo's performance claims used to be arguments. This is where they become
numbers.

```sh
deno task bench         # timing, deno bench over bench/*_bench.ts
deno task bench:sizes   # the size report, printed as markdown
deno task bench:types   # the type-cost report — the one that gates
deno task bench:editor  # what tsserver takes per keystroke inside a query
```

Both are Deno-only, like `tests/coverage_gate.ts` — `deno bench` has no Node or
Bun equivalent, and forcing a collection for the heap figures needs
`--expose-gc`. The cross-engine check that survives elsewhere is the ratio bar
in `tests/unit/cache_test.ts`, which runs on every engine the suite runs on.

**No timing gates CI.** A benchmark that fails a build becomes a flaky test on a
shared runner; these exist to be read when a decision needs a number. What CI
does run is `deno check bench/` and `deno task bench:sizes` (a few seconds,
deterministic), so the harness, the corpus self-check and the byte measurements
cannot rot unnoticed while nobody is looking at the timings.

**The editor is timed, not gated.** `deno task bench:editor` builds `dist/`,
opens `bench/types.ts`'s schema in `tsserver` as an installed app sees it (the
`.d.ts`), and times a completion inside a query after an edit — each edit is a
fresh checker, so it pays the call's inference in full — against a plain
function's argument as the floor. Milliseconds are the runner's, so it is read,
never gated; the instantiation ceilings below are what holds the line.

**One count does gate.** `deno task bench:types` measures the type layer, not
the runtime: what each step of a consumer — the registry, `createClient`, a
first query, an include, three more queries, a where with column references —
adds to a `tsc` check of a generated 200-table schema, in instantiations. A
count is deterministic for one TypeScript version and one input, so it can gate
without being flaky: every step has a ceiling ~10 % over what was measured, and
the report fails a run that crosses one, or whose fixture stops type-checking. A
TypeScript bump moves every count — re-measure with `--tables=200` and reset the
ceilings in the same commit.

## What it measures, and which claim it answers

| File               | Group                              | Claim                                                                                                                                                                    |
| ------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `compile_bench.ts` | `compile`                          | `query-compilation.md` — one statement per query, whatever the include depth. This is what depth costs.                                                                  |
|                    | `cache`                            | `statement-cache.md` — a hit is several times cheaper than the compile it replaces.                                                                                      |
|                    | `footprint`                        | `subscriptions.md` — the footprint walk rides along with a live compile.                                                                                                 |
|                    | `createMany`                       | **B108** — `mutations.md` "`createMany` at scale": the batch path compiles linear in rows (1k / 10k / 50k), beside per-row slices.                                       |
| `decode_bench.ts`  | `decode`                           | The per-row decode, by shape.                                                                                                                                            |
|                    | `share`                            | `read-cache.md` — decode-per-consumer against the per-rider `structuredClone` B27 removed.                                                                               |
|                    | `carrier`                          | What one copy costs by carrier kind — `structuredClone` against the `copyShared` that replaced it (B42).                                                                 |
|                    | `suppress`                         | `subscription-index.md` — "unchanged rows cost one hash, not N decodes", against what an emit really costs.                                                              |
|                    | `hash`                             | The hash folded in place against the serialize-then-fold it replaced (**B45**).                                                                                          |
|                    | `read`                             | A 200-row page decoded and post-passed, as `findMany` runs it (**B288**: props walked once per plan, no post-pass walk when nothing resolves).                           |
| `live_bench.ts`    | `route`                            | `subscription-index.md` — the trie is a pre-filter. This is what it buys, at three population sizes.                                                                     |
|                    | `match`                            | The exact recheck, by change kind.                                                                                                                                       |
|                    | `level 2`                          | **B100** — the change test over a full old image: six scalar columns against a row with a range, a geometry, a list and a jsonb.                                         |
|                    | `maintain`                         | `subscription-membership.md` — a membership resync is a branch edit, not a rebuild.                                                                                      |
| `tenant_bench.ts`  | `tenant`                           | **B260** — `tenant-scopes.md` "Cheap per request": `$scope` builds one client (model clients on first read), and a request's first query on it is a statement-cache hit. |
| `relay_bench.ts`   | `fanout`                           | `relay.md` — the stream is decoded once and fanned out.                                                                                                                  |
|                    | `mode`                             | `relay-matching.md` — what the relay pays to match on the apps' behalf.                                                                                                  |
|                    | `dedup`                            | `relay-matching.md` — "N instances of one query cost one match".                                                                                                         |
| `sizes.ts`         | Registrations                      | `relay-matching.md`, `relay-membership.md` — the dictionary that lost, and the **B43** delta that shipped.                                                               |
|                    | Frames per transaction             | `relay-matching.md` — relay-side coalescing, "the saving is frames, not matching".                                                                                       |
|                    | Exposure marks                     | `relay-membership.md` — suppressing exposure marks: what the frame an unexposed app drops costs.                                                                         |
|                    | Read-cache entries                 | `read-cache.md` — the 437× spread that opened **B44**, and the calibration of the `maxBytes` estimator.                                                                  |
|                    | …, by carrier                      | The same, one carrier kind at a time: where serialized size stops being a proxy at all.                                                                                  |
| `types.ts`         | `createClient`                     | **B75** — the registry checked against `ModelsCombined`, and `ScalarsOption`: linear, once per program.                                                                  |
|                    | `first query`                      | `i18n.md` "lang reach" — the closure behind `lang`: skipped when nothing is translated (**B73**), an index read (**B74**).                                               |
|                    | `include the hub`                  | **B74** — retargeting a model's N relations: N structural scans of N, then N index reads.                                                                                |
|                    | `three more queries`               | What each further query costs once the registry is resolved.                                                                                                             |
|                    | `a where with references`          | **B99** — `column-refs.md`: a two-hop `$ref`, whose paths walk each model's to-one relations.                                                                            |
|                    | `a where with $outer / $root`      | **B99** stage 2 — `column-refs.md` "Which row": the scope chain through a relation filter and an include's `where`.                                                      |
|                    | `a groupBy with having references` | **B99** stage 3 — `column-refs.md` "Aggregates and counts": `having` references, its re-check against `by`, a `_count` operand.                                          |
|                    | `an update with data references`   | **B99** stage 4 — `column-refs.md` "Writes": data references through a never-null hop, a numeric operand, a list `push`.                                                 |
|                    | `a where with list references`     | **B99** stage 5 — `column-refs.md` "Operator coverage": a structured family's kit, a list against a list, `length` against a hop.                                        |
| `editor.ts`        | completion after an edit           | **B199** — `typing.md` "What a schema costs": a keystroke inside `where`, `select`, `data` and `count`, at 25 and 200 tables.                                            |

## What it found

`plans/history/backlog-landed.md` "Measured" carries the results and what each
one decides. **B42** — copy-on-share reaching for `structuredClone` on every
carrier — was a measured regression on the live-query hot path and **landed the
same day**; the `carrier` group is now its witness (5–45× per carrier), and the
`share` group records the turnaround (1.4–2.3× slower than the clone it
replaced, to 1.7–2.6× faster). **B44** landed next: the read cache gained
`maxBytes`, and the two "Read-cache entries" sections changed job — they opened
the item by measuring a 437× spread under one count, and they now hold the
estimator that enforces the bound against measured retained heap, shape by shape
and carrier by carrier (0.88–1.10×). That second table is also where the item's
_filed_ fix died: a text-only corpus made serialized size look like a usable
proxy, and it is 0.01× a `bytea`'s real cost. **B43** landed with it: the
"Compression candidates" tables dropped the shared dictionary (1.2% on the case
that matters, against 80.7% for plain deflate) and the membership **delta**
shipped instead — the last row of that section is now the frame as built, at 150
bytes against 11,428. **B45** closed the other way: the measurement it asked for
— what a member that is _not_ suppressed actually pays, which is its decode
_and_ the payload hash it then computes — says the raw hash pays from one member
up (1.33×) and 10.7× at eight, so the break-even had not moved at all. The
`suppress` group now carries `decode + emit hash` beside `decode` so its floor
cannot be read as the whole cost again, and the new `hash` groups justify the
one change that did land: the hash folds the canonical walk in place instead of
building the string, 1.25–1.36×. Relay-side coalescing was closed on its
numbers. Suppressing exposure marks closed on the same kind of number
(2026-09-25): the frame an app that is not exposed drops is 97 bytes against an
ordinary mark's 88. Building the section also found the bench's own relation
reading to the relay as replica-identity drift, so its marks had been measured
at table level; a fixture fix, not a product one.

**B73** is the first finding of `types.ts`, and landed with it. The relation
closure that decides where `lang` is live ran its first round — every model's
adjacency, each lookup an O(N) scan — even when no model is translated and the
answer was known before it started. Skipping it takes the first query on a
200-table schema from 346K instantiations to 34K, and a four-query consumer from
1.04M to 0.73M. The same report corrected two items on the way: **B74** is not
only linear — including a model with N relations is quadratic, 23K / 301K /
1.16M / 4.56M at 50 / 200 / 400 / 800 tables, 9 % under the 5M cap — and **B75**
closed without a change, because the `createClient` cost it describes is linear
and paid once, and the guard it proposed cannot skip the scan: deciding that no
model needs a surface _is_ the scan.

**B74** then landed on that measurement, and the same file checked the fix:
`pull` writes each base's table into it as a call signature and the client reads
a table → model index built once per registry, taking the hub include to **7.9K
/ 29.9K / 59.3K / 118.1K** over the same four schemas — linear, 39 × cheaper at
800 — and the closure behind `lang` from 360K / 1.27M to 95.6K / 185.1K at 200
/ 400. It also settled how to spell the lookup, which turned out to be the whole
cost: keeping an indexed access total walks the key union once per lookup
(1.06M, or 2.03M the other way), where inferring the property out of the index
does not (95.6K). Every ceiling here dropped with it.

**B99** (column references) moved a cost more than it added one. A `where`'s
reference paths read the members of every to-one target, so the first query on a
model that belongs to the 200-relation hub now pays the hub's retargeting that
"include the hub" used to: first query 10.6K → 50.1K, the include 29.9K → 1.9K,
the three query steps together 124.9K → 138.2K. Offering one hop instead of two
would not help, since the hub is one hop away. Stage 4's data references first
cost every `update` its written columns' path unions, constants included ("three
more queries" 86.3K → 91.4K); spelling the paths inside an object type literal
defers them to a comparison with a value, and the step is back at 86.4K.

Two claims came through confirmed and opened nothing: the trie's pre-filter
(15×/44×/64× at 100/1,000/10,000 registrations) and the relay's flat fan-out (13
µs at one app, 21 µs at a hundred).

## Reading the output

**Read `p75`, not the average.** A compile allocates, so a GC pause lands in
some iteration of every group and drags the mean far past the typical case —
`bare` reports a 30 ms maximum against an 11 µs p75. The allocation-free groups
(`route`, `match`, `carrier`) are tight enough that either column does.

**The type-cost report prints what a step _adds_**, the difference between two
`tsc` runs, so fixed costs — cosmo's own source, the lib files — cancel out.
"under — lower the ceiling" is not a failure: it means an improvement landed and
the ceiling no longer guards the new number. Lower it in the same commit.

**The summary ratios are the point.** Absolute times belong to whatever machine
produced them; the ratio between two arms of a group is the part that transfers,
which is why every group has a baseline.

## What it does not measure

**Nothing that needs Postgres.** Every group here runs in-process, which is what
lets `deno task bench` run on any checkout with no container and no scratch
database — and it costs nothing, because the claims the specs actually make are
in-process claims: what a compile costs, what the trie saves, what a frame
weighs. An end-to-end tier would mostly measure Postgres and the loopback.

The one number that would need it, if it is ever wanted: the result size at
which a **keyed refresh** (`subscriptions.md`) stops beating the full statement
it replaces. The spec describes the mechanism rather than claiming a figure, and
the six conjoined facts that make a refresh eligible are pinned by
`tests/integration/keyed_test.ts`, so nothing is resting on it today.

## The fixture is the unit suite's

`bench/util.ts` re-exports `tests/unit/util.ts`'s metadata, schema and context
factory, so a number here and a SQL pin there describe the same schema and can
be read beside each other.

`types.ts` is the exception: its whole point is a schema whose size is a
parameter, so it generates one — a hub every table belongs to and a chain
through the tables, the shape `cosmo pull` gives an account-scoped schema — into
a temp directory, and checks a consumer of it with the `tsc` in `node_modules`.

The compiler takes untyped queries, so nothing in a corpus entry would stop a
shape the _type layer_ rejects — and a rejected shape does not throw, it
compiles to something smaller. `select` beside `include` is the trap:
`SelectOmitInclude` never-blocks the pair, and the runtime, reached past the
types, keeps the `select` and drops the entire include subtree. Measured that
way, a three-level query benchmarks as a two-column one. So every corpus entry
declares how many `left join lateral`s it must compile to, and `verifyCorpus()`
checks all of them at import — a shape that quietly collapses fails the run
instead of posting a good number.

## Adding a benchmark

1. Name the claim first. A benchmark whose result cannot change a decision is a
   number nobody will read again.
2. Measure the real alternative. The `share` group's first draft compared
   copy-on-share against cloning the _decoded_ result — which was never what the
   code did, and it produced a confident, wrong answer. The alternative B27
   actually removed was a `structuredClone` of the _raw_ rows, per rider, before
   any finish.
3. Make both arms do the same work. The `dedup` group's first draft gave one arm
   a query the transaction never touched, so it won by matching nothing; the
   second gave both arms registrations that dedup, so neither arm had the
   property under test. What it compares now is one registration against N that
   differ only in a projected column — same matching, different trie occupancy.
4. Put it in a group with a baseline, and say in a comment which spec sentence
   it answers.
