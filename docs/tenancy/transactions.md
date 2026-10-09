# Tenant scopes: Transactions

Part of [Tenant scopes](README.md).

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
[read cache](../read-cache.md) keys by parameters, so each tenant's results are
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
