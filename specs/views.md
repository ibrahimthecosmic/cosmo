# Views & materialized views

## Overview

Introspection recognizes views (`relkind` `'v'` and `'m'`), but by default the
type layer gives every registered model the full `ModelClient` — a view would
otherwise expose `create`/`update`/`delete` that no runtime could honor.

This spec adds model-level **`View<M>`** / **`MaterializedView<M>`** brands and
a **read-only client surface**: views keep the full read API (subscriptions,
both pagination modes) while mutations are absent. Materialized views
additionally get `$refresh()`. Prisma's `view` support is the spiritual
reference; the reactive surfaces here are our own.

## Goals

- Mark a model as a view at registration; the client strips
  `create`/`createMany`/`update`/`upsert`/`delete` at the type level.
- Views keep the **full read surface**: `findOne`, `findMany` (offset + cursor
  pagination), `count`, `aggregate`, `groupBy`, subscriptions.
- Distinguish plain vs materialized views (mirroring `'v'`/`'m'`): matviews
  expose `$refresh(options?: { concurrently?: boolean }): Promise<void>`.
- Model-level brands must not leak into column machinery — `__view` must never
  appear in `Select`, `Where`, or `Result`.

## Non-goals

- No automatic view _definition_ typing (the SELECT behind it) — declared by
  hand like any model interface.
- No updatable-view support — undecidable from the type layer which views
  qualify. Register an updatable view as a table instead.
- No refresh scheduling/automation — `$refresh` is a manual verb.

## Approach

### Marking (`src/types/core.ts`)

```ts
export type ViewTag = { __view: true };
export type MaterializedTag = { __materialized: true };

export type View<Model> = Model & ViewTag;
export type MaterializedView<Model> = Model & ViewTag & MaterializedTag;
```

A matview **is a** view (`MaterializedView<M> extends ViewTag`), so read-only
handling needs one check and refresh one more. Registration wraps
`withRelations` — the only registry slot the client consumes:

```ts
// tests/models.ts
interface ArticleStats {
  articleId: PKey<Numeric<number>>;
  title: string;
  commentCount: Numeric<number>;
}

type Models = {
  articleStats: {
    base: ScalarPart<ArticleStats>;
    unwrapped: UnwrapModel<ScalarPart<ArticleStats>>;
    withRelations: View<ArticleStats>;
  };
  // materialized: withRelations: MaterializedView<TrendingArticle>;
};
```

### The client split (`src/types/client.ts`)

```ts
export type ReadonlyModelClient<Model> = Pick<
  ModelClient<Model>,
  'findOne' | 'findMany' | 'count' | 'aggregate' | 'groupBy'
>;

export type MaterializedViewClient<Model> = ReadonlyModelClient<Model> & {
  $refresh(options?: { concurrently?: boolean }): Promise<void>;
};

export type BaseClient<M extends ModelsCombined> = {
  [Key in keyof M]: M[Key]['withRelations'] extends MaterializedTag
    ? MaterializedViewClient<StripModelTags<M[Key]['withRelations']>>
    : M[Key]['withRelations'] extends ViewTag
      ? ReadonlyModelClient<StripModelTags<M[Key]['withRelations']>>
    : ModelClient<M[Key]['withRelations']>;
};
```

**The strip is load-bearing.** A model-level brand is an ordinary property, so
`keyof Model` would carry `__view` into every mapped type —
`select:
{ __view: true }` would type-check and `Result` would grow a `__view`
column. `StripModelTags<M> = Omit<M, keyof ViewTag | keyof MaterializedTag>`
removes the brand at the one seam where models enter the query machinery.

### Client-surface examples

```ts
const stats = client.articleStats.findMany({ page: 1, pageSize: 10 });
void client.articleStats.count({ where: { commentCount: { gt: 10 } } });
await client.trendingArticle.$refresh({ concurrently: true }); // matview

// compile errors:
client.articleStats.create; // property does not exist
client.articleStats.findOne({ select: { __view: true } }); // brand stripped
client.articleStats.$refresh; // plain views don't refresh
```

## Decisions

| Decision          | Choice                                           | Why                                                                                                       |
| ----------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Marking mechanism | Model-level brand intersected on `withRelations` | Flows anywhere the model flows; no registry-shape change; matches the column-tag idiom.                   |
| Plain vs matview  | Two marks; matview ⊃ view                        | Introspection already distinguishes `'v'`/`'m'`; refresh only exists for matviews.                        |
| Read surface      | Everything read-shaped, unchanged                | No reason a view can't aggregate, group, subscribe, or cursor-paginate; one client type, `Pick`ed.        |
| Mutations         | Absent (`Pick`), not `never`-typed               | "Property `create` does not exist" is the clearest possible error.                                        |
| Refresh           | `$refresh(options?: { concurrently?: boolean })` | Mirrors `REFRESH MATERIALIZED VIEW [CONCURRENTLY]`; `$`-prefixed like other non-query verbs (`$execute`). |
| Brand leakage     | Stripped in `BaseClient` via `StripModelTags`    | Single seam; the brand otherwise appears in `Select`/`Result`.                                            |

## Edge cases

- **Live queries on a plain view** (B257; user decision 2026-10-02: coarse).
  `pull` records a view's base tables (`ModelMeta.reads`: `pg_depend` over its
  rewrite rule, through nested views, a partition as its root), and a live query
  on the view records each in its footprint with every column read — any write
  to one marks it, at table level. `subscription-setup` publishes a base table
  no model covers when it has a replica identity, and names it otherwise
  (publishing a table without one would make Postgres refuse its updates and
  deletes, B250). A base table reached only through a materialized view is not
  followed (a matview publishes nothing; `$refresh` it).

- **Cursor pagination on views** requires a `PKey`-tagged column (Prisma
  requires a unique field on views for `findUnique`). Without one,
  `UniqueWhere<Model>` collapses to `never` and the cursor branch of `findMany`
  is unusable — offset mode still works. Same hardening makes `upsert` unusable
  on PK-less models generally.
- **Relations on views** are structurally allowed — nothing in the read
  machinery cares that the underlying relation has no FK constraint; declaring
  them correctly is the author's burden.
- **Subscriptions on matviews** type-check like any subscription but only ever
  fire on `$refresh` — a runtime-semantics note, not a typing distinction.
- **`$transaction`** exposes views through `BaseClient`, so view read-onlyness
  holds inside transactions automatically.
