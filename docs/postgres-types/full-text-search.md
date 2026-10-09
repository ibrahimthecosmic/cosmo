# Postgres types: Full-text search

Part of [Postgres types](README.md).

## Full-text search: `TsVector`

The contract is [`specs/full-text-search.md`](../../specs/full-text-search.md).
`TsVector<Model, Weights>` is declared over the model that contains it —
compile-checked, the same self-reference relations already use — and `Weights`
maps source column keys (string-valued or `Json` columns only) to a tsvector
weight, `'A' | 'B' | 'C' | 'D'`. The column is **filter/order-only**: it is
never in a default read, never `select`able, `omit`-able or writable — its
serialized lexeme form is useless to an application.

For a stored generated column, `pull` reads the
`setweight(to_tsvector(…), 'A') || …` generation expression to recover each
source column and its weight, and emits
`TsVector<Model, { <source>: '<weight>', … }>`. A plain `tsvector` column (no
generation expression) is emitted with no weights. The decode family is
`tsvector`.

<!-- docs-check: no-run -->

```ts
import type { TsVector } from 'cosmo';

interface Article {
  id: PKey<Auto<Numeric<number>>>;
  title: string;
  body: string;
  search: TsVector<Article, { title: 'A'; body: 'B' }>;
}

declare const cms: Client<{ article: ModelEntry<Article> }>;

const hits = await cms.article.findMany({
  where: { search: { query: 'sailing -boats' } }, // websearch_to_tsquery
  orderBy: { search: { rank: 'sailing -boats', dir: 'desc' } }, // ts_rank
});
// @ts-expect-error a search column is filter/order-only — never in a result
hits[0].search;

await cms.article.findMany({
  // @ts-expect-error rank ordering only — a search column has no plain sort
  orderBy: { search: 'asc' },
});
await cms.article.findMany({
  where: {
    // @ts-expect-error one query flavor: `query`, websearch_to_tsquery semantics
    search: { contains: 'sailing' },
  },
});
await cms.article.findOne({
  // @ts-expect-error a search column is never in a select
  select: { search: true },
});
```

There is one query flavor — `websearch_to_tsquery` semantics, safe on raw user
input, with quoted phrases, `OR` and `-negation` built in. Other tsquery
constructors, and selecting a headline or the rank itself as a value, are
`$sql`/`CustomSql` territory (see [Raw SQL](../raw-sql.md)). `orderBy`'s `rank`
carries its own query text rather than reusing `where`'s, so rank-without-
filter stays expressible. On a translated model whose sources are all translated
columns, the tsvector rides the shadow table, one row per translation, stemmed
by each row's language — see [Translated columns](../i18n.md).
