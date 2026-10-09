# Errors: Queries cosmo refuses itself

Part of [Errors](README.md).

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
[`specs/errors.md`](../../specs/errors.md) "Input the database never sees" has
the full list of what is checked and what is passed through.
