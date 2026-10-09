# Contributing

cosmo is maintained by one person. A change is welcome when it passes the gate
below and comes with the test that would have caught what it fixes.

## Before writing code

Open an issue first for anything beyond a small fix: a new feature, a changed
behaviour, a new dependency. The known gaps and ideas, each with its candidate
fix, are in [`plans/backlog.md`](plans/backlog.md); the per-feature contracts
are in [`specs/`](specs/README.md). A change that moves a contract changes its
spec in the same pull request.

## Setting up

- Deno ≥ 2.9, Node ≥ 26, and pnpm (the version in `package.json`'s
  `packageManager`); then `pnpm install`.
- A Postgres from 13 up with PostGIS, pgvector and `wal_level=logical`.
  `.github/start-postgres.sh 18-3.6` starts one in Docker the way CI does. The
  tests read `COSMO_TEST_ADMIN_URL` (default
  `postgres://postgres:postgres@127.0.0.1:5432/postgres`) and create and drop
  their own `cosmo_e2e_*` databases.

## The gate

[`CLAUDE.md`](CLAUDE.md) is the working guide (its name is historical: it is for
people too). A pull request passes what it lists before review:

```sh
deno task check          # type-check the sources, the CLI and the type suite
deno task test:coverage  # the suite on Deno, 100% line and branch coverage
pnpm test                # the same suite on Node
deno lint && deno fmt --check
pnpm run build           # the Node artifact
deno task check:docs     # every guide snippet type-checks
deno task bench:types    # the type layer's cost stays under its ceilings
```

Run the Deno and Node suites one after the other, never side by side: they share
the scratch database names.

- **The type layer** (`src/types/`) changes only with a probe → fix → pin loop:
  verify the behaviour with `deno check` on a throwaway file, then pin it in
  `tests/type-tests.ts`, accepted and rejected directions both.
- **Runtime-specific APIs** (`Deno.*`, `process.*`) live only in `src/runtime/`;
  source is erasable-syntax-only TypeScript with `.ts` import extensions.
- **A user-visible change** gets a line under `Unreleased` in
  [`CHANGELOG.md`](CHANGELOG.md), and a guide snippet when it adds API.

## License

cosmo is under the [Apache License 2.0](LICENSE). A contribution is accepted
under the same license, as its section 5 says; snippets in `docs/` and
everything under `examples/` are under 0BSD.
