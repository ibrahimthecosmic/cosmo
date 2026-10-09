# Tenant scopes: Writes

Part of [Tenant scopes](README.md).

## Writes

**Creates are stamped.** The scope's value is written into the tenant column of
every created row, nested creates included. A payload may still name the column,
so a row copied within the tenant writes back unchanged; a different value is
refused inside the statement, and nothing is written:

<!-- docs-check: no-run -->

```ts
await scoped.task.create({ data: { number: 4, title: 'Draft' } }); // stamped 7
// A different value: refused in the statement, nothing written —
// task.create: task.workspaceId is not the scope's tenant
await scoped.task.create({ data: { number: 5, title: 'x', workspaceId: 9 } });
```

The same check covers a tenant value that comes from somewhere the compile
cannot see, such as a nested create under a workspace created in the same
statement. Create a new tenant root with its first rows through `$unscoped`.

**References are checked like connects.** A foreign key written as a plain
column (`taskId`, `labelId`) names a row as surely as `connect` does, so a
scoped client checks it the same way. When the referenced model is tenant-scoped
and the row the value names belongs to another tenant, the statement raises and
writes nothing. This covers `create`, `createMany`, `update`, `updateMany`,
`upsert` and `onConflict` updates. A key that names no row at all is left to the
foreign key, so it fails as `ForeignKeyError`, as on any client:

<!-- docs-check: skip -->

```
cosmo: comment.create: comment.taskId names another tenant's task — a scoped client writes references into its own tenant only (connect looks the row up through the scope); nothing was written (specs/tenant-scopes.md)
```

The check is the client's. To make the database itself refuse a cross-tenant
reference, from `$execute` and other tools too, put the tenant column in the
foreign key:
`foreign key (workspace_id, task_id) references tasks
(workspace_id, id)`, with
a `unique (workspace_id, id)` on `tasks`. `cosmo generate` warns about each
tenant table whose foreign key into another tenant table leaves the column out:

<!-- docs-check: skip -->

```
cosmo generate: taskLabel.Label: the foreign key (label_id) → labels leaves out workspace_id, so the database accepts a reference to another tenant's label (a scoped client refuses one; $execute does not) — key it (workspace_id, label_id) → labels (workspace_id, id) (docs/tenancy.md)
```

Every write works over such a key. A join row's two keys share `workspace_id`,
so linking a task to a label writes it once, from the task, and checks the label
agrees. Connecting a comment to another task re-points `task_id` and leaves
`workspace_id` as it is. Through `$unscoped`, a link to another tenant's row is
refused inside the statement, and nothing is written:

<!-- docs-check: skip -->

```
cosmo: comment.update: comment.Task links a row of another tenant — the key carries the tenant column, so the link would move a row between tenants, which cosmo never does ($execute does it); nothing was written (specs/tenant-scopes.md)
```

**The tenant root's writes are the scope's own row.** `cosmo generate` records
the table the tenant columns reference by foreign key (`workspaces`) as the
tenant root. A scoped client reads every workspace, but it addresses `update`,
`delete`, `upsert`, the bulk verbs, `onConflict` updates and nested writes that
reach the root by `id = <the scope>`. Renaming another tenant's workspace is
then a `NotFoundError`, and deleting it, which would cascade to all of that
tenant's rows, is one too. A `create` addresses no row and is allowed. When the
tenant columns reference several tables, no root is recorded and `generate` says
so.

<!-- docs-check: no-run -->

```ts
await scoped.workspace.update({ where: { id: 7 }, data: { name: 'Acme' } });
// NotFoundError: workspace.update matched no row (… or another tenant's)
await scoped.workspace.delete({ where: { id: 9 } });
```

**The tenant column is never updated.** Rows do not move between tenants through
cosmo: an update payload has no tenant column, and a relation write whose key is
the tenant column (connecting a task to another workspace) is refused before
SQL. Do it with `$execute`.

<!-- docs-check: no-run -->

```ts
scoped.task.update({
  where: { id: 1 },
  // @ts-expect-error the tenant column is not updatable
  data: { workspaceId: 9 },
});
```

**Connects look through the scope.** `connect`, `set` and `connectOrCreate` find
their targets with the scope applied, so another tenant's row is not found.

**Uniques without the tenant column.** On a unique the tenant column is not part
of (a global `email`), an `upsert`'s update branch misses another tenant's row
and its create branch then hits the unique: `UniqueViolationError`.
`createMany({ onConflict: { update } })` updates only the scope's rows: a
conflict with another tenant's row is neither updated nor inserted, and the
count leaves it out.

**Telling a cross-tenant attempt from a bug.** Every refusal the scope makes is
a `CosmoError` with `reason: 'tenant-scope'`: another tenant's value or
reference, a write that would move a row between tenants, the root client
reaching a scoped model. Another tenant's id in a request is what an IDOR probe
looks like, so this is the reason to alert on; a typo in a query stays
`'invalid-query'`. A row the scope hides is still a `NotFoundError`, as a
missing one is.

<!-- docs-check: no-run -->

```ts
import { CosmoError } from 'cosmo';

try {
  await scoped.task.create({ data: { number: 7, title: 'x', workspaceId: 9 } });
} catch (error) {
  if (error instanceof CosmoError && error.reason === 'tenant-scope') {
    // workspace 9 is not this request's: log it as a security event
  }
  throw error;
}
```

## `$unscoped`: every tenant's rows

Cron jobs, admin tools and login lookups (which tenant does this user belong
to?) need every tenant. `db.$unscoped` is a client with every model and no
tenant filter:

<!-- docs-check: no-run -->

```ts
const everyTask = await db.$unscoped.task.count();
await db.$unscoped.task.create({
  data: { workspaceId: 7, number: 6, title: 'Imported' },
});
```

Nothing stamps a tenant there: a create must name the column, and a unique
selector that is unique only with the tenant column (`{ number }` above) must
name it too. Both are refused before SQL otherwise. A `cosmo seed` module gets
the root client and writes tenant rows through `$unscoped` or a `$scope` per
tenant.

`$unscoped` is a view on the root client, as a scoped client is: models,
`$execute`, `$transaction` and `$primary` (its type is `UnscopedClient`). The
pool and the client's lifecycle are the root's — `db.$disconnect()`,
`db.$metrics()`, `db.$cache`, `db.$ready()`, `db.$verify()` — so a job that is
done with `$unscoped` simply stops using it.
