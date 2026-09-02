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
4. `specs/` — per‑feature contracts (`specs/README.md` is the roadmap).

Milestone status, cross-session decisions, and environment bootstrap live in
**`plans/implementation-state.md`** — read it before starting milestone work,
and update it at every milestone close.

Not published to npm — installed from GitHub. Node consumers get `dist/` from
the `prepare` build; Deno consumes the TS source directly.

## Toolchain — Deno-first, Node as build target

Day‑to‑day development is driven with Deno 2 (2.9 or newer). Dependencies are
managed with **pnpm** (`nodeModulesDir: manual` — Deno resolves the pnpm
`node_modules`).

```sh
deno task check   # deno check src/mod.ts, src/cli/main.ts, tests/type-tests.ts
deno task test    # runtime + e2e tests (deno test; needs Postgres, see below)
deno task test:coverage  # same + enforce 100% line/branch on src/cli, src/runtime
deno fmt          # format
deno lint         # lint
pnpm run build    # tsc → dist/ (the Node artifact; also runs on git install)
```

Node compatibility rules:

- Source is Deno‑style TS (`.ts` import extensions). `tsc` with
  `rewriteRelativeImportExtensions` compiles it for Node — **never** import
  without an extension, and never import `dist/`.
- Runtime‑specific APIs (`Deno.*`, `process.*`) live **only** in `src/runtime/`;
  everything else stays runtime‑agnostic.
- After touching runtime code, verify both sides: `deno task check` **and**
  `pnpm run build` must pass.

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

```
src/
  mod.ts        public entry — re-exports types + createClient
  types/        the type layer; mod.ts is its barrel
  client/       runtime client: mod (createClient), schema (metadata intake),
                context/where/compile/agg (the read compiler), decode,
                cache (statement cache), query-promise, model-client, errors
  cli/          main.ts, config.ts, introspect.ts, pull/emit/relations/
                naming/cache, extract.ts + generate.ts, subscription.ts
  runtime/      env/args/exit adapters — the only runtime-specific code
specs/          per-feature contracts; README.md = roadmap + reading guide
tests/          models.ts + type-tests.ts (type suite), unit/ (compiler SQL
                pins + matcher/footprint suites; no Postgres — fragments render
                through the driver's own serializer), integration/ (e2e:
                fixture.sql + in-process CLI harness), coverage_gate.ts
```

### The e2e suite and its Postgres

`tests/integration/` drives the CLI in-process (`util.ts#runCli` calls `main()`,
so coverage sees every line) against a real Postgres with PostGIS. It defaults
to `postgres://postgres:postgres@127.0.0.1:5432/postgres`; override with
`COSMO_TEST_ADMIN_URL`. Scratch databases `cosmo_e2e_*` are created and dropped
per test file. `deno task test:coverage` runs the suite under `deno coverage`
and fails on any uncovered line or branch in `src/cli/`, `src/runtime/` and
`src/client/`; sanctioned exceptions are `deno-coverage-ignore` ranges in the
sources, each with a reason.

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
