# Errors: The client's own options

Part of [Errors](README.md).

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
([deployment](../deployment/poolers.md#behind-a-pooler)). The publication name
(`subscribe.publication`, or the one `cosmo generate` recorded) is lowercase
letters, digits and underscores: the replication stream reads it unquoted, so a
`MyPub` that every other statement quoted streamed nothing at all
([`specs/subscriptions.md`](../../specs/subscriptions.md) "The publication
name"). `$transaction` checks its arguments the same way before it takes a
connection ([`specs/transactions.md`](../../specs/transactions.md) "Intake").

The artifact is checked on the way in too, with `cosmo: invalid metadata — …`.
It is generated, but it is also hand-edited, copied between projects and
version-skewed, and the client reads it without asking again: a `decode` family
this library does not know decoded that column as text and said nothing, a
`primaryKey` naming a column the artifact does not declare left cursor
pagination and every unique selector pointing at nothing, and two models on one
table made the model an error resolves to depend on declaration order. The rule
is in [`specs/metadata.md`](../../specs/metadata.md) "Runtime intake"; the fix
is always `cosmo generate`.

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
