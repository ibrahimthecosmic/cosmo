# Agent handoff — cosmo, updated 2026-09-20 (evening)

Work ONE item at a time from the main session (no parallel agents — they share
one Postgres and the scratch-DB names collide). Short-lived branches in the
**main checkout** (`git switch -c <branch>`, merge `--no-ff`, delete the
branch); worktrees are only for parallel work, which this is not.

**Every branch of the 2026-09-18 round has landed**, and two of the three items
it left open: `main` carries drift-fixes, B79, read-intake, type-cost,
**relay-ha** (`d505d59`), **B80** (`9d750fb`) and **B68's relation half** (merge
below). **It is not pushed**: `origin/main` is ~50 commits behind, on purpose —
pushing is the user's call (below). The fork (`../postgres`) **is** pushed, at
`52ef1bd` / tag `v3.8.3`.

| item               | state                                                               |
| ------------------ | ------------------------------------------------------------------- |
| `relay-ha`         | **merged** `d505d59` — the yieldedTo set fix, gated in full         |
| B80                | **merged** `9d750fb` — groupBy `orderBy` narrowed to `by` in types  |
| B68 relation half  | **merged** `5fc9c75` — Node + workers still to run                  |
| B74 (the type cap) | **NEXT** — design settled and probed in part, code below, not begun |

Environment: `export PATH="$HOME/.flow/bin:$PATH"` (the local `deno` is
ibrahim's flow runtime), and
`COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres`.
**The `cosmo-postgis` container does not restart with the machine** — if a suite
dies with `ECONNREFUSED 127.0.0.1:5433`, `docker start cosmo-postgis`. It also
holds a leftover `cosmo_relay_cosmo_tasks` slot in `cosmo_example_tasks` (the
dogfood); leave it.

**Open decisions for the user** (ask, do not act): push `main` now that it is
one gated state; delete the merged worktrees (`.claude/worktrees/drift-fixes`,
`read-intake`, `type-cost`, `agent-a1c8d4a0161eb4a2a` = relay-ha) and their
branches (`drift-fixes`, `read-intake`, `type-cost`, `relay-ha`).

## The last full gate

On the relay-ha merge (the tree B80 and B68 then built on): `test:coverage`
**507 passed (531 steps), 57 gated files fully covered**, Node **1038**, Bun
unit **434**, `check:docs` **178 snippets in 23 guides**. B80 is type-only (ran
check, `deno check tests/`, check:docs, bench:types, lint, fmt, build). B68's
own full gate is recorded in its section below.

## B68's relation half — relation ops at intake

`src/client/relation-ops.ts` (new): the documented op shapes per relation kind
and verb (moved out of `validate.ts`, which now imports them — one table for the
validators and the compiler), plus `checkRelationOp`, called from
`mutate.ts#partitionData` — the one split both walkers reach their relations
through. Pins: `tests/unit/relation_ops_test.ts` (every kind, both verbs, whole
messages), `tests/unit/mutate_test.ts` (through the compilers),
`tests/unit/validate_test.ts` (the validators refuse an empty nested write in an
update too). Docs: `docs/errors.md`, `specs/errors.md` (table row),
`specs/query-compilation.md` (intake). Decided:
`connect.create: [undefined,
{ … }]` (index-aligned) stays legal; a
single-object `where` on a to-many connect in an update is refused
(undocumented, unused).

Merged `5fc9c75` (code `5c164b9`). **Its full gate:** `test:coverage` 514 passed
(531 steps), 0 failed; the gate's one finding — two `shape.required ?? []`
fallbacks no shape reaches — was fixed by making a fields shape's `required`
mandatory, then re-measured from the unit suite: `relation-ops.ts` 222/222
branches, `validate.ts` 577/577. **Not yet run on B68: the Node suite and
`test:workers`** (it changed `src/client`) — run both first thing, before B74's
edits. Known: `cache: a hit costs less than 10% of a
miss` is timing-based and
can fail under coverage instrumentation when the unit suite runs alone (11.9 %
once); it passed in the full run.

## B74 — the nominal registry index, NEXT

**The problem** (`plans/backlog.md` B74): `RegisteredKey` in
`src/types/client.ts` finds a relation target's registered model by a structural
compare against **every** registered model, so including the hub of an N-table
schema costs N², **4.56M instantiations at 800 tables** against TS2589's 5M;
`Adjacent` (the translated `lang` closure) is the same scan, 4.78M.
`deno task bench:types` measures both.

**The design, settled this session:** a table-identity brand on each pulled
base, read through an index built once per registry. The brand is a **call
signature**, not a property — `(table: never): 'public.posts'` — because every
property is seen by a key selector: `ScalarKey`/`RelationKey` split all keys by
value type, and `Select`/`WhereCondition` map over raw `keyof Model`, so a
`__table` property would surface as a selectable key in every nested model
(`ResolveModel` does not strip tags). `keyof`, `Pick`, `Omit` and mapped types
all drop call signatures, so the brand reaches no selector, payload or result;
the entry model inherits it through `extends PostsBase`; `generate`'s extractor
iterates `getProperties()`, which excludes it (verify). Audited: the only
callable-sensitive conditional in `src/types` is `Writable` (client.ts), which
only sees `defineCustom` deps literals. The registry itself cannot carry table
ids: `Models` lives in the user-owned entry file.

The code, drafted and set aside unprobed (it replaces `RegisteredKey`; the
comment above it states the design):

```ts
type TableOf<T> = T extends (table: never) => infer Id extends string ? Id
  : never;

type TableIndex<M extends ModelsCombined> = {
  [K in keyof M as TableOf<M[K]['withRelations']>]: K;
};

type Branded<Ref> = Ref extends (table: never) => string ? Ref : never;

type NominalKey<M extends ModelsCombined, Ref> = Ref extends
  (table: never) => infer Id extends string
  ? TableIndex<M>[Id & keyof TableIndex<M>]
  : never;

type StructuralKey<M extends ModelsCombined, Ref> = [Ref] extends [never]
  ? never
  : {
    [K in keyof M]: M[K]['withRelations'] extends Ref ? K : never;
  }[keyof M];

type RegisteredKey<M extends ModelsCombined, Ref> =
  | NominalKey<M, Branded<Ref>>
  | StructuralKey<M, Exclude<Ref, Branded<Ref>>>;
```

Splitting a union `Ref` keeps `Adjacent`'s one-scan-per-union cost for unbranded
targets (the type suite's hand-written `tests/models.ts` is all unbranded, so
its cost must not move). Semantics: two registered models on one table index to
both, so `Registered`'s tie rule still keeps the declared target; a branded
table nothing registers (an i18n shadow base) finds none, as before; the
superset tie (one table's model assignable to another's base) disappears,
because the brands differ.

**To do, in order:** branch `b74-nominal-index`; apply the code; probe a branded
mini-registry (nominal resolution, a tie, an unregistered branded target, a
mixed branded/unbranded union through `Adjacent`/`LangLive`, the brand invisible
in `Select`/`Where`/`Result`), then pin it in `tests/type-tests.ts`;
`deno task check` must not get slower (the fixture is unbranded); `pull` emits
the signature in every base (`src/cli/emit.ts`, with a doc comment), and every
expected pull output moves (the pull e2e and emit unit pins); re-pull
`examples/blog` (memory: `pull` runs from the repo with `DATABASE_URL` pointed
at `cosmo_example_blog` on 5433); `bench/types.ts`'s generator emits the brand
like `pull`, then measure 200/400/800 and **lower the ceilings**; `specs/cli.md`
(the base format), `bench/README.md`, backlog B74 → landed, implementation-state
(the section "What the 2026-09-18 round left open"). Gates: the type-level set
plus the full coverage gate and Node, because `emit.ts` is gated runtime code.

---

# The drift-fixes blocker — how it resolved (2026-09-19)

B59's runtime half is the publication re-check in `src/client/live.ts`: a table
dropped and recreated leaves a table-list publication silently, so a
subscription on a table the stream has not named since transport start re-checks
`pg_publication_rel` and fails loudly.

Three separate defects were tangled together; all three are fixed.

1. **The check issued one catalog statement per table**, serialized on the
   caller's pool — twelve round trips for a twelve-table registration. Now one
   batched statement per registration.
2. **Gating the first read on the check was built, measured, and rejected.** It
   buys a guarantee (a subscription can never emit before being told it cannot
   watch its table) at a real cost: it puts every first subscription on a fresh
   client in its own tick, so identical subscriptions created together stop
   sharing one statement. `live_test.ts`'s late-joiner step measured it — `+3`
   refreshes / `+1` ride against the pinned `+2`/`+2`, and which pair lost the
   ride varied run to run. The check now rides alongside the read, which is all
   `specs/subscriptions.md` ever promised: that it happens and that it fails
   loudly. The spec now also states that the error may land one `data` after the
   fact, and why. The price: the catalog statement lands wherever its round trip
   finishes, sometimes inside a window a statement-count pin is measuring. The
   live matrix drops it in the driver's `debug` hook, exactly as it already
   warms the array-type fetch away — those pins are about the read path's
   statement economy, and `subscription_test.ts` owns the check's own behaviour.
3. **An unrelated test fragility the gate exposed.** The i18n step waited for
   the second of two subscriptions with `next()`, which by design only sees
   emissions _after_ the call. Two first reads race on the pool, so the step had
   been passing on whatever order the engine happened to produce; the gate
   reversed that order and the step hung on an emission that had already fired.
   It uses `seen()` now, which cannot miss one.

**How it was found**, for the next time something like this comes up: a
`COSMO_DBG=1` console tap on `register` / `ensureTransport` / `runNow` / `run` /
`consume` / `markStale` (using `globalThis.Deno?.env.get(...)` — `src/client`
may not import runtime APIs). Two readings settled it. The first showed the
gated read was deferred by only 3 ms and then succeeded, and that _nothing at
all_ arrived for the next 8 seconds — which killed every theory about the
deferral corrupting throttle state. The second added a probe inside the test
after the write; it never printed, which proved the step had hung _before_ the
write, on the wait, not on the engine.

---

# B79 — the fork's failed-retry error (2026-09-19)

**The fork half is built, committed and tagged locally; it is NOT pushed.**
`../postgres` (`/home/ibrahim/Projects/postgres`) is at `52ef1bd`, tagged
`v3.8.3`. `ReadyForQuery` answered a failed retry with `query.retried`, the
error that _triggered_ the retry; it now reports the retry's own error and keeps
the trigger as `error.cause`. FORK.md documents it, the version is bumped, the
generated `cjs/`/`deno/`/`cf/` trees are rebuilt, and the fork suite is **278
passed / 0 failed** (9 ignored, the usual local skips).

The regression test drives the real sequence — cache a plan with
`insert ... returning *`, invalidate it with `add column`, re-run with a value
the column cannot hold. Without the fix it reads
`'22001 0A000' != '0A000 undefined'`.

## What it does to cosmo, measured

**This changes B63's behaviour and cosmo cannot adopt it silently.** Inside a
transaction the driver's own retry cannot succeed (the server has already
aborted), so the retry fails — which is exactly the path B79 changed. Measured
against the local fork:

```
top-level code   : 25P02  exec_parse_message
                   current transaction is aborted, commands ignored ...
cause[0]         : 0A000  RevalidateCachedQuery - cached plan must not change result type
```

`src/client/transaction.ts`'s `staleCachedPlan()` matches
`code === '0A000' && routine === 'RevalidateCachedQuery'` on the **top-level**
error, so under 3.8.3 it stops matching and `retry: true` stops retrying a
migration-invalidated plan. `tests/integration/transaction_test.ts:513`
(`assertSame(raw.code, '0A000', ...)`) fails for the same reason.

## How it closed

1. Fork `52ef1bd`, tagged and **pushed** as `v3.8.3`.
2. cosmo's pin moved to `#v3.8.3` in the same commit as the predicate, because
   the two cannot be separated: bumping the pin alone turns B63's retry off.
3. `staleCachedPlan()` reads `error.cause` as well as the top-level error, the
   e2e pin expects `25P02` with the `0A000` cause, and `specs/transactions.md`
   "Retry" states both spellings.

The repro and the interaction probe were throwaway scripts in the session
scratchpad; both are short enough to rewrite from this section.
