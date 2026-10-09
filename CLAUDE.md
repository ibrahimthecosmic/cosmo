# CLAUDE.md

Working guide for this repository. Read this first.

## What this repo is

The **implementation repo** for cosmo, a type‑first Postgres ORM for TypeScript
shipping on **Node.js and Deno**. It grew out of a specs‑and‑typings repo
(`../orm`); here the runtime and CLI get built. Deliverables:

1. `src/types/` — the type layer (**complete**, regression‑tested; change it
   only with the probe → fix → pin loop below),
2. `src/client/` — the runtime client (**complete through M4**): the read path
   (`createClient`, single-statement read compiler, decode, Custom resolvers),
   mutations (CTE-chain compiler, streams, $transaction), and live queries
   (footprints, matcher, LiveEngine, reactive surfaces),
3. `src/cli/` — the schema pipeline: `cosmo pull` (DB introspection → tagged
   base interfaces + cache), `cosmo generate` (entry models → metadata
   artifact), `cosmo subscription-setup` (publication / replica identities),
   `cosmo migrate` (SQL migration files + ledger; `src/cli/migrate/`),
   `cosmo seed` (a module run against a client the command builds),
4. `specs/` — per‑feature contracts (`specs/README.md` is the roadmap),
5. `docs/` — user-facing guides, snippets type-checked (`deno task check:docs`);
   they ship in the package, and an error message cites the part that explains
   it.

Where the work stands — status, what is in flight, what is next, the release
ritual and the environment bootstrap — lives in
**`plans/implementation-state.md`**; read it at the start of a session, and keep
it current and short. Open items (friction, gaps, ideas, each with its candidate
fix) live in **`plans/backlog.md`**; add findings there. When an item lands, it
moves to **`plans/history/backlog-landed.md`** — that archive is where a
B-number in a comment resolves. `plans/history/` also keeps the milestone plan
and the dated journal of how each milestone and item was built.

Not published to npm — installed from GitHub. Node consumers get `dist/` from
the `prepare` build; Deno consumes the TS source directly.

## Toolchain — Deno-first, Node as build target

Day‑to‑day development is driven with Deno 2 (2.9 or newer). Dependencies are
managed with **pnpm** (`nodeModulesDir: manual` — Deno resolves the pnpm
`node_modules`).

````sh
deno task check   # deno check src/mod.ts, src/migrate.ts, src/cli/main.ts, tests/type-tests.ts
deno task check:docs  # type-check every ```ts snippet in docs/ (docs/check.ts)
deno task check:docs --run  # …and run them against the seeded blog (needs Postgres)
deno task test    # runtime + e2e tests (deno test; needs Postgres, see below)
deno task test:coverage  # same + enforce 100% line/branch on src/cli, src/runtime
deno task test:workers   # the client under workerd (tests/workers; no Postgres)
pnpm test         # the same suite on Node (node --test over the .ts sources)
bun test --timeout 120000 tests/unit/  # the unit suite on Bun (CI's timeout)
deno task bench   # benchmarks (timing); deno task bench:sizes for the byte report
deno task bench:types  # type-layer cost in instantiations; gates on ceilings
deno fmt          # format
deno lint         # lint
pnpm run build    # tsc → dist/ (the Node artifact; also runs on git install)
````

Node compatibility rules:

- Source is Deno‑style TS (`.ts` import extensions). `tsc` with
  `rewriteRelativeImportExtensions` compiles it for Node — **never** import
  without an extension, and never import `dist/`.
- Runtime‑specific APIs (`Deno.*`, `process.*`) live **only** in `src/runtime/`;
  everything else stays runtime‑agnostic.
- Source is **erasable-syntax-only** (no `enum`, `namespace`, or constructor
  parameter properties) so Node's type stripping runs it unbuilt; tsc pins this
  with `erasableSyntaxOnly`.
- After touching runtime code, verify both sides: `deno task check` **and**
  `pnpm run build` must pass; `pnpm test` runs the suite on Node.

### The verification loop for the type layer

`src/types/`, `tests/models.ts`, `tests/type-tests.ts` type‑check clean. That is
the invariant. `tests/type-tests.ts` is the **permanent regression suite**:
type‑level assertions (`Expect`/`Eq` + `@ts-expect-error`) pinning every
verified behavior — an unused `@ts-expect-error` fails the check, so green
proves both accepted and rejected directions.

Type claims are verified empirically: write a throwaway probe file, run
`deno check` on it, read the result — never assert type behavior from reading
alone. Fold anything worth keeping into `type-tests.ts`; delete the probe.

## Layout

````
src/
  mod.ts        public entry — re-exports types + createClient
  types/        the type layer; mod.ts is its barrel
  client/       runtime client: mod (createClient), schema (metadata intake),
                context/where/compile/agg (the read compiler), decode,
                cache (statement cache), query-promise, model-client, errors
                (typed classes + SQLSTATE mapping), execute (the statement
                runner: timing, hook, error mapping), metrics ($metrics counters)
  cli/          main.ts, config.ts, introspect.ts, pull/emit/relations/
                naming/cache, extract.ts + generate.ts, subscription.ts,
                metadata.ts (the artifact as a value), seed.ts,
                migrate/ (mod = commands, split = statement splitter, ledger)
  runtime/      env/args/exit adapters — the only runtime-specific code
specs/          per-feature contracts; README.md = roadmap + reading guide
docs/           user guides (README.md = index; agents.md = the map for
                an app's coding agent), shipped in the package; a large guide
                is a directory of parts (≤ 12 KB each, README.md lists them).
                check.ts concatenates each guide's ```ts blocks into a probe
                against examples/blog's schema and `deno check`s it — a guide
                cannot drift from the types; rejected shapes carry
                `// @ts-expect-error`
examples/blog/  a consumer project installed from GitHub (own pnpm workspace,
                own deno.json); CI runs its script on Node, Deno and Bun, and
                `cosmo seed` over its src/seed.ts
plans/          implementation-state.md (where things stand), backlog.md (open
                items), history/ (landed backlog items, the dated journal,
                the M1–M12 plan)
bench/          the benchmark suite: what every performance claim in the specs
                actually measures (README.md maps group → claim). Reuses the
                unit fixture; Deno-only; only types.ts (instantiation
                ceilings on a generated schema) gates
tests/          models.ts + type-tests.ts (type suite), unit/ (compiler SQL
                pins + matcher/footprint suites; no Postgres — fragments render
                through the driver's own serializer), integration/ (e2e:
                fixture.sql + in-process CLI harness), workers/ (the workerd
                smoke test; its own pnpm workspace for wrangler), runtime.ts
                (the test/step shim over Deno.test and node:test),
                coverage_gate.ts, smoke/ (the CLI smoke over a committed
                project: os-smoke.yml on macOS and Windows, ci.yml on Linux)
````

### The e2e suite and its Postgres

`tests/integration/` drives the CLI in-process (`util.ts#runCli` calls `main()`,
so coverage sees every line) against a real Postgres with PostGIS — any major
from 13 (the supported floor); CI runs 18 on every push, the one with the extra
publication rule (backlog B82), so gate on 18 before a merge. `pg-matrix.yml`
runs 13–17 weekly, on release tags and on pushes touching the version-sensitive
files (B83); `.github/start-postgres.sh <tag>` starts any major the way CI does
(`PG_NAME` / `PG_PORT` to run it beside the local container). It defaults to
`postgres://postgres:postgres@127.0.0.1:5432/postgres`; override with
`COSMO_TEST_ADMIN_URL`. Scratch databases `cosmo_e2e_*` are created and dropped
per test file. `deno task test:coverage` runs the suite under `deno coverage`
and fails on any uncovered line or branch in `src/cli/`, `src/runtime/` and
`src/client/`; sanctioned exceptions are `deno-coverage-ignore` ranges in the
sources, each with a reason.

The suite is runtime-agnostic: tests register through `tests/runtime.ts` (`test`
/ `t.step`, backed by `Deno.test` on Deno and `node:test` on Node) and use
`node:` builtins (`fs`, `process`, `child_process`) for files, env and
subprocesses — never `Deno.*` directly (`coverage_gate.ts`, a Deno-only tool, is
the exception). `pnpm test` runs the same files under `node --test`, one file at
a time; coverage is measured on the Deno run only.

## Map of `src/types/`

Six modules behind the `mod.ts` barrel; import from the barrel. Dependency order
top→bottom:

| Module         | Contents                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `core.ts`      | tag markers, scalars, taggers, relations, key selectors (`ScalarKey`/`RelationKey`/…), **`Unwrap`/`UnwrapModel`**, `*Part` picks |
| `operators.ts` | `String`/`Number`/`Date`/**`Json` (shape‑driven)**/`ScalarList` field operators                                                  |
| `inputs.ts`    | `Select`/`Include`, `Where`/logical, `OrderBy*`, `Create`/`UpdatePayload`                                                        |
| `query.ts`     | `QueryCommon`, `Find*`/`Count`/`Aggregate`/`GroupBy`/`Create`/`Update`/`Delete` shapes                                           |
| `results.ts`   | `SelectResult`/`IncludeResult`/`Result`, aggregate/group‑by results, `Subscription`/`PaginatedResult`                            |
| `client.ts`    | `ModelsCombined`, `ModelClient`, `BaseClient`, `Client`                                                                          |

`inputs` ↔ `query` is a type‑only import cycle (fine for the compiler); keep
those imports `import type`.

Core mental model:

- **Columns are branded intersections** — `Numeric<number>` is
  `number & { __numeric: true }`. Tags carry column semantics through the type
  system.
- **Key selectors + `Unwrap` do all the work**: selectors partition a model's
  keys by tag; `Unwrap` strips tags back to the plain type. Almost every
  downstream type is selector + `Unwrap` + a mapped type.
- **`Models` registers each model three ways** (`base`/`unwrapped`/
  `withRelations`); the client consumes `withRelations`; the other two are
  reserved for the runtime/codegen.

## How work lands here

**One item at a time, from the main checkout.** Take a backlog item or a
milestone, branch in the main checkout (`git switch -c <branch>`), gate it,
merge `--no-ff`, delete the branch. Worktrees are only for genuinely parallel
work, and parallel work is the exception: every agent shares the one
`cosmo-postgis` container and the e2e suite's `cosmo_e2e_*` scratch names are
deterministic, so two gate runs at once collide and both fail in ways that look
like real breakage. The Deno and Node suites share those names too — run them
one after the other, never together.

The gate before a merge is the toolchain list above: `deno task check`,
`test:coverage` (the coverage gate is part of it), `pnpm test`, `deno lint`,
`deno fmt`, `pnpm run build`, plus `check:docs` and `bench:types` when the
change can move them. Record what a landed item did in its `plans/backlog.md`
entry, then move the entry to `plans/history/backlog-landed.md` (the backlog's
header says how), and update `plans/implementation-state.md` if the status, what
is in flight or what is next changed — the commit message carries the reasoning,
the archive carries the record.

## Conventions

- Type layer stays type‑only: `export type` / `import type`, no runtime code.
- Formatting: 2‑space indent, single quotes, semicolons (`deno fmt`).
- Prefer `unknown`/constrained defaults over `any`; leave a note if a genuine
  `any` is required in an `infer` position.
- **Verify, don't assume** — every type claim gets a `deno check` probe; runtime
  claims get a test in `tests/`.
- The postgres driver is our fork (`github:ibrahimthecosmic/postgres`, local
  checkout at `../postgres`) — transaction events via
  `sql.subscribe('transaction')`; per‑row subscribe events are disabled.
