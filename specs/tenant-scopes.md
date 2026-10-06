# Tenant scopes — `Tenant<T>`, `$scope`, `$unscoped`

Status: **built 2026-10-05** (backlog B260; guide: `docs/tenancy.md`). The four
shaping decisions are the user's (2026-10-03, "Decisions"); the rest are
defaults this spec chose, each with its reason. Where the build departed from
the text below, the text was corrected in place: the share-group claim (tenants
share the statement-cache entry, not a live share group), the nested create
under a parent created in the same statement (the in-statement guard refuses it,
not a check before SQL), and `examples/tasks`' migration (deferred to a re-pin
item after the next tag, as B261 was).

## Overview

A multi-tenant app writes its tenant `where` at every call site, and one
forgotten call site reads another tenant's rows. `examples/tasks/src/tenancy.ts`
shows the best a user can do today: one bound helper per model, a spread order
that keeps a caller from overwriting the key, and nothing that stops a call site
from skipping the helper.

A **tenant scope** moves that `where` into the client:

- one column name, set once in `cosmo.json` (`tenantKey`), is tagged `Tenant<…>`
  by `pull` on every table that has it;
- `db.$scope({ workspaceId })` returns a client that ANDs `"workspace_id" = $n`
  into every read and write of every tagged model, at every level a statement
  reaches one, and stamps the column on every create;
- the root client **refuses** the tagged models: they are missing from its type,
  and a statement that reaches one at runtime (a relation include, a filter, a
  nested write) throws before any SQL. `db.$unscoped` is the explicit escape for
  cron jobs, admin tools and login lookups.

A forgotten scope fails to compile instead of leaking. The scope is a
client-side default, **not** a database guarantee: `$execute` and a role with
table access see every row. It is the alternative the RLS brainstorm
(2026-09-27, kept closed) floated, and it keeps cosmo's properties that RLS
would cost: exact live matching (the scope is a plain equality), no transaction
per read, and one statement text shared by every tenant.

## Goals

- **Declared once.** `cosmo.json#tenantKey` names the column (`workspace_id`).
  `pull` tags it; nothing else is configured per model.
- **The type layer knows the scope.** The root client's type has no tagged
  models; `$scope`'s argument is typed from the column; create payloads take the
  column optionally (stamped); update payloads omit it (rows never move between
  tenants through cosmo); a unique selector does not need the column
  (`{ number }` selects through the compound `(workspace_id, number)`).
- **Everywhere a statement reaches a tagged model**, the predicate is there:
  root reads, nested includes, relation filters (`some` / `every` / `none`,
  to-one), `_count` and relation aggregates (filters, orders, projections),
  to-one order hops, column references through hops, cursor anchors, the
  addressing CTE of every mutation, nested writes (`connect`, `set`,
  `disconnect`, `connectOrCreate`, `update`, `delete`), `$raw`'s composed
  `where`.
- **One statement text per shape.** The scope value is a parameter, so tenants
  share statement-cache entries and prepared statements (a number's cache marker
  keeps the values 0 and 1 and the negatives apart, so those tenants hold an
  entry each).
- **Live queries stay exact.** The scope is an equality on a column: a level-3
  key in the trie, and old-side visible under the `tenantKey` replica identity
  `subscription-setup` already provisions.
- **Cheap per request.** `$scope` is called once per request; it builds no model
  client eagerly beyond what a `$transaction` client builds (measured, "Build
  plan").

## Non-goals

- **Not database-enforced.** No RLS, no `SET ROLE`, no session GUCs. A raw
  statement (`$execute`) is unscoped; so is any other client of the database.
  `docs/tenancy.md` says this in its first paragraph.
- **No scope through a parent.** A table without the column (`comments`, whose
  tenant is its task's) is not scoped (user decision): reading it by its own key
  from a scoped client sees every tenant's rows. `generate` warns about such a
  model; the docs say to put the column on every tenant table.
- **One value per scope.** No `workspaceId: [7, 9]` (user decision). A user in
  several tenants holds several scoped clients.
- **One tenant column per schema.** `tenantKey` is one column name; no per-model
  column names, no composite scopes (`{ orgId, region }`).
- **No moving rows between tenants** through a payload or a relation reassign;
  `$execute` (or delete + create) does it.
- **No scope on `$execute`.** It is the driver's tagged template.

## Approach

### Configuration (`src/cli/config.ts`)

`cosmo.json#tenantKey: "<column>"` — a top-level string, the column's database
name. It drives `pull`'s tag **and** `subscription-setup`'s replica identity (it
implies `subscription.tenantKey`). `subscription.tenantKey` keeps its meaning
(replica identity only, no tag), so an existing config changes no behaviour;
both set and different is a config error naming both keys.

### `pull` (`src/cli/emit.ts`)

For every table with a column of that name:

- **NOT NULL** → the property is wrapped `Tenant<…>` outermost
  (`workspaceId: Tenant<Numeric<number>>`,
  `workspaceId: Tenant<PKey<Numeric<number>>>`).
- **Nullable** → not tagged, reported
  (`public.audit: workspace_id is nullable —
  not tenant-scoped`). A NULL row
  would be invisible to every scope and unreachable by the root client.
- **A view** → tagged whatever its nullability (pg_attribute reports every view
  column nullable; a view is read-only, and a NULL row simply matches no scope).
- **A family without an equality key** (json, list, range, geometry, vector,
  tsvector, opaque) → not tagged, reported. Every scalar a tenant id is in
  practice (int, bigint, uuid, text, an enum) qualifies.

The pull cache records the tag (`tenant: true` per column) so `generate` and a
re-pull agree.

### The tag (`src/types/core.ts`)

```ts
export type TenantTag = { __tenant: true };
export type Tenant<Type> = Tagged<Type, TenantTag>;
export type TenantKey<Model> = KeyOfType<Model, TenantTag>;
```

`TenantTag` joins the `Tag` union, so `Unwrap` strips it. A user may write the
tag by hand in an entry model, but `generate` refuses a `Tenant` column whose
database name is not `cosmo.json#tenantKey`, or two on one model (one scope
column per schema, B71's stance on `DeletedAt`).

### The artifact (`src/types/metadata.ts`, `src/cli/generate.ts`)

`ModelMeta.tenant?: '<prop>'` on each tagged model, and the top-level
`tenantKey?: { column, prop }`. Format **3** (`ARTIFACT_FORMAT`; every artifact
change bumps it, B226): a cosmo that predates scopes refuses the artifact by
name instead of ignoring `tenant` — an older runtime reading it would hand out
an unscoped root client, the very leak this exists to stop. `generate` warns for
every untagged model with a `BelongsTo` into a tagged one:

```
comment: belongs to task (tenant-scoped by workspace_id) but has no
workspace_id — it is not scoped, and a scoped client reads every tenant's
comments by their own key; add the column (docs/tenancy.md)
```

It also warns for every tagged model's foreign key into another tagged model
that leaves the tenant column out (B283): the database holds such a key to
_some_ row of the target, not to one of the same tenant. The composite key —
`(workspace_id, task_id) → tasks (workspace_id, id)`, over a
`unique (workspace_id, id)` — makes Postgres refuse a cross-tenant reference on
every path, `$execute` included.

`tenantKey.root?: { model, prop }` is the **tenant root** (B284): the one
untagged model the tagged models' tenant columns reference by a single-column
foreign key, and the property they reference (`workspace.id`). Absent when no
tenant column has a foreign key; when they reference several tables, absent and
`generate` says so — no one table is the tenant then.

### Client surface (`src/types/client.ts`)

```ts
// The tenant column's value type, from any tagged model (all agree: one
// column name, generate refuses a disagreement).
type ScopeValue<M> = { [P in TenantProp<M>]: TenantCarrier<M> };

type Client<M, L> =
  & RootModels<M, L>           // every model without a Tenant column
  & RootMembers<M, L>          // $transaction, $disconnect, $metrics, …
  & ([TenantProp<M>] extends [never] ? unknown : {
    $scope(value: ScopeValue<M>): ScopedClient<M, L>;
    $unscoped: UnscopedClient<M, L>; // every model, nothing filtered
  });

type ScopedClient<M, L, InTx = false> =
  & BaseClient<M, L, InTx>     // every model
  & { $transaction: …(client: ScopedClient<M, L, true>) …; $primary: ScopedClient<M, L> };

// Every model, nothing filtered; a view like ScopedClient (B321): its
// $transaction is unscoped too, and the lifecycle members are the root's.
type UnscopedClient<M, L> =
  & BaseClient<M, L>
  & { $transaction: …(client: UnscopedTx<M, L>) …; $primary: UnscopedClient<M, L> };
```

- Schemas without a `Tenant` column see no change at all: `$scope` and
  `$unscoped` are absent (the `$refresh` / `restore` gating pattern), and the
  root client has every model.
- A root `$transaction` hands out a root transaction client: tagged models
  absent, `tx.$scope(value)` on it returns a scoped client on the same
  connection. A scoped client's `$transaction` is scoped. `$unscoped`'s is
  unscoped.
- A scoped client has no `$scope` / `$unscoped` (re-scoping is a new
  `db.$scope`).
- Neither a scoped client nor `$unscoped` has the root's lifecycle members
  (`$disconnect`, `$metrics`, `$cache`, `$ready`, `$verify`): they share the
  root's pool, and `db.$unscoped.$disconnect()` ending it took the app down
  (B321, decided 2026-10-06).
- Exported: `ScopedClient<Models>`, `UnscopedClient<Models>`,
  `ScopedTransactionClient<Models>` (what `tx.$scope(…)` returns, B324),
  `ScopeValue<Models>`, `Tenant`. `TenantKey` is machinery (`@internal`).
- Every refusal the scope makes is a `CosmoError` with `reason: 'tenant-scope'`
  (B322, decided 2026-10-06): a stamped or referenced value of another tenant, a
  write that would move a row between tenants, the root client reaching a tagged
  model, `$scope`'s value checks, `$unscoped` missing the tenant. A miss stays
  `NotFoundError`.

### Payloads and selectors (`src/types/inputs.ts`)

- **`UniqueWhere`**: in every branch the tenant key is **optional** and the rest
  of the branch required (probed 2026-10-03: `{ number }`,
  `{ number, workspaceId }`, `{ id }` accepted for a task with a PK and a
  `(workspace_id, number)` group; `{ userId }` for a `(workspace_id, user_id)`
  PK; `{ title }`, `{ id, number }` and `{ workspaceId }` alone refused). One
  type for every client: threading a "scoped" flag through every model type (the
  relation recursion included) would multiply the type layer's instantiations,
  the cost B99 and B103 measured. The unscoped half of the rule is a runtime
  check: on `$unscoped`, a selector that is unique only with the tenant column
  must name it, refused before SQL otherwise.
- **`CreatePayload`**: the tenant key optional. A scoped client stamps it, and
  refuses a different value before SQL (an equal value is accepted: a payload
  copied from a row of the same tenant). `$unscoped` requires it — refused
  before SQL when absent, instead of a `NotNullViolationError`.
- **`UpdatePayload`**: the tenant key omitted, and refused at runtime for an
  untyped payload. A relation write whose key _is_ the tenant column would move
  the row — `connect` on a `BelongsTo` keyed by it
  (`task.update({ data: { Workspace: { connect } } })`), or `connect` / `set` /
  `disconnect` from the parent's side of one — and is refused before SQL on
  every client.
- **Composite keys carrying the tenant column** (B312) —
  `(workspace_id, task_id) → tasks (workspace_id, id)`, the shape B283's warning
  asks for — re-point their other columns and leave the tenant column as it is:
  the statement carries a guard that every row a link names is in the linked
  row's tenant (`mutate.ts#moveGuard`). In a scope it always holds, since a
  connect finds only the scope's rows; through `$unscoped`, a link to another
  tenant's row raises ("links a row of another tenant") and nothing is written.
  A `disconnect` nulls the key's other columns. A join row's two composite keys
  share the tenant column: it is written once, from the first, and the other
  must agree (`mutate.ts#agreeGuard`) — as must any column two keys share,
  tenant or not. The tenant column named beside a composite key on a create is a
  third source under the same rule; beside a single-column key it is still
  refused (B295).

### Runtime — one choke point (`src/client/context.ts`)

`Ctx` gains `tenant: { prop, value } | 'unscoped' | 'root'`. Every place the
compiler creates a scope over a model (the root, each relation's target, each
anchor and hop — the same sites `softDeletePredicate` serves, 25 calls at this
writing) goes through one function, `visibilityPredicate(ctx, scope, flags)`,
which returns the soft-delete predicate ANDed with the scope predicate:

- `'root'` and the model tagged → throws before SQL:

  ```
  cosmo: task is tenant-scoped (workspace_id): this statement reaches it
  through workspace.Tasks on the root client — use db.$scope({ workspaceId })
  for a tenant's rows, or db.$unscoped for every tenant's (specs/tenant-scopes.md)
  ```

  The root client's own `db.task` is a getter that throws the same, for an
  untyped caller.
- a scope and the model tagged → `<scope>."workspace_id" = $n`, the value a
  parameter at the reserved path `['$scope', '<prop>']`;
- `'unscoped'`, or the model untagged → nothing.

`$scope(value)` checks the value against the column's family (the `scalarValue`
discipline: a string for an int column is refused) and its range (B289: an
`int2` / `int4` / `int8` key refuses a value Postgres would refuse as `22003` at
the first query), refuses `null` and a key other than the tenant prop, reads the
argument's own keys only (B289: an inherited `workspaceId` is not the caller's),
and returns a client whose model clients compile with `ctx.tenant` set. Every
scoped miss says "or another tenant's", the nested to-one `update` check
included (B289).

### Writes (`src/client/mutate.ts`)

- **Addressing.** Every `update` / `updateMany` / `delete` / `deleteMany` /
  `restore` / `upsert` (its update branch) addresses through the predicate. A
  row of another tenant is a `NotFoundError` for the singular verbs, uncounted
  for the bulk ones.
- **Stamping.** `create`, `createMany` (each row), `upsert`'s create branch,
  `connectOrCreate`'s create and every nested create of a tagged model write the
  scope value into the tenant column.
- **A nested create whose tenant column comes from its parent's key**
  (`workspace.update({ where: { id: 7 }, data: { Tasks: { create } } })`, where
  `tasks.workspace_id` is the foreign key to `workspaces.id`): the value written
  is the parent's, which the compile cannot see. The insert carries a guard —
  the parent key equals the scope — raised the way the cardinality guard is
  (`specs/mutations.md`), as a `tenant-scope` refusal naming the scope. A nested
  create under a parent created in the same statement (a new workspace with
  tasks) meets the same guard, so it fails unless the new key happens to be the
  scope's: a new tenant root is created through `$unscoped`.
- **Connects** (`connect`, `set`, `connectOrCreate`'s lookup) look the target up
  through the predicate: another tenant's row is not found.
- **A foreign key written as a column** (B283:
  `comment.create({ data: {
  taskId } })`,
  `task.update({ data: { projectId } })`) is the same reference spelled without
  the lookup. In a scoped client, every write that sets a column of a
  `belongsTo` whose target is tagged — `create`, `createMany`, `update`,
  `updateMany`, `upsert`, an `onConflict` update (its incoming row is the
  insert's, guarded there) — carries a guard per such relation: no row of the
  target with that key belongs to another tenant
  (`not exists (select 1 from <target> where <key> = <value> and <tenant> <>
  $scope)`),
  raised through the marker trick as a `tenant-scope` refusal ("names another
  tenant's task", `mutate.ts#referenceGuards`). The value is the column as the
  written row will hold it — the payload's, a stamp, or for an update the row's
  own when only part of a composite key is written. A polymorphic `belongsTo`
  checks the arm the discriminator names. A key that names no row is left to the
  foreign key (`ForeignKeyError`), as on any client; a relation keyed with the
  tenant column itself is satisfied by the stamp. The cost is one `exists` per
  such relation, only when one of its columns is in the payload.
- **The tenant root** (B284, `tenantKey.root`): a scoped client addresses every
  write of the root model — `update`, `updateMany`, `delete`, `deleteMany`,
  `upsert`'s update branch, an `onConflict` update, a nested write that reaches
  it — by `<root key> = $scope` (`context.ts#rootPredicate`), so another
  tenant's root is a `NotFoundError` ("…or another tenant's") or uncounted. Its
  reads stay open (a workspace switcher lists every workspace), and a `create`,
  which addresses no row, is allowed (the user's decision, 2026-10-05). Without
  this the one table a forgotten `where` makes catastrophic — a root delete
  cascades to all of a tenant's rows — was the one table the scope did not
  cover.
- **Upsert on a unique without the tenant column** (a global `email`): the
  update branch misses another tenant's row, the create branch hits its unique —
  `UniqueViolationError`. Documented, as soft delete documents its restore
  conflict.
- **`createMany({ onConflict: { update } })`** carries
  `ON CONFLICT … DO UPDATE … WHERE <table>."workspace_id" = $n`: a conflict with
  another tenant's row is neither updated nor inserted, and the count leaves it
  out (probed 2026-10-03 on PG 18: the row stays untouched and is absent from
  `RETURNING`). `skipDuplicates` is unchanged (it never writes the conflicting
  row).

### Caches, live queries, the relay

- **Statement cache** (`statement-cache.md`): the scoped client injects
  `{ $scope: { <prop>: value } }` into the query object it hands the compiler,
  so the scope is part of the shape (scoped and root texts differ) and its value
  is extracted like any parameter. `$scope` is a reserved query key — refused in
  a caller's query object.
- **Read cache** (`read-cache.md`): keyed by text and parameters, so each tenant
  has its own entries with no change. A tenant's write evicts by footprint as
  any write does.
- **Live queries**: the predicate is a `colRef` equality, so the footprint pins
  the tenant column (a level-3 key), and the matcher evaluates it exactly.
  Subscriptions of different tenants share the compiled statement but not a
  share group: a share key includes the query's values
  (`subscription-membership.md`), so each tenant's group refreshes on its own
  tenant's writes only. Under the `tenantKey` replica identity an update's old
  image carries the column, so a write in tenant A never marks tenant B's
  results. Self-write images (`subscription-selfwrite.md`) are full rows and
  route the same.
- **Relay** (`relay-matching.md`): the footprint travels as it is; nothing
  relay-side changes.

### What else composes

- **Soft delete**: both predicates, ANDed; `withDeleted` lifts only its own.
- **`$raw`**: the source is the root FROM, and the scope applies over its rows
  like the composed `where`. A raw source that reads other tagged tables reads
  them unscoped — it is the caller's SQL (documented beside `reads`).
- **`$sql` fragments** in `where` / `orderBy`: inside the scoped statement, so
  the root row is scoped; a subquery the fragment writes is the caller's SQL.
- **i18n shadow tables**: no tenant column; the parent's visibility governs (the
  soft-delete stance).
- **Partitions**: a table partitioned by the tenant column prunes on the scope's
  equality.
- **Polymorphic relations and arms**: through the choke point like any relation.
- **Views**: tagged views are scoped reads.
- **`cosmo seed`**: hands the module the root client; a seed writes tenant rows
  through `db.$unscoped` or a `db.$scope(...)` per tenant
  (`examples/tasks/src/seed.ts` is migrated as the worked example).

## Decisions

| Decision             | Choice                                                                         | Why                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Declaration          | `Tenant<…>` tag, written by `pull` from `cosmo.json#tenantKey`                 | User, 2026-10-03. Type-visible (payloads, selectors, the root client's members) and declared once; the config key already exists for replica identity. |
| Root client          | Tagged models refused (type + runtime); `$unscoped` escape                     | User, 2026-10-03. A forgotten scope must fail to compile — an opt-in scope leaves the leak B260 exists to close.                                       |
| Child tables         | Direct column only; `generate` warns                                           | User, 2026-10-03. Exact live matching and no join per read; the column on every tenant table is also what `--tenant-key` replica identity wants.       |
| Scope value          | One value                                                                      | User, 2026-10-03. A list would make creates ambiguous and the predicate an `= any`.                                                                    |
| Unique selectors     | Tenant key optional in every branch; `$unscoped` checks at runtime             | One type for every client; a scoped flag through the relation recursion would multiply instantiations (B99, B103).                                     |
| Create payload       | Tenant key optional; stamped; a differing value refused, an equal one accepted | A row copied within a tenant works; a cross-tenant create cannot.                                                                                      |
| Update payload       | Tenant key omitted; relation reassigns refused                                 | Moving rows between tenants is an admin act, done in SQL.                                                                                              |
| `$execute`           | Unscoped                                                                       | It is the driver; scoping SQL text is RLS's job, and RLS stays closed.                                                                                 |
| Artifact             | Format 3                                                                       | An older runtime must refuse a scoped artifact, not serve an unscoped root client.                                                                     |
| Bulk upsert conflict | `DO UPDATE … WHERE` the scope; another tenant's row skipped, uncounted         | Probed: Postgres neither updates nor inserts it. Raising would need a second statement.                                                                |

## Edge cases

- **A unique on the tenant column alone** (one settings row per workspace):
  inside a scope its branch is empty, and `findOne({ where: {} })` selects the
  tenant's one row. On `$unscoped`, `{}` is refused (it names no row).
- **A `where` naming the tenant column** (`{ workspaceId: 9 }` inside scope 7):
  ANDed — no rows. Not refused: filters compose, as with `deletedAt`.
- **The tenant root model itself** (`workspace`, keyed `id`, no `workspace_id`)
  is untagged: present on the root client and on every scoped client, which can
  read every workspace. Reading only "my" workspace is `where: { id }` — the
  docs show it. Its writes are the scope's own row ("Writes", B284).
- **Including a tagged relation from an untagged root** on a scoped client
  (`workspace.findMany({ include: { Tasks: true } })`): every workspace, each
  with only the scope's tasks. On the root client the same query throws (the
  include reaches `task`).
- **A cursor anchored on another tenant's row**: the anchor subquery is scoped,
  so the anchor is missing and the page is empty (Prisma's missing-anchor
  semantics, `pagination.md`).
- **Group-by and aggregates**: the predicate is in `WHERE`, before grouping.
- **`$transaction` batch form** (`db.$transaction([q1, q2])`): each query keeps
  the client it was built on, so a batch may mix scoped queries of different
  tenants — they run in one transaction, each scoped by its own client.
- **Hidden columns** (`hidden-columns.md`): a hidden tenant column is still
  stamped and filtered; hiding is about results.
- **Validators** (`validators.md`): the stamped value passes no validator (it is
  not caller data); a validator on the tenant column sees a caller's explicit
  value.
- **A nullable tenant column added later**: `pull` drops the tag and reports it;
  the model joins the root client again — the upgrading note in
  `docs/tenancy.md` says to keep the column NOT NULL.

## Build plan

Four stages, one branch each, gated per `CLAUDE.md`:

1. **Declaration.** `tenantKey` config; `pull`'s tag and report; the cache;
   `generate`'s checks, warning and `ModelMeta.tenant`; artifact format 3; the
   type layer (`Tenant`, `TenantKey`, the root client's member filter, `$scope`
   / `$unscoped` / `ScopedClient`, `UniqueWhere`, payloads), pinned in
   `tests/type-tests.ts` (both directions of every bullet in "Payloads and
   selectors" and "Client surface"). `bench:types` ceilings hold or the stage
   records why they move.
2. **Reads.** `Ctx.tenant`; `visibilityPredicate` replacing
   `softDeletePredicate` at every site; the root refusal (getter and choke
   point); `$scope` / `$unscoped` / `$transaction` / `$primary` wiring; the
   `$scope` query key and the statement cache. Unit SQL pins in `tests/unit/`
   for each read surface in "Goals".
3. **Writes.** Addressing, stamping, the differing-value and update-payload
   refusals, relation reassigns, the nested-create guard, connects,
   `onConflict`'s `WHERE`, the `$unscoped` selector and create checks.
4. **Around it.** Live (a two-tenant subscription test: a write in A never marks
   B, both before and after `--tenant-key`), read cache, relay smoke;
   `docs/tenancy.md` (and its snippets in `check:docs`), `docs/compatibility.md`
   - `tests/unit/surface_test.ts`, `examples/tasks` migrated (`tenancy.ts`
     replaced by `$scope`; `comments` and `task_labels` gain `workspace_id` in a
     migration), the changelog's upgrading note, and a `bench/` group timing
     `$scope` per call against a `$transaction` client's build.

**The leak matrix** is the e2e file's spine
(`tests/integration/tenant_test.ts`): two workspaces, and for every surface in
"Goals" and every verb in "Writes" a call from scope A that must neither return
nor touch a row of B — plus the root refusals, `$unscoped`, and the generate
warning. A surface missing from the matrix is a surface the build has not
proven.
