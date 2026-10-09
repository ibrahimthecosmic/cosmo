# Tenant scopes: Declaring the tenant column

Part of [Tenant scopes](README.md).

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
