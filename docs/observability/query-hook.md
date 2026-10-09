# Observability: The query hook

Part of [Observability](README.md).

## The query hook

`createClient({ onQuery })` is called once per statement cosmo dispatches, after
it settles, with the model, the verb, the SQL text and parameters, the duration,
the row count and — when it failed — the same typed error the caller receives
([errors](../errors/README.md)).

```ts
import process from 'node:process';
import { createClient, type QueryEvent } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const slow: QueryEvent[] = [];

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    onQuery(event) {
      if (event.error !== undefined) {
        // The message and code, not the error object: see "What the events
        // carry" below.
        const { name, message } = event.error;
        const code = (event.error as { code?: string }).code;
        console.error(`${event.model}.${event.verb} failed: ${name} ${code}`);
        void message; // row values can appear here too — log it with care
      } else if (event.durationMs > 200) {
        slow.push(event);
      }
    },
  },
);
```

| Field        | Meaning                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| `model`      | Model key (`post`).                                                                                     |
| `verb`       | The method that ran the statement: `findMany`, `create`, `updateMany`, `$translations`, `$refresh`, …   |
| `label`      | The query's `label` ([below](#tracing-a-statement-to-its-code)); `undefined` when it has none.          |
| `live`       | `true` when the statement refreshed a live query (initial run, window refresh, `reload()`, navigation). |
| `sql`        | Statement text as dispatched, with `$n` parameters.                                                     |
| `params`     | Parameter values in `$n` order.                                                                         |
| `durationMs` | Time on the connection: from when the statement started running to when it settled.                     |
| `queuedMs`   | Time before that: waiting for a pool connection, or behind another statement on the same connection.    |
| `rows`       | Rows the statement returned; `undefined` when it failed.                                                |
| `error`      | The error the caller receives, already mapped to its class; `undefined` on success.                     |

### What the events carry

`params` are the statement's values — the rows a write sends, the value a filter
compares against — so an event is user data, and 6 of 7 failing events carry the
failing value in `params`. Errors carry values too (see
[errors](../errors/asking-first.md#what-errors-contain)): logging `event` or
`event.error` whole, or `JSON.stringify`-ing it, writes a customer's email or a
password hash into your logs. Log `model`, `verb`, `durationMs`, `error.name`
and `error.code`; add `sql` (it holds `$n` placeholders, never values) when you
need the statement.

What is **not** reported: `$execute` (it is the driver's tagged template),
`BEGIN`/`COMMIT`/`SAVEPOINT`, the replication commands, and connection setup.
The driver's `debug` option remains the wire-level view of every statement on
the pool.

A `MutationStream` reports its matched-keys read as `findMany` and each row
statement under the bulk verb the caller invoked. A shared live refresh reports
one event, on the model and read verb of the member that led it.

An exception thrown by the hook propagates to the caller of the query. A broken
hook is a bug; hiding it in the one place meant to make things visible would be
worse.

## Tracing a statement to its code

At 3am the slow statement is a row in `pg_stat_activity`, and the first question
is which code sent it. Two things answer it.

**`application_name`.** Every session a pool cosmo opens from a URL names itself
`cosmo` (it used to read `postgres.js`, like every other client of the driver).
Name each service instead with the URL — `?application_name=api-web` — or
`PGAPPNAME`; both win over the default. A `postgres()` instance you pass in
keeps its own.

**`label`.** Every verb takes a `label`: the statement carries it as a leading
comment, and the hook event as `label`. Postgres keeps the comment in the text
`pg_stat_activity` and the slow-query log show; `pg_stat_statements` groups by
the statement without it, and shows the text of the first one it saw.

```ts
await client.post.findMany({
  where: { publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
  pageSize: 20,
  label: 'home.feed',
});
// /* home.feed */ select "t0"."id" as "id", … from "public"."posts" as "t0" …
```

A label names a call site, not a request: each one is its own statement text,
prepared on its own, so a request id or a user id there would prepare a
statement per request. It is 1–128 printable ASCII characters without `*` (the
comment cannot be ended from inside it); anything else is refused before the
query runs. A live query's refreshes carry the label it subscribed with.

**Explaining it.** The hook event's `sql` and `params` are the statement as it
ran, so the plan is one call away. `EXPLAIN ANALYZE` runs the statement: point
it at a read, or wrap a write in a transaction you roll back.

```ts
const explained = createClient<
  Models,
  { langs: 'en' | 'bn'; defaultLang: 'en' }
>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    onQuery(event) {
      if (event.durationMs < 500 || event.error !== undefined) return;
      void explained.$execute
        .unsafe(
          `explain (analyze, buffers, format text) ${event.sql}`,
          event.params as never[],
        )
        .then((plan) =>
          console.warn(
            `${
              event.label ?? `${event.model}.${event.verb}`
            }: ${event.durationMs} ms\n` +
              plan.map((line) => line['QUERY PLAN']).join('\n'),
          )
        );
    },
  },
);
await explained.$disconnect();
```

What to look for in the plan: a `Seq Scan` over a large table with a `Filter`
that removes most of its rows (an index is missing, or the predicate cannot use
one — [querying](../querying/README.md) says which spellings an index serves), a
`Sort` over every matching row ahead of a `Limit` (no index in the order's
columns and directions), and `loops=` in the thousands on a lateral (an include
running per row of a set larger than the page).
