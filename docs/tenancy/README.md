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
[`specs/tenant-scopes.md`](../../specs/tenant-scopes.md).

## In this guide

- [Declaring the tenant column](declaring.md) — also: One scoped client per
  request · Reads · Unique selectors
- [Writes](writes.md) — also: $unscoped: every tenant's rows
- [Transactions](transactions.md) — also: Live queries and caches · What a scope
  does not cover · Upgrading
