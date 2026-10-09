# Errors

Every failure cosmo raises on purpose is a `CosmoError`. The database failures
an application is expected to handle — a duplicate value, a foreign key to a
missing row, a serialization failure under `serializable` — arrive as typed
subclasses that name the model and properties involved, with the driver's error
kept as `cause`. A lost connection is a `ConnectionError` that names the query.
Everything else the driver raises (a syntax error in `$execute`, a privilege
problem) passes through untouched. The contract is
[`specs/errors.md`](../specs/errors.md); the snippets run against
[`examples/blog/`](../examples/blog/).

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
  },
);
```

## The classes

```
CosmoError
├── NotFoundError              a singular mutation, or a `connect`, matched no row
├── SchemaMismatchError        `$verify()` found the database and the artifact disagreeing
├── QueryTimeoutError          a statement outlived `queryTimeout` and was cancelled
├── BytesChangedError          a `LazyBytes` handle's row changed since the read
└── DatabaseError              a driver error cosmo mapped; `code` is the SQLSTATE
    ├── UniqueViolationError   23505
    ├── ForeignKeyError        23503, or 23001 for an `ON DELETE RESTRICT` key
    ├── NotNullViolationError  23502
    ├── CheckViolationError    23514
    ├── ExclusionViolationError 23P01
    ├── ConcurrencyError       40001 serialization failure, 40P01 deadlock
    ├── QueryCancelledError    57014: the server stopped the statement
    ├── LockTimeoutError       55P03: a lock wait gave up
    ├── ReadOnlyError          25006: a write reached a read-only server
    ├── ConnectionError        the connection failed: ECONNREFUSED, CONNECTION_CLOSED, …
    ├── SchemaDriftError       42703 / 42P01 / a changed type: the artifact and the DB disagree
    ├── ViewNotPopulatedError  55000: a materialized view never refreshed
    └── DataError              class 22: a value Postgres rejected
```

Catch at whichever level fits: `instanceof DatabaseError` for "the database said
no", a specific class to react to one kind of failure, `CosmoError` for anything
cosmo raised.

## Reacting to a duplicate

`UniqueViolationError` names the model, the database columns, the properties
they map to, and the unique group the model declared for them. The message is
already worded in model terms.

```ts
import { UniqueViolationError } from 'cosmo';

try {
  await client.author.create({
    data: { email: 'ada@example.blog', name: 'Ada' },
  });
} catch (error) {
  if (error instanceof UniqueViolationError) {
    error.model; // 'author'
    error.props; // ['email']
    error.group; // 'email' — the Unique<> group label
    error.primaryKey; // false
    error.constraint; // 'authors_email_key'
    error.code; // '23505'
    error.message; // 'cosmo: author.email must be unique (constraint authors_email_key)'
    error.cause; // the driver's PostgresError, untouched
  } else {
    throw error;
  }
}
```

Compound groups resolve the same way: `props` lists every property of the group
and `group` is the label from `Unique<T, 'label'>`. A violation of the primary
key sets `primaryKey: true` and leaves `group` undefined.

## Foreign keys, in both directions

The server names the **child** table (the one carrying the constraint) whether a
write pointed at a missing parent or a delete left children behind. `kind` says
which happened:

```ts
import { ForeignKeyError } from 'cosmo';

try {
  await client.post.create({
    data: { authorId: 999, slug: 'orphan', title: 'x', body: 'y' },
  });
} catch (error) {
  if (error instanceof ForeignKeyError) {
    error.kind; // 'missing' — the parent row does not exist
    error.model; // 'post'
    error.props; // ['authorId']
    error.relation; // 'Author' — the belongsTo over those props
  }
}

try {
  await client.author.delete({ where: { id: 1 } });
} catch (error) {
  if (error instanceof ForeignKeyError && error.kind === 'referenced') {
    error.model; // the child model still pointing at the row ('post' or 'comment')
    error.columns; // the parent's key columns, ['id']
    error.props; // [] — those columns are not the child's properties
    error.relation; // the child's belongsTo onto the parent, when unambiguous
  }
}
```

## Not found

`update`, `delete`, `upsert`'s update branch and `restore` throw `NotFoundError`
when their selector matches no row (or the row is hidden by soft-delete
visibility). A `connect` to a missing target throws the same class with
`verb: 'connect'`.

```ts
import { NotFoundError } from 'cosmo';

try {
  await client.post.update({ where: { id: 404 }, data: { tags: ['gone'] } });
} catch (error) {
  if (error instanceof NotFoundError) {
    error.model; // 'post'
    error.verb; // 'update'
  }
}
```

## Retrying a concurrency failure

A serialization failure or a deadlock is raised wherever Postgres detects it,
including at `COMMIT`. Both surface as `ConcurrencyError`, whose `retryable` is
always `true` — the transaction can be run again as is.

```ts
import { ConcurrencyError } from 'cosmo';

async function withRetry<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1;; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof ConcurrencyError) || attempt === attempts) {
        throw error;
      }
    }
  }
}

const moved = await withRetry(() =>
  client.$transaction(async (tx) => {
    const author = await tx.author.findOne({ where: { id: 1 } });
    return tx.post.updateMany({
      where: { authorId: author!.id },
      data: { tags: { push: 'reviewed' } },
    });
  }, { isolationLevel: 'serializable' })
);
moved;
```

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
below 1; see [Deploying](deployment.md#server-settings)), and a schema-qualified
type the artifact casts to that the database does not have.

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
- the [query hook](observability.md#the-query-hook)'s `params` are the
  statement's values.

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

## When the connection fails

A statement whose connection failed — the server refused it or went away, DNS
found nothing, the pool was ended by `$disconnect` — rejects with a
`ConnectionError`. `code` is what the driver reported (`ECONNREFUSED`,
`CONNECTION_CLOSED`, `CONNECTION_ENDED`, `57P01`, …), `cause` is the driver's
error, and the message names the query:
`cosmo: post.findMany: the connection
failed — connect ECONNREFUSED 127.0.0.1:5432 (ECONNREFUSED)`.
Its stack names the code that awaited the query, which the driver's socket error
never did, so an error tracker groups an outage by where it hurt.

The server closing a session counts too: `57P05` (`idle_session_timeout`) and
`25P03` (`idle_in_transaction_session_timeout`) are `ConnectionError`s, and a
replica that sends one is marked down. A statement answered `57P05` was written
to a session the server had already ended — a process frozen past the timeout (a
laptop's sleep, a serverless thaw) — so it never ran, and the driver sends it
again once on a fresh connection; outside a transaction you never see that one.

A server that refuses the connection itself is one too: too many connections
(`53300`, a role's `CONNECTION LIMIT`, `max_connections`, a pooler's cap), no
such database (`3D000`), a refused login (class `28`, `28P01` for a wrong
password), no `CONNECT` privilege (`42501`) — any `FATAL` the server answers a
new connection with. `code` is the SQLSTATE, the message reads
`cosmo: post.findMany: the server refused the connection — too many connections for role "app" (SQLSTATE 53300)`,
and `retryable` is `false`: nothing ran, so the class alone says the connect
failed. Back off and retry a `53300`; the others repeat until someone fixes the
configuration. The CLI exits 3 on the same set.

Whether a write that lost its connection committed is unknown, so outside a
transaction a `ConnectionError` is not `retryable`. Inside one whose `COMMIT`
was never sent it is: the server rolled the transaction back, for certain, and
`retryable` is `true` — `$transaction`'s `retry` runs the callback again. A loss
during `COMMIT` stays `retryable: false`. A statement still running in the
callback after the server ended the transaction is told so: its query
`lost its connection (57P01) — the transaction rolled back`.

## What passes through

- Anything raised by `$execute`: it is the driver's tagged template, cosmo never
  sees its statements — including its `42703`s, whose identifiers are yours.
- SQLSTATE classes not listed above — `42501` a permission the role lacks on a
  table, `42601` syntax in the statement's text. A `42601` / `42622` with no
  position in the statement came from a value's input function — a bad `ltree`,
  `lquery`, `hstore` or `tsquery` from a request — and is a `DataError`, like
  every other bad value.

Those keep the driver's shape: `error.code` is the SQLSTATE or the driver's
string code, `error.name` is `PostgresError` for server errors. One raised by a
cosmo query — a trigger's `RAISE EXCEPTION`, a permission the role lacks — also
carries `model` and `verb`, naming the query, and its stack ends in the code
that awaited it rather than in the driver's socket handler.

## Queries cosmo refuses itself

Not every `CosmoError` comes from the database. A `CosmoError` raised as the
base class carries a `reason`, and `'invalid-query'` means cosmo read the query,
found a shape it could not compile — or could compile into SQL that answers a
different question than the one asked — and refused before sending anything.

The line is drawn at the **shape** of the query object, not at its values. A
value too long for the column, a number out of range, a foreign key to a missing
row: those go to Postgres, which reports them with a code and a detail, and they
arrive as the classes above. A shape cosmo's own compilation depends on is
cosmo's to check, because compiling it is what breaks.

```ts
// @ts-expect-error — and at runtime: `cosmo: post.findMany: expected an
// options object, got null`
await client.post.findMany(null);

// A misspelled option used to be ignored, which made this a full-table read
// wearing a typo. The message offers the near miss.
// @ts-expect-error
await client.post.findMany({ wher: { id: 1 } });

// A selection value is `true`, `false` or an argument object — `5` used to
// select the column as `true` would.
// @ts-expect-error
await client.post.findMany({ select: { id: 5 } });

// `in` takes a list — this died inside cosmo as `values.map is not a
// function`.
// @ts-expect-error
await client.post.findMany({ where: { id: { in: 1 } } });
```

The ones worth knowing about are the shapes that were **silently wrong** rather
than loud, because nothing in your logs would have shown them:

```ts
// `where` is required on the bulk verbs. This compiled exactly like
// `where: {}` and rewrote every row.
// @ts-expect-error
await client.post.updateMany({ data: { slug: 'x' } });

// Spell it out to mean every row.
await client.post.updateMany({ where: {}, data: { tags: [] } });

// An update op object with no op compiled to `set col = col` and reported
// success — a write that wrote nothing.
await client.post.update({ where: { id: 1 }, data: { authorId: {} } })
  .catch(() => {});

// A bare element on a list column, where the list was meant.
await client.post.update({
  where: { id: 1 },
  // @ts-expect-error
  data: { tags: 'news' },
}).catch(() => {});

// A relation with no op in it did nothing, and reported success.
await client.author.update({ where: { id: 1 }, data: { Posts: {} } })
  .catch(() => {});

// Prisma's connect. cosmo's takes `{ where }`, so this died inside cosmo as
// a TypeError; the message now gives the cosmo spelling.
await client.post.update({
  where: { id: 1 },
  // @ts-expect-error
  data: { Author: { connect: { id: 1 } } },
}).catch(() => {});
```

A `groupBy` that orders by a column it did not group by is refused by both: the
type layer flags the key, and a query that arrives untyped meets the runtime
check. SQL answers it with a bare `42803` naming the column and nothing about
`by`; cosmo says which clause and which list:

```ts
// cosmo: post: `orderBy.slug` is not one of the grouped columns (authorId) —
// a groupBy reads a plain column only where it is grouped, everything else
// through an aggregate block
await client.post.groupBy({
  by: ['authorId'],
  _count: true,
  // @ts-expect-error
  orderBy: { slug: 'asc' },
}).catch(() => {});
```

Every one of these names the model, the path in the query object as you wrote it
(`include.Comments.where.body.contains`), and what arrived. None of them is a
`DatabaseError`: nothing failed in the database, so `code` is undefined.
[`specs/errors.md`](../specs/errors.md) "Input the database never sees" has the
full list of what is checked and what is passed through.

## Telling refusals apart

The message text is for people and changes between releases. A program reads
`reason` instead, which every `CosmoError` raised as the base class carries. It
comes from a short, closed set:

| `reason`             | What cosmo refused                                                                     |
| -------------------- | -------------------------------------------------------------------------------------- |
| `'invalid-query'`    | a query, payload or argument: an unknown option or column, a wrong value, a bad shape  |
| `'tenant-scope'`     | a tenant scope refused the call: another tenant's value or reference, the root client  |
| `'invalid-option'`   | `createClient`'s options, a cache or relay setting, `customFrom`, a `scalars` codec    |
| `'invalid-metadata'` | the metadata artifact: a format this cosmo does not read, a hole, a dangling reference |
| `'invalid-state'`    | a call at the wrong time: an ended transaction, a destroyed subscription               |
| `'server-setup'`     | the server lacks what a feature needs: logical decoding, a privilege, a publication    |
| `'unexpected-value'` | a value received in the wrong shape: from the database, or from a custom resolver      |
| `'limit'`            | a protocol or safety limit: too many bind parameters, too many relation values         |
| `'live-stream'`      | the live-query stream, replication or relay, failed or was lost                        |
| `'result-too-large'` | a result past jsonb's 256 MB cap: an include, or a live query's whole result           |
| `'internal'`         | cosmo's own invariant broke: a bug to report                                           |

A subclass (`NotFoundError`, `DatabaseError`, …) is its own answer, and its
`reason` is undefined.

```ts
import { CosmoError } from 'cosmo';

try {
  await client.post.findMany({ where: { id: 1 } });
} catch (error) {
  if (error instanceof CosmoError && error.reason === 'invalid-query') {
    // a bug in the caller, not an outage: report it, do not retry
  }
  throw error;
}
```

## Constructing errors in tests

The constructors are public: a test that stands in for cosmo constructs the
class the code under test catches. Each takes one options object, and the
message is derived when you leave it out. A `DatabaseError` subclass with a
SQLSTATE of its own defaults `code`, and `cause` is undefined unless you give it
one, since there is no driver error behind a test double:

```ts
const missing = new NotFoundError({ model: 'post', verb: 'update' });
missing.message; // 'cosmo: post.update matched no row'

const duplicate = new UniqueViolationError({
  model: 'author',
  props: ['email'],
  group: 'email',
});
duplicate.code; // '23505'

const deadlock = new ConcurrencyError({ code: '40P01' });
deadlock.retryable; // true
```

## The client's own options

`createClient` reads its options the same way, before it opens a pool or walks
the artifact. A misspelled knob is the same failure as a misspelled query
option, one layer out — it reads as configured and is not:

```ts
createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  defaultLang: 'en',
  // @ts-expect-error — and at runtime: `cosmo: createClient: unknown option
  // 'subscribe.throtle' (did you mean 'subscribe.throttle'?)`
  subscribe: { throtle: 50 },
});
```

`connection` and `metadata` are required, every key set is closed at every
depth, and a value that arms a timer or bounds a cache has to be a number in
range: `subscribe: { throttle: -1 }` was accepted, and the live path then ran
its refresh window on a negative timer.

Two names the driver writes into its own commands are held to what those
commands can read. A connection URL is `postgres://` or `postgresql://` — the
driver ignores the scheme, so a `mysql://` URL used to be dialled as Postgres
and fail as a DNS lookup — and one the driver can parse: a malformed port or a
bad `%` escape made it throw with the whole URL in the message. The refusal says
where the string sits without repeating it, because it carries the password. A
`postgres()` instance must come from cosmo's driver fork; one built from the
upstream package is refused by name
([deployment](deployment.md#behind-a-pooler)). The publication name
(`subscribe.publication`, or the one `cosmo generate` recorded) is lowercase
letters, digits and underscores: the replication stream reads it unquoted, so a
`MyPub` that every other statement quoted streamed nothing at all
([`specs/subscriptions.md`](../specs/subscriptions.md) "The publication name").
`$transaction` checks its arguments the same way before it takes a connection
([`specs/transactions.md`](../specs/transactions.md) "Intake").

The artifact is checked on the way in too, with `cosmo: invalid metadata — …`.
It is generated, but it is also hand-edited, copied between projects and
version-skewed, and the client reads it without asking again: a `decode` family
this library does not know decoded that column as text and said nothing, a
`primaryKey` naming a column the artifact does not declare left cursor
pagination and every unique selector pointing at nothing, and two models on one
table made the model an error resolves to depend on declaration order. The rule
is in [`specs/metadata.md`](../specs/metadata.md) "Runtime intake"; the fix is
always `cosmo generate`.

## Columns and properties

Postgres sends the constraint's name but not its columns; cosmo reads them from
the error's `detail` line (`Key (author_id, title)=(…) already exists.`) and
maps them to properties through the metadata. Under a non-English `lc_messages`
that line is translated and the parse yields nothing: `columns` and `props` are
then empty, and `constraint`, `table` and `model` still identify the failure.
Column-to-property mapping needs every column to resolve before a unique group,
the primary key or a relation is named — a constraint over a column the model
does not declare reports the columns and nothing narrower.

```ts
await client.$disconnect();
```
