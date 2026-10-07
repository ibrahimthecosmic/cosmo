# Full-text search — `TsVector` columns, `search` filtering, rank ordering

## Overview

Postgres full-text search — a `tsvector` generated column, the `@@` match
operator, `ts_rank` ordering — gets a **declaration-checked search column**:
`TsVector<Model, Weights>` names its weighted source columns against the model
itself (compile-checked — self-reference is house style, relations already do
it), filters through a single websearch-semantics `query` operator, and orders
by rank using the argument-bearing `orderBy` shape `postgis.md` introduced for
distance. The column is **filter/order-only**: it never appears in results,
payloads, or `omit`.

## Goals

- **`TsVector<Model, Weights>`**: declared over the containing model; `Weights`
  maps source keys to tsvector weights `'A' | 'B' | 'C' | 'D'`. Source keys are
  compile-checked: string-valued or `Json` columns only (`to_tsvector` speaks
  text and jsonb), with a `NonNullable` rescue so nullable text sources stay
  legal (the runtime coalesces).
- **One query flavor**: `where: { search: { query: 'sailing -boats' } }` —
  `websearch_to_tsquery` semantics, safe on raw user input (never throws), with
  quoted phrases, OR, and `-negation` included.
- **Rank ordering**: `orderBy: { search: { rank: 'sailing', dir: 'desc' } }` —
  the orderBy carries its own query text (the `distanceFrom` template; no hidden
  coupling to `where`), compiled to `ts_rank` over the declared weights. Plain
  `'asc' | 'desc'` is **rejected** on search columns.
- **Filter/order-only surface**: never in default reads, never selectable,
  writable, `omit`-able, or aggregated — the tsvector's text form
  (`'boat':2 'sail':1`) is useless to applications. The runtime refuses what the
  types refuse (B335): a `select` naming one at any depth, on a read or a
  write's projection, and an `omit` naming one, are `invalid-query`
  `CosmoError`s naming this spec. It used to return the lexeme text to a JS
  caller, an `as any`, or a query built from request input.
- **i18n interaction defined**: on a translated model the search column rides
  the shadow table, per translation row, stemmed by each row's language.

## Non-goals

- **No other tsquery constructors** (`plainto_`, `phraseto_`, raw `to_tsquery`)
  — websearch covers the product surface; `$execute` spells a raw tsquery when
  it's really meant.
- **No language/regconfig parameter on the tag**: which configuration a column
  uses is ORM metadata — DDL/introspection territory. For translated sources the
  row's `lang` decides (see below).
- **No rank normalization knob**, no `ts_rank_cd` choice — the runtime's rank
  function is a documented contract (`ts_rank`, default normalization), not a
  per-query option.
- **No headline/snippet surface** (`ts_headline`) — a computed, parameterized
  _result_ value, exactly the `CustomSql` shape (`custom-columns.md`).
- **No trigram similarity** (`pg_trgm`) — a different feature, and _closed
  2026-09-25_ without a spec of its own: the raw-SQL surface already spells it.
  `where.$sql` takes `${col('title')} % ${term}` or a `similarity(…) > x`
  threshold, `orderBy.$sql` ranks by `similarity(…)` (`raw-sql.md`), and a
  `CustomSql` column returns the score as a value — `docs/raw-sql.md` shows the
  first two, type-checked. A typed operator would add only a name for `%`, and
  the index it needs (`gin_trgm_ops`) is a migration either way.
- **No selecting rank as a value** — `CustomSql` territory, same as headline.

## Approach

### Tag and tagger (`core.ts`)

The carrier IS the tag — the column is never read or written, so there is no
value shape to carry:

```ts
export type TsVectorTag<Sources extends PropertyKey = PropertyKey> = {
  __tsVector: true;
  __tsVectorSources: Sources;
};

export type TsWeight = 'A' | 'B' | 'C' | 'D';
export type TsSourceKey<Model> = {
  [K in keyof Model]: NonNullable<Model[K]> extends string ? K
    : NonNullable<Model[K]> extends JsonTag ? K
    : never;
}[keyof Model];
export type TsVector<
  Model,
  Weights extends Partial<Record<TsSourceKey<Model>, TsWeight>> = never,
> = TsVectorTag<keyof Weights & PropertyKey>;
```

`TsVector<Model>`, with no weights, is what `pull` emits when it parses no
sources — a plain column an app fills itself (a trigger, Django's
`SearchVectorField`), or an expression it cannot read. `keyof never` is every
key, so an entry can still narrow it to the sources it knows; the default reads
nothing of the model (which holds this very column) and names no key, where the
earlier `Record<PropertyKey, never>` met a column called `toString` as the
inherited `Object` member and failed TS2344 (B355).

The self-referential constraint (`TsVector<Article, …>` inside `Article`)
resolves exactly as relations' `ScalarKey<Self>` constraints already do.
`Sources` records the declared keys for documentation/future codegen; nothing
downstream consumes it. Unknown keys, non-text sources, and bad weights are all
compile errors at the declaration.

### The `Unwrap` hard stop

A carrier-is-the-tag type breaks an assumption `Unwrap` relies on elsewhere: the
`infer U & Tag` catch-all is safe on intersections (an intersection member only
matches an identical pattern member — the `UniqueTag` finding), but a **bare,
non-intersection tag** matches the catch-all with `U =` the whole type and
recurses forever (TS2589, degrading to `any` and silently swallowing every
downstream check). Fix: a hard-stop branch before the catch-all:

```ts
: _Wrapped extends TsVectorTag<PropertyKey> ? _Wrapped
```

`Unwrap` of a search column is therefore the tag itself — harmless, since no
value position ever sees it.

### Filter/order-only machinery

The column classifies as a scalar key (never enters the relation machinery) and
is excluded from every value surface:

- **`Select`**: a leading `Model[Key] extends TsVectorTag ? never` branch —
  never-blocked, not merely absent.
- **`DefaultResult`**: joins `CustomKey` in the exclusion `Omit`.
- **`CreatePayload` / `UpdatePayload`**: joins the exclusion `Omit`s.
- **`SelectScalarFields`** (`omit` shape, aggregate pickers): tsvector keys are
  `Exclude`d — `omit`-ing a column never in a result is a dead knob, rejected
  per house policy.
- **i18n derivation**: `TsVectorTag` joins `UntranslatableTag` — derived, not a
  value column, can't be picked as a translated key.

groupBy's `by` is deliberately left unguarded (accepts any `ScalarKey`, search
columns included) — legal SQL over a tsvector, no trap to type away. `distinct`
excludes tsvector keys alongside custom keys (`DistinctKey`, `query.ts`):
`DISTINCT ON` a search column compares the serialized lexeme list — the
bare-`ORDER BY` trap in different clothes.

### Operators (`operators.ts`) and `WhereCondition`

```ts
export interface TsVectorOperators {
  query?: string; // column @@ websearch_to_tsquery(…)
  isNull?: boolean;
  NOT?: Omit<TsVectorOperators, 'NOT'>;
  AND?: TsVectorOperators[] | TsVectorOperators;
  OR?: TsVectorOperators[] | TsVectorOperators;
}
```

The `WhereCondition` branch sits in the tag-check group; `Till` is the bare tag
and stops `Unwrap` immediately. No plain-string shorthand — `{ query }` is the
only spelling.

### Rank ordering (`OrderByScalar`, `inputs.ts`)

```ts
: [Unwrap<NonNullable<_ScalarPart[Key]>, TsVectorTag>] extends [TsVectorTag]
  ? { rank: string; dir: SortDir }
```

Runtime contract: `ORDER BY ts_rank(column, websearch_to_tsquery(rank))` with
`asc`/`desc` from `dir` — the declared weights are the ranking configuration.
The orderBy repeats its own query rather than reaching into `where` (decoupled
clauses, rank-without-filter stays expressible). Plain `SortDir` is typed away —
bare tsvector `ORDER BY` compares the serialized lexeme list, the geo-bbox trap
in different clothes.

### i18n interaction — translated sources

`Article.title`/`content` are i18n-virtual (live on `ArticleI18n`, one row per
lang — `i18n.md`). A search column whose sources are translated **rides the
shadow table**:

- The tsvector is a generated column on `${Table}I18n`, one per translation row,
  stemmed with the regconfig the runtime's metadata maps that row's `lang` to.
- A query's `lang` (with the standard fallback chain) picks the translation row
  and searches only its vector —
  `findMany({ lang: 'bn', where: { search: { query: 'নৌকা' } } })` searches
  Bengali text with Bengali stemming.
- The tag takes no language parameter either way — translated sources let the
  row decide, untranslated sources leave regconfig as metadata.
- **Mixed sources are illegal**: if any source key is translated, all must be
  (one vector can't span two tables). Not compile-checkable — the tag can't see
  which keys the `I18nTable` registration picked — so this is a documented rule
  a runtime must enforce at startup.

### Model-author syntax and client surface

```ts
interface Article {
  title: string; // virtual — lives in ArticleI18n
  content: string; // virtual
  search: TsVector<Article, { title: 'A'; content: 'B' }>; // per-lang, shadow table
}

interface Video {
  title: Unique<string, 'authorTitle'>; // branded strings are text sources
  meta: Json<{ description: string; keywords: string[] }>; // jsonb source
  search: TsVector<Video, { title: 'A'; meta: 'C' }>;
}

// Search + rank
const hits = await client.video.findMany({
  where: { search: { query: 'sailing -boats' } },
  orderBy: { search: { rank: 'sailing -boats', dir: 'desc' } },
});
hits[0].search; // does not exist — filter/order-only

// Lang-scoped search on a translated model
await client.article.findMany({ lang: 'bn', where: { search: { query: 'নৌকা' } } });

// Compile errors:
client.video.findOne({ select: { search: true } }); // never selectable
client.video.findOne({ omit: { search: true } }); // dead knob, rejected
client.video.findMany({ orderBy: { search: 'asc' } }); // rank only
client.video.findMany({ where: { search: { contains: 'x' } } }); // no string ops
client.video.create({ data: { search: 'x', … } }); // DB-generated
type Bad = TsVector<Video, { url: 'Z' }>; // bad weight
type Bad2 = TsVector<Video, { id: 'A' }>; // numeric source
type Bad3 = TsVector<Video, { nope: 'A' }>; // unknown key
```

## Decisions

| Decision            | Choice                                       | Why                                                                                                           |
| ------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Declaration         | Checked sources + weights on the tag         | Typos in source keys are compile errors; the weights map doubles as the ranking config.                       |
| Source constraint   | String-valued or `Json` columns              | `to_tsvector` speaks text and jsonb; branded strings (UUID, Enum, Unique) pass — they are text.               |
| Query flavor        | websearch only                               | Safe on raw user input, never throws, covers phrases/OR/negation. Other constructors via `$execute`.          |
| Rank spelling       | `{ rank: query, dir }` at the column key     | The distanceFrom template: self-contained, no hidden `where` coupling, rank-without-filter expressible.       |
| Read/write surface  | Filter/order-only, never selected            | The tsvector text form is useless to apps; excluding it keeps results clean.                                  |
| Language            | Not on the tag — runtime metadata            | DDL/introspection territory; for translated sources the row's lang decides.                                   |
| i18n sources        | Full interaction — vector rides shadow table | Searching translated content in the reader's language is the honest behavior; per-row lang picks the stemmer. |
| Carrier             | The bare tag                                 | No value shape exists to carry; forced the `Unwrap` hard-stop branch (see Approach).                          |
| `omit`/picker knobs | Rejected (`SelectScalarFields` exclusion)    | Dead knobs are rejected, not ignored — the `pruned`/`lang` precedent.                                         |
| `distinct`/`by`     | `by` unguarded; `distinct` excludes search   | `by` is legal SQL, no trap; `DISTINCT ON` compares the serialized lexeme list — the bare-`ORDER BY` trap.     |

## Edge cases

- **Nullable text sources** stay legal (`NonNullable` rescue); the generated
  column coalesces them (`coalesce(col, '')`) — runtime DDL concern.
- **`isNull` on the search column**: kept — a tsvector column can be nullable in
  principle (sources all NULL, no coalesce).
- **Weights are per-source, not per-lexeme**: one weight per source column
  (Postgres's `setweight` model); a source in two weights is unspellable (object
  keys are unique) — correct by construction.
- **The `Sources` tag parameter is documentation**: nothing consumes it;
  renaming a source column without updating the map is a compile error, which is
  the point.
- **`Json` sources index the whole document** (`to_tsvector(jsonb)` walks all
  string values); per-path weighting inside a Json shape isn't expressible —
  declare a dedicated column if it matters.
- **Multiple search columns per model** are legal (e.g. title-only vs.
  full-body) and filter/rank independently.
- **`UnwrapModel`'s `unwrapped` registration** carries the bare tag for a search
  column — harmless, that slot is never consumed.
- **A plain (non-generated) search column** — filled by a trigger, Django's
  `SearchVectorField`, an app's own `UPDATE … SET fts = to_tsvector(…)` — is
  `TsVector<Model>` (no parsed sources) and works for filters and rank. cosmo
  never writes one: a payload naming a search column is refused as
  `invalid-query` before any SQL, on every write verb (B359; the types take
  none). So a `NOT NULL` one with no default, no generated expression and no
  `BEFORE INSERT` row trigger fails every `create` on its model; `pull` says so
  at pull time, naming the generated-column and trigger ways out.
- **Search inside nested relation reads**: `where` on a nested relation gets the
  same branch — searching a related model's column works wherever a `Where<Ref>`
  appears.

## Interactions

- **`i18n.md`**: the deep one — see Approach. The shadow-table vector also means
  `$deleteTranslation` removes that lang's search surface with the row, for
  free.
- **`postgis.md`**: the rank `orderBy` is the distance `orderBy` shape with a
  string argument; the never-plain-sort stance transfers.
- **`scalars.md`**: first carrier-is-tag family — the recipe's "explicit
  `Unwrap` branch" rule now has a stronger form: any new parameterized or
  bare-carrier tag needs its own branch (see the hard-stop bug).
- **`custom-columns.md`**: owns headline/snippet and rank-as-a-value
  (`CustomSql` with the query as args).
- **`views.md`**: a search column on a view is type-legal and read-path-only
  anyway — no interaction needed.

## Runtime notes

- DDL/introspection owns the generated column expression
  (`setweight(to_tsvector(cfg, coalesce(col, '')), 'A') || …`), the GIN index,
  and the lang→regconfig metadata mapping. `pull` recovers the mapping from the
  expression's config args when every `to_tsvector` call agrees on one
  recognized shape: a `'name'::regconfig` literal, or a
  `CASE <langcol> WHEN '<lang>' THEN '<name>'::regconfig … ELSE
  '<name>'::regconfig END`
  (per-lang map + default). Anything else records no config and query building
  defers to the server's `default_text_search_config`.
- Query building (`websearch_to_tsquery` invocation, rank normalization
  constant) follows the contracts stated above.
- Dictionary/synonym/stopword configuration is pure DDL — not modeled here.
