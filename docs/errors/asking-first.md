# Errors: Asking first, instead of finding out

Part of [Errors](README.md).

## When the database moved on

A migration that drops or renames a column your models still declare leaves the
artifact and the database disagreeing, and Postgres reports it against a SQL
alias — `column t0.body does not exist` — which says nothing about your code.
Cosmo compiles every identifier in its statements from the artifact, so it maps
those two codes and names the model instead:

<!-- docs-check: skip -->

```ts
import { SchemaDriftError } from 'cosmo';

try {
  await client.comment.findMany({ where: { id: 1 } });
} catch (error) {
  if (error instanceof SchemaDriftError) {
    error.code; // '42703' (or '42P01' for a table)
    error.model; // 'comment'
    error.prop; // 'content'
    error.column; // 'content' — what the server named
    error.message;
    // cosmo: the database has no column "content" (the metadata artifact
    // declares comment.content) — the schema changed under this client;
    // re-run `cosmo pull` + `cosmo generate`
  }
}
```

A column whose **type** changed in place (`ALTER COLUMN … TYPE`) mostly keeps
working: reads and writes ride a compatible change. One cosmo's SQL cannot run
against — `qty int → text` under a `_sum` or an `increment` — fails `42883`
(`function sum(text) does not exist`) or `42804`. On such a failure cosmo reads
the model's column types from the catalog, and when one no longer has the
artifact's type the error is a `SchemaDriftError` naming it:
`ticket.number is
text in the database, integer in the metadata artifact`. When
none differs it is someone's bug, not drift, and the error passes through. The
read goes through a pool connection that is idle right now, so a pool fully held
by transactions never waits on itself; with none idle the error passes through
as it came.

The fix is in the message: `cosmo pull` then `cosmo generate`, and restart the
app on the new artifact. Deploy order is worth knowing here — an instance that
is still running on the old artifact keeps compiling the old column until it is
replaced, so a column a release drops is best dropped in the release _after_ the
one that stops reading it.

## Asking first, instead of finding out

That error arrives at whichever query happens to touch the moved column, which
may be minutes into a release. `client.$verify()` asks the question up front:
one `pg_catalog` statement that checks every table and column the artifact
declares, and every column's type, against the database this client is actually
connected to. A column under a nondeterministic collation that the artifact does
not record is reported too (`kind: 'collation'`): live queries would compare it
as plain text. So is a server setting cosmo cannot read under
(`kind: 'setting'`, `bytea_output` other than `hex` or `extra_float_digits`
below 1; see [Deploying](../deployment/server-settings.md#server-settings)), and
a schema-qualified type the artifact casts to that the database does not have.

```ts
import { SchemaMismatchError } from 'cosmo';

try {
  await client.$verify();
} catch (error) {
  if (error instanceof SchemaMismatchError) {
    for (const difference of error.differences) {
      difference.kind; // 'relation' | 'column' | 'type' | 'collation'
      difference.model; // 'comment'
      difference.prop; // 'content' (absent for a missing table)
      difference.message;
    }
    error.message;
    // cosmo: the database does not match the metadata artifact (2
    // differences) — re-run `cosmo pull` + `cosmo generate`, or start this
    // build against the schema it was generated from:
    //   - the database has no column "content" on public.comments (the
    //     artifact declares comment.content)
    //   - the database has no relation "public.page_views" (the artifact
    //     declares model pageView on it)
  }
}
```

It is a `CosmoError`, not a `DatabaseError`: no statement failed, so there is no
SQLSTATE to read and no driver error under `cause`. Every difference is on
`differences` — the check reports them all, rather than stopping at the first.

Awaiting it at boot, or from a readiness probe, is the point: a process that
started against the wrong schema says so before it serves anything. The same
check can be made a property of the client instead:

```ts
const checked = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    verifySchema: true,
  },
);
```

Then the check runs once at `createClient` and **every statement waits for it**
— the first query fails with the mismatch instead of the alias message, and so
does every query after it. It is off by default, and cosmo never turns it on by
reading an environment variable: it runs on Node, Deno, Bun and workerd, and the
last of those has no ambient environment to read — a default that depended on
one would fire in some deployments and not others.

Two things it deliberately does not do. Tables and columns your database has and
the artifact does not are not differences — the artifact is a view of the
schema, not an inventory of it. And a check that could not be made at all (the
database was unreachable, the catalog read was refused) is not drift: the gate
opens, and the query behind it reports whatever it meets on its own.

## What errors contain

An error describes the row that failed, and that row is your users' data.
Postgres puts values into its messages, and cosmo keeps them where Postgres put
them, because a value is often what a caller needs to react:

- a unique violation's `cause.detail` is
  `Key (email)=(ada@example.com) already
  exists.`;
- a check or not-null violation's `cause.detail` is
  `Failing row contains (56, ada@example.com, $2b$12$…)` — every column of the
  row, not only the constrained one;
- a `DataError` (a value Postgres could not take) carries the value in its
  `message`, and so in its `stack`;
- a refusal of a query's shape (`reason: 'invalid-query'`) echoes the value it
  refused — `expects an array, got "ada@example.com"` — up to 64 characters of a
  string, then `…` and the string's length;
- the [query hook](../observability/query-hook.md#the-query-hook)'s `params` are
  the statement's values.

So `console.error(error)`, `JSON.stringify(error)` and an error tracker that
serializes the whole object all copy those values into logs. Log what identifies
the failure — `error.name`, `error.code`, `error.model`, `error.constraint` —
and keep `message`, `cause` and `stack` for where user data may go:

```ts
try {
  await client.author.create({
    data: { email: 'ada@example.blog', name: 'Ada' },
  });
} catch (error) {
  if (error instanceof UniqueViolationError) {
    console.error('duplicate', error.model, error.code, error.constraint);
  } else throw error;
}
```
