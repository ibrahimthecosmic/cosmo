# Errors: The classes

Part of [Errors](README.md).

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
