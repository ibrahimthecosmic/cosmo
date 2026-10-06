# Tenant scopes

A multi-tenant app filters every query by its tenant, and one call site that
forgets reads another tenant's rows. A **tenant scope** moves that filter into
the client: name the tenant column once in `cosmo.json`, and the models that
carry it leave the root client. You reach them through `db.$scope({ … })`, which
adds the tenant equality to every read and write and stamps the column on every
create, or through `db.$unscoped` when you mean every tenant. A forgotten scope
fails to compile instead of leaking.

The scope is enforced by the client, **not by the database**. `$execute`, a
`$raw` source's own SQL, another tool and any role with table access see every
row. If you need the database to refuse, that is row-level security, which cosmo
does not manage. The contract is
[`specs/tenant-scopes.md`](../specs/tenant-scopes.md).

## Declaring the tenant column

Set `tenantKey` to the column's database name:

<!-- docs-check: skip -->

```json
{
  "url": "$DATABASE_URL",
  "tenantKey": "workspace_id"
}
```

`cosmo pull` tags that column `Tenant<…>` on every table that has it, and
reports the tables where it cannot:

- **NOT NULL** columns are tagged. A nullable one is not: a row with no tenant
  would be invisible to every scope.
- **Views** are tagged whatever their nullability (Postgres reports every view
  column nullable).
- **Equality types only.** An int, bigint, uuid, text or enum column qualifies;
  a json, array, range, geometry or vector column does not.

<!-- docs-check: skip -->

```
cosmo pull: public.audit: workspace_id is not tenant-scoped — it is nullable
```

`tenantKey` also gives the column to `cosmo subscription-setup` as the replica
identity key, so live queries see an update's old tenant (it implies
`subscription.tenantKey`; setting both to different columns is a config error).

**Put the column on every tenant table.** A scope only reaches tables that carry
the column itself; it never follows a parent. A `comments` table whose tenant is
its task's is not scoped, and a scoped client reading comments by their own key
reads every tenant's. `cosmo generate` warns about each such table:

<!-- docs-check: skip -->

```
cosmo generate: comment: belongs to task (tenant-scoped by workspace_id) but has no workspace_id — it is not scoped, and a scoped client reads every tenant's comment rows by their own key; add the column (docs/tenancy.md)
```

A join table gets the column too, with its foreign key to the root. With
`tenantKey` set, that key does not count against the join-table rule (exactly
two foreign keys, and a key over them), and the key may include the tenant
column, so `task_labels (workspace_id, task_id, label_id)` still gives
`Task.LabelsViaTaskLabels` and `Label.TasksViaTaskLabels`.

The examples below use this schema: `workspace` is the tenant root (it has no
`workspace_id`, so it is not tagged), `task` and `member` belong to one.

<!-- docs-check: no-run -->

```ts
import type {
  Auto,
  BelongsTo,
  Client,
  FKey,
  HasMany,
  ModelEntry,
  Numeric,
  PKey,
  ScopedClient,
  Tenant,
  Unique,
} from 'cosmo';

interface Workspace {
  (table: never): 'public.workspaces';
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  Tasks: HasMany<Task, 'Workspace'>;
}
interface Task {
  (table: never): 'public.tasks';
  id: PKey<Auto<Numeric<number>>>;
  // unique (workspace_id, number): the task number counts per workspace
  workspaceId: Tenant<Unique<FKey<Numeric<number>>, 'wsNumber'>>;
  number: Unique<Numeric<number>, 'wsNumber'>;
  title: string;
  Workspace: BelongsTo<Workspace, 'id', 'Tasks', Task, 'workspaceId'>;
}
interface Member {
  (table: never): 'public.members';
  workspaceId: Tenant<PKey<Numeric<number>>>;
  userId: PKey<Numeric<number>>;
  role: string;
}
type Models = {
  workspace: ModelEntry<Workspace>;
  task: ModelEntry<Task>;
  member: ModelEntry<Member>;
};
declare const db: Client<Models>;
```

## One scoped client per request

The root client has the untagged models only. `$scope` takes the tenant column's
property and one value, typed from the column, and returns a client with every
model:

<!-- docs-check: no-run -->

```ts
await db.workspace.findMany(); // untagged: on the root client
// @ts-expect-error task is tenant-scoped: not on the root client
db.task.findMany();

const scoped: ScopedClient<Models> = db.$scope({ workspaceId: 7 });
await scoped.task.findMany({ where: { title: { contains: 'invoice' } } });

// @ts-expect-error the value's type comes from the column
db.$scope({ workspaceId: '7' });
```

The value is checked against the column when the scoped client is made: one
value of its type, within its range (`2 ** 31` for an `integer` key is refused
there, not by Postgres at the first query).

Call `$scope` once per request. It costs what opening a `$transaction` client
costs (a model client per model, no statement), and the scoped client shares the
root's pool, statement cache and live engine, so it has no `$disconnect` or
`$scope` of its own. A user in two workspaces holds two scoped clients.

A statement that reaches a tagged model from the root client at runtime (an
`include`, a relation filter, a nested write, or an untyped call) throws before
any SQL:

<!-- docs-check: skip -->

```
cosmo: task is tenant-scoped (workspace_id): the root client does not reach it — use db.$scope({ workspaceId }) for one tenant's rows, or db.$unscoped for every tenant's (specs/tenant-scopes.md)
```

## Reads

Every place a statement reaches a tagged model gets the equality: the root read,
nested includes, relation filters, `_count` and relation aggregates, order hops,
cursor anchors. Untagged models are read as they are, so a scoped
`workspace.findMany({ include: { Tasks: true } })` returns every workspace, each
with only the scope's tasks (a workspace switcher reads them all). To read just
the tenant's own workspace, ask for it by key:

<!-- docs-check: no-run -->

```ts
const mine = await scoped.workspace.findOne({ where: { id: 7 } });
```

A `where` that names the tenant column is ANDed with the scope like any other
filter: `{ workspaceId: 9 }` inside scope 7 matches nothing.

## Unique selectors

Inside a scope the tenant column is optional in every unique selector, so a
unique the tenant column completes selects one row by the rest:

<!-- docs-check: no-run -->

```ts
await scoped.task.update({ where: { number: 3 }, data: { title: 'Ship it' } });
await scoped.task.delete({ where: { id: 12 } });
await scoped.member.delete({ where: { userId: 4 } });

// @ts-expect-error title is not unique
scoped.task.delete({ where: { title: 'Ship it' } });
// @ts-expect-error the tenant column alone selects nothing
scoped.task.delete({ where: { workspaceId: 7 } });
```

A row of another tenant is never found: `update`, `delete` and `restore` throw
`NotFoundError` ("…or another tenant's"), and the bulk verbs leave it uncounted.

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

## Transactions

A root transaction client is a root client: no tagged models, with `$scope` and
`$unscoped` on the same connection. A scoped client's transaction stays in its
scope:

<!-- docs-check: no-run -->

```ts
await db.$transaction(async (tx) => {
  const t7 = tx.$scope({ workspaceId: 7 });
  const t9 = tx.$scope({ workspaceId: 9 });
  await t7.task.create({ data: { number: 7, title: 'Handover' } });
  await t9.task.create({ data: { number: 7, title: 'Handover' } });
});

await scoped.$transaction(async (tx) => {
  await tx.task.findMany(); // scope 7
});
```

`scoped.$primary` is scoped too. In the batch form (`db.$transaction([q1, q2])`)
each query keeps the client it was built on, so one batch may hold queries of
different tenants.

## Live queries and caches

The scope is a plain column equality, so live queries stay exact: a write in one
tenant never refreshes another tenant's subscription. Under the replica identity
`subscription-setup` provisions from `tenantKey`, an update's old row carries
the column too. Run `subscription-setup` after setting `tenantKey`.

The tenant value is a statement parameter, so every tenant shares one compiled
statement per query shape (tenant ids 0 and 1 hold an entry of their own, as
those numbers do everywhere in the statement cache). The
[read cache](read-cache.md) keys by parameters, so each tenant's results are
held apart.

## What a scope does not cover

- **`$execute`** is the driver's tagged template: unscoped. A reference it
  writes is the database's to refuse, through the composite foreign key above.
- **A `$raw` source** is your SQL: cosmo scopes the rows it returns like a
  `where`, but other tagged tables it reads are read unscoped.
- **`$sql` fragments** run inside the scoped statement, but a subquery a
  fragment writes is your SQL.
- **Tables without the column** (above) are not scoped, by design.

## Upgrading

The artifact `cosmo generate` writes is format 3. An older cosmo refuses it by
name instead of handing out an unscoped root client, so upgrade the runtime
before deploying a regenerated artifact. Keep the tenant column NOT NULL: a
column that becomes nullable loses its tag at the next `pull`, and its model
returns to the root client.
