# cosmo example: a multi-tenant task tracker

A second consumer project, installed from GitHub the way the README describes,
built to exercise what [`examples/blog`](../blog) does not: **many tenants, many
instances, and live queries through a relay**.

`examples/blog` is one script proving the surface works. This one is a server —
sessions, a tenant boundary, optimistic concurrency, work claiming under
contention — run as a fleet of two instances behind one `cosmo relay`, driven by
a script that asserts what each instance sees.

## Running it

Needs Postgres 13 or newer with `wal_level = logical`, and a database of its
own.

```sh
pnpm install
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/cosmo_example_tasks

pnpm run migrate    # applies migrations/, then pulls
pnpm run setup      # publication + replica identities (needs elevated privileges)
pnpm run pull       # re-reads the schema, now with the identity indexes
pnpm run generate   # the metadata artifact
pnpm run seed       # two workspaces, three users, 24 tasks

pnpm start          # one instance on a direct replication slot
pnpm run drive      # the fleet: a relay, two instances, and the scenario
```

`pnpm run drive` starts everything itself and tears it down; point it at an
already-running fleet with `TASKS_FLEET=http://a,http://b`.

## What it does

`src/server.ts` is the app. Every route resolves a session first
(`Authorization: Bearer <email>`), which is where the tenant boundary is
decided, and every query below it carries that boundary.

| Route                      | What it exercises                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `GET /w/:slug/board`       | one workspace-rooted read: nested `select`, a through-relation, `_count`, a `CustomSql` column with an argument |
| `GET /w/:slug/tasks`       | offset pagination over the tenant's rows                                                                        |
| `GET /w/:slug/stats`       | `groupBy` + `aggregate`                                                                                         |
| `POST /w/:slug/tasks`      | validators, then a transaction with `lock: 'update'` to allocate the per-workspace task number                  |
| `PATCH /w/:slug/tasks/:n`  | `ifVersion` — optimistic concurrency, 409 on a stale version                                                    |
| `POST /w/:slug/claim`      | `lock: { mode: 'update', skipLocked: true }` — six workers, six different tasks                                 |
| `DELETE /w/:slug/tasks/:n` | soft delete                                                                                                     |
| `GET /w/:slug/live`        | a live query fanned out as SSE, with `delta` events                                                             |
| `GET /w/:slug/export`      | a streaming read as NDJSON                                                                                      |
| `GET /metrics`             | `client.$metrics()`                                                                                             |

`src/drive.ts` runs the scenario that needs more than one process: a subscriber
on instance A watching a write made on instance B, a second tenant writing at
the same time, ten concurrent creates racing for the next number, six workers
claiming work, a stale-version conflict, and the relay being killed with a write
happening in the dark before it comes back.

## Multi-tenancy, without RLS

cosmo cuts RLS and session context by decision (`specs/README.md`), so the
tenant boundary here is a `where` that every call site carries. `src/tenancy.ts`
concentrates that, and documents the shape that works:

- **Rooted at the tenant row** — `workspace.findOne({ include: { Tasks } })`.
  Nothing can escape the workspace because the join is the scope. The board uses
  this.
- **Rooted at the tenant's rows** — `task.findMany({ where: scope.task(…) })`,
  which is what paging, aggregates and live queries need. `workspaceScope(id)`
  returns one bound helper per model, each putting the tenant first in the
  spread so a caller cannot overwrite it.

One generic helper over the tenant models does **not** work: with the model key
appearing only in the return type, TypeScript has no inference site and falls
back to the constraint, so every call produces a `Where` for the union of the
tenant models. One bound function per model is the shape that types.

The payoff shows up in `drive.ts`: with `subscription.tenantKey` set to
`workspace_id`, `cosmo subscription-setup` gives every tenant-scoped table a
`REPLICA IDENTITY USING INDEX (pk…, workspace_id)`, and the relay can then prove
that another tenant's insert, update and delete concern nobody here. Four
transactions from the other workspace produced **zero** emissions for this one.

## What this found

Building it surfaced three things worth fixing, all recorded in
`plans/backlog.md` (now `plans/history/backlog-landed.md`):

1. **A tagged nullable column is not nullable in the type layer.** `null & Tag`
   reduces to `never`, and `pull` emits `Nullable` _inside_ the tags, so a
   nullable foreign key reads back as non-null and cannot be written as null at
   all — this app cannot spell "unassign this task" (`src/models.base.ts`'s
   `assigneeId`). `DeletedAt` already avoids it by putting `Nullable` outside.
2. **An optional `belongsTo` is typed non-nullable.** `Assignee` is `User`, the
   API returns `null`, and `task.Assignee.name` type-checks — the relation's
   nullability is hardcoded rather than derived from the FK column.
3. **The publication name is configured twice.** `cosmo.json#publication` is the
   CLI's; `createClient` has its own option and its own default (`cosmo`), and
   nothing links them — a mismatch disables the read cache with a warning that
   recommends the wrong fix. See the comment in `src/client.ts`.

Everything else held: the relay fan-out, cross-tenant precision, the outage and
resume, row locking under contention, `ifVersion`, the read cache, validators,
streaming reads and the typed-error mapping in `src/http.ts` all behaved exactly
as their specs describe.
