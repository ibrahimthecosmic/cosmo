# Custom columns — parameterized app resolvers (batched) and SQL expressions

## Overview

`Custom<T>` is a column the database doesn't own — selectable, excluded from
payloads. This spec defines where its value comes from, how it takes parameters,
and how it avoids one external call per row, via **two flavors sharing one args
convention**:

- **`Custom<T, Args>`** — an **app resolver**: async application code the client
  is configured with. Batched **by construction** — one resolver call per query,
  rows in / values out — so selecting it for a 500-row page costs one Facebook
  API call, not 500. Never filterable or orderable: the value doesn't exist in
  SQL.
- **`CustomSql<T, Args>`** — a **SQL expression** the client is configured with
  (a parameterized fragment interpolated into the query). Gets the full surface:
  opt-in select, `where` through the value type's operator set, and `orderBy` —
  args required at every site. Realizes the computed distance `postgis.md`
  defers.

Both are **always opt-in**: never in default reads, so a plain `findMany` never
implies an external round-trip or a hidden expression evaluation.

## Goals

- **Args on the tag**: `Custom<number, { withUserId: number }>` — the
  declaration owns the parameter shape; every use site (select, and for
  CustomSql where/orderBy) requires exactly those args, compile-checked.
  `Args = never` (default) means argless.
- **Opt-in selection**: argless columns select with `true`; args-bearing columns
  select with `{ args }` — `true` alone is rejected, so a required parameter
  can't be skipped.
- **The batched resolver contract**: `resolve(rows, args)` returns `Value[]`,
  positionally aligned (`values[i]` belongs to `rows[i]`). One call per query
  regardless of row count; per-row computation is `rows.map`.
- **Select-shaped deps**: a resolver declares what it needs — scalar columns
  _and relations_ — and the runtime fetches deps even when the caller's select
  didn't ask for them (never leaked into the caller's result). Rows are typed
  from deps and always carry the primary key.
- **Typed client configuration**: `CustomConfig<Models>` — only models with
  custom columns appear, every declared column must be configured, and
  value/args types are enforced against the declarations.

## Non-goals

- **No filtering/ordering on app resolvers** — not a restriction but a fact: the
  value is computed after the query runs. Typed away (`never`-blocked), not
  runtime-errored. A value that must be filterable must be `CustomSql` (or a
  real column).
- **No resolver-on-resolver deps**: `deps` excludes the model's own app-resolver
  columns — resolution order would become a runtime graph problem. (`CustomSql`
  keys stay legal in deps: SQL computes them.)
- **No SQL expression in the type layer**: the fragment lives in client config
  (`CustomSqlResolver`), not the tag — a type-level SQL string would be
  unverifiable documentation.
- **No aggregates over app resolvers, nor over an args-bearing `CustomSql`**:
  excluded from the `_min`/`_max`/`_avg`/`_sum`/`_count` pickers — the DB never
  sees a resolver's value, and an aggregate has nowhere to pass args. An argless
  `CustomSql` **does** aggregate (B349, 2026-10-07; this reverses the 2026-09-25
  closure that sent every such case to a generated column): `by` already took
  it, so grouping by an expression but not summing one was an arbitrary hole,
  and "revenue per facility" — `sum(slots * price)` — is the canonical aggregate
  query. `_avg` / `_sum` take a `number` or `bigint` carrier, `_min` / `_max`
  also `string` and `Date`, typed like a real column of the carrier
  (`AggCustomSqlKey`). The live footprint is the whole table, as in `where`.
  Relation aggregates still refuse custom columns (relation-aggregates.md §
  Deferred). A generated column stays the answer for an exact `numeric` sum, an
  index, or column-level live narrowing.
- **No per-query ad-hoc computed fields** (Prisma `$extends`-style `addSelect`):
  every custom column is declared in the model. (One-off raw _predicates_ and
  _order expressions_ are `where.$sql` / `orderBy.$sql` — `raw-sql.md`; a
  selectable expression is always a declared `CustomSql`.)
- **No caching/memoization semantics** — a runtime may cache resolver output;
  the type layer doesn't constrain it.

## Approach

### Tags and taggers (`core.ts`)

```ts
export type CustomTag<Args = unknown> = { __custom: true; __customArgs: Args };
export type CustomSqlTag<Args = unknown> = {
  __customSql: true;
  __customSqlArgs: Args;
};

export type Custom<Type, Args = never> = Type & CustomTag<Args>;
export type CustomSql<Type, Args = never> = Type & CustomSqlTag<Args>;

export type CustomKey<Model> = KeyOfType<Model, CustomTag>;
export type CustomSqlKey<Model> = KeyOfType<Model, CustomSqlTag>;
```

Tag defaults are wide (`unknown`) so concrete tags match the bare names in
membership checks; `Args = never` on the taggers is the argless marker
(`[Args] extends [never]` is the branch every surface takes). Both tags join
`Tag`, join `Scalar` via their bare names (object-carried custom values classify
as scalars, not relations — the Bytes rule), join `UntranslatableTag` (computed
columns aren't value columns; i18n derivation skips them), and get explicit
parameterized-tag `Unwrap` branches.

### Selection (`inputs.ts`, `results.ts`)

The `Select` mapped type branches before the `Scalar` check (`NonNullable`
rescues nullable custom columns):

```ts
: NonNullable<Model[Key]> extends CustomTag<infer A>
  ? ([A] extends [never] ? true : { args: A })
: NonNullable<Model[Key]> extends CustomSqlTag<infer A>
  ? ([A] extends [never] ? true : { args: A })
```

`DefaultResult` omits both key families; `SelectScalarFields` excludes them too
— `omit`-ing a column never in a default result is a dead knob. Selected columns
resolve through `Unwrap` to their plain carrier in results, like any scalar.

### Filtering and ordering (`inputs.ts`)

App resolvers are `never`-blocked in `WhereCondition` and `OrderByScalar` —
before the plain-unwrap fallthrough, which would otherwise leak the carrier's
operators (a `Custom<number>` must not get `NumberOperators`).

`CustomSql` filters through the operator set its **plain value type** implies,
args intersected in when declared:

```ts
type CustomSqlOperators<V> = [V] extends [string] ? StringOperators
  : [V] extends [number] ? NumberOperators<number>
  : [V] extends [bigint] ? NumberOperators<bigint>
  : [V] extends [boolean] ? { eq?: boolean; neq?: boolean }
  : [V] extends [Date] ? DateOperators
  : never;

type CustomSqlCondition<V, Args> = [Args] extends [never]
  ? CustomSqlOperators<V>
  : CustomSqlOperators<V> & { args: Args };
```

An argless `CustomSql` also takes the plain-value shorthand of its carrier
(`CustomSqlPlain`: `year: 2012` for `{ eq: 2012 }`; a `Date` or its text for a
`Date`), as a column does (B341). An args-bearing one keeps the operator object,
which is where its args go.

**Operand casts (B341).** An expression has no column type: `generate` writes
its `pgType` empty, and every cast the compiler derived from it was empty —
`= any($1::[])` for `in` / `notIn` on every carrier, `>= $1::` for every `Date`
operator. The operand's cast comes from the carrier instead
(qualify.ts#filterCast): `text`, `float8` (a `number` operand is cast too, so a
fraction against an integer expression compares rather than failing integer
input), `int8`, `bool`. A `Date` operand takes no cast: it binds as the
pseudo-type `unknown` (OID 705), so Postgres reads the text as the expression's
own type — the instant against a `timestamptz`, the UTC wall clock against a
naive `timestamp`, the UTC day against a `date`, each the way the decode reads
it back — and the driver, which serializes by the type it was given, sends the
text as is. An `in` list binds the same way, as an array of the expression's
type. And the expression is parenthesised wherever it is used
(context.ts#colRef), so a cast or operator after it — the decode's `::text` —
binds to the whole expression, not its last operand.

CustomSql carriers are **unbranded on purpose** — a computed expression has no
column tags of its own; `CustomSql<UUID>` or `CustomSql<Geometry<…>>` is not a
supported spelling (the dispatcher returns `never`). Ordering follows the same
split: argless `CustomSql` orders with plain `SortDir | SortInput`; args-bearing
ones use `{ args, dir }` at the column key (the `distanceFrom` shape).

### The resolver contract (`client.ts`)

```ts
export type DepsSelect<Model> = Omit<Select<Model>, CustomKey<Model>>;

export type CustomResolver<
  Model,
  Value,
  Args = never,
  Deps extends DepsSelect<Model> | undefined = undefined,
> = {
  deps?: Deps;
  resolve(
    rows: (
      & UnwrapModel<PKeyPart<Model>>
      & Result<Model, Deps extends Select<Model> ? Deps : undefined>
    )[],
    args: Args,
  ): Promise<Value[]> | Value[];
};

export type CustomSqlResolver<
  Args = never,
  Keys extends string = never,
  Props = never,
> =
  | {
    // a postgres.js fragment; `col` qualifies the row's own columns (B93)
    sql(sql: Sql, args: Args, col: (prop: Props) => Fragment): Fragment;
    reads?: readonly Keys[];
    pure?: false;
  }
  | {
    // B96: the args arrive as bound parameters; the compile is cached
    sql(
      sql: Sql,
      args: BoundArgs<Args>,
      col: (prop: Props) => Fragment,
    ): Fragment;
    reads?: readonly Keys[];
    pure: true;
  };
export type BoundArgs<Args> = { [K in keyof Args]: Fragment };
```

Three deliberate moves (rationale in Decisions): rows always intersect the PK
row (the registry's assignability seam, below); `deps` is `Select`-shaped minus
the model's own app-resolver keys (nested relations still expose _their_ custom
columns — a runtime must reject those, top-level-only enforcement); and argless
resolvers just omit the second parameter (`args: never` is satisfied by a
shorter signature, no conditional overload needed).

Execution contract for the runtime: run the query; if any selected custom column
exists, fetch its deps alongside (deduplicated across resolvers, never leaked
into the caller's result); call each selected column's resolver **once** with
all rows and the select-site args; `values[i]` merges into `rows[i]`; a length
mismatch or resolver throw fails the query. Nested relation reads that select
custom columns batch **per relation level** — one resolver call per parent
query, not per parent row.

### The registry (`client.ts`)

```ts
export type CustomConfig<M extends ModelsCombined> = {
  [/* only models with custom columns; key filtered via `as` */]: ModelCustomConfig<…>;
};
// per model:
{
  resolvers: { [Col in CustomKey<Model>]: /* deps? + resolve() */ };
  expressions: { [Col in CustomSqlKey<Model>]: CustomSqlResolver<ArgsOf<Col>> };
}
```

Both maps are **total** — every declared column must be configured. The registry
can't quantify over each entry's `Deps` (TS has no existentials), so `resolve`
types rows as the one guaranteed shape — **the PK row** — via **method syntax**,
which `strictFunctionTypes` checks bivariantly: a deps-precise `CustomResolver`
(rows extending the PK row) assigns cleanly, while `Value`/`Args` stay exactly
checked. The type layer alone types inline rows as the PK row (still enough to
key an external API call, the common case); `defineCustom` (`class-statics.md`)
is the generic function that infers `Deps` per entry, so a block written through
it gets deps-typed rows inline — with or without a class.

### Reading other tables

_Added 2026-09-25 (B90)._ A `CustomSql` fragment that reads another table names
it: `CustomSqlResolver<Args, Keys>` takes `reads?: readonly Keys[]`, where the
registry supplies `Keys` as its model keys (`keyof M & string`), so a table name
where a model key belongs is a compile error. `Keys` defaults to `never`: a
resolver annotated without the registry (`CustomSqlResolver<Args>`) names no
reads, which is what keeps it assignable to every registry's slot.
`createClient` refuses a `reads` that is not a list of model keys.

The runtime records each named model's table as one more scope reading every
column wherever the column compiles — projection, predicate or order — exactly
as `raw-sql.md` "Reading other tables" does for `$sql`. Without it the footprint
saw only the model's own table (widened to `'all'` by the rule above), and a
live query or cached read over the column went stale on the other table's
writes.

The fragment names its own row's columns unqualified (see the rules in
`docs/custom-columns.md`), so inside a subquery a name the inner table shares
resolves to the inner table. _Added 2026-09-25 (B93):_ the expression's third
argument is `col`, `$sql`'s helper over the same scope — `colRef`, so the
reference is qualified to the use site's alias (the root's, an include's, a
relation filter's) and routes a translated prop to the i18n lateral. The
registry types its props as `RawColumnProp<Model>` (real columns: no `Custom`,
no `CustomSql`) through a third `Props` parameter, which defaults to `never` for
the reason `Keys` does. `Props` is a plain props union rather than the model: TS
measures a type argument's variance, and a model fed through `RawColumnRef`'s
conditional measures as covariant, so a resolver annotated without it stopped
assigning to the registry's slot. The read set is unchanged: using the
expression already widens its table to every column.

### Pure expressions

_Added 2026-09-25 (B96)._ A query that reaches a `CustomSql` column used to
bypass the statement cache unconditionally (`statement-cache.md`): the builder
received its args as raw values and interpolated them into the text, where the
cache — which re-binds a hit's values by their path in the query — never saw
them become parameters. Measured on the bench fixture, a hit costs 7.4 µs and
the compile it replaces 50–320 µs, so every call over such a column paid the
compile. `pure: true` is the author's promise that the fragment's **text**
depends on which args are present, never on their values, and the runtime acts
on it (`context.ts#expressionArgs`):

- Each arg is handed over as `param(ctx, [...argsAt, key], value)` — a
  placeholder recorded at the arg's path in the query
  (`select.distance.args.
  from`, `where.distance.args.from`,
  `orderBy.distance.args.from`), so a hit binds the next call's value there. The
  call sites pass that path; the compile is kept.
- A **plain-object** arg (anything the shape key files as `{·}`: not null, an
  array, a date or bytes) is bound as its JSON text. The driver sends a plain
  object as `[object Object]`, so an unpure builder had to stringify it, which a
  pure one cannot do to a parameter it only interpolates; JSON text is what
  `ST_GeomFromGeoJSON` and a `::jsonb` cast take (probed: a text parameter
  resolves `ST_GeomFromGeoJSON`'s overloads).
- An absent arg stays absent and a present one is a value of the shape: its
  default marker (sign, zero, one, type — `cache.ts#markerOf`) splits entries as
  for every recorded value, so presence may steer the text and the rare value
  class does no harm.
- `args` that is not a plain object — an untyped caller's array — has no per-key
  paths: the builder gets it raw and the compile bypasses, as before.
- Typed: the `pure: true` arm hands the builder `BoundArgs<Args>`, every arg a
  `Fragment`, so computing from a value (`args.from.coordinates`) is a compile
  error — the same promise the runtime relies on. `createClient` refuses a
  `pure` that is not a boolean.

What stays with the author: that the text does not depend on a value through a
path the types cannot see (a closure, a cast back to the value). Shadow mode
(`statement-cache.md` "Differential mode") compiles fresh beside every hit and
throws on a text or parameter difference, which is the check to run a pure
expression under once. The read cache (`read-cache.md`) caches `CustomSql` reads
with or without `pure`; what changes for it is that its per-read compile becomes
a hit.

### Model-author syntax and client surface

```ts
interface User {
  totalFBFriends: Custom<number>; // argless app resolver
  mutualFriends: Custom<number, { withUserId: number }>; // parameterized
}

interface Place {
  location: Geography<'Point'>;
  distance: CustomSql<number, { from: GeoArg<4326> }>; // ST_Distance(location, from)
}

// Selection: argless with `true`, parameterized with { args }
const users = await client.user.findMany({
  select: {
    id: true,
    totalFBFriends: true,
    mutualFriends: { args: { withUserId: 7 } },
  },
});
users; // → rows typed { id, totalFBFriends: number, mutualFriends: number }

// Default reads never imply the round-trip
const all = await client.user.findOne({});
all!.totalFBFriends; // does not exist

// CustomSql: full surface, args at every site
await client.place.findMany({
  select: { id: true, distance: { args: { from: here } } },
  where: { distance: { args: { from: here }, lt: 5000 } },
  orderBy: { distance: { args: { from: here }, dir: 'asc' } },
});

// Configuration
const config: CustomConfig<Models> = {
  user: {
    resolvers: {
      totalFBFriends: {
        resolve: async (rows) => {
          const counts = await fbApi.friendCounts(rows.map((r) => r.id));
          return rows.map((r) => counts[r.id]); // values[i] ↔ rows[i]
        },
      },
      mutualFriends: {
        deps: { Friends: { select: { id: true } } },
        resolve: (rows, args) =>
          rows.map((r) => mutualCount(r.Friends, args.withUserId)),
      },
    },
  },
  place: {
    expressions: {
      distance: {
        // The GeoJSON arg binds as its JSON text only under `pure` (B96);
        // without it the builder gets the object and must stringify it.
        pure: true,
        sql: (sql, args) =>
          sql`ST_Distance(location, ST_GeomFromGeoJSON(${args.from}))`,
      },
    },
  },
};

// Compile errors:
client.user.findOne({ select: { mutualFriends: true } }); // args required
client.user.findOne({ select: { totalFBFriends: { args: {} } } }); // argless
client.user.findMany({ where: { totalFBFriends: { gt: 5 } } }); // resolver ∉ SQL
client.user.findMany({ orderBy: { totalFBFriends: 'desc' } }); // resolver ∉ SQL
client.place.findMany({ where: { distance: { lt: 5000 } } }); // args required
client.user.findOne({ omit: { totalFBFriends: true } }); // dead knob
// registry: a missing resolver, a model without customs, deps naming a
// resolver column, a resolver returning the wrong value type — all rejected.
```

The colocated form — the same per-model slice declared as a static on a shape
class and assembled with `customFrom` — is `class-statics.md` (M10); it produces
this registry and changes nothing below.

## Decisions

| Decision           | Choice                                   | Why                                                                                                                |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Flavors            | Both in one spec: `Custom` + `CustomSql` | Share the args/select machinery, split cleanly on "does the value exist in SQL".                                   |
| Value source       | Client config, keyed by declaration      | The model owns shape (type, args); the config owns behavior (resolver/fragment); the tag stays runtime-agnostic.   |
| Selection          | Always opt-in, both flavors              | A default read must never imply an external call or hidden expression.                                             |
| Resolver shape     | Batched-only                             | One signature; O(N) solved by construction; per-row convenience is `rows.map`.                                     |
| Result alignment   | Positional (`values[i] ↔ rows[i]`)       | The dataloader convention; a PK-keyed Map would demand PK serialization semantics types can't check.               |
| deps               | Select-shaped, relations included        | A column may need relational data; reusing `Select` means zero new query-shape machinery.                          |
| deps × resolvers   | Own app-resolver keys excluded           | Resolver-on-resolver turns resolution into a dependency graph; `CustomSql` deps stay legal.                        |
| Rows baseline      | PK row always present                    | The runtime needs row identity to merge results; a typed guarantee doubles as the registry's assignability seam.   |
| Args spelling      | `{ args }` beside operators / `dir`      | One convention across select, where, and orderBy.                                                                  |
| CustomSql carriers | Plain value types only, unbranded        | Operator dispatch is by value type; branded carriers would need the full family matrix for a corner case.          |
| Registry           | Total, filtered to models with customs   | An unconfigured column is a guaranteed runtime error; an entry for a customless model is a dead knob.              |
| Registry rows      | PK row + method-syntax bivariance        | TS has no existentials to correlate each entry's deps with its rows; the PK row is the honest lower bound.         |
| Aggregates         | Excluded                                 | Post-query values can't aggregate in SQL; an aggregatable derived value is a generated column (closed 2026-09-25). |
| Other tables       | `reads` (model keys), typed by registry  | The footprint cannot see into the fragment; a typed list is the one place the author can say what it reads.        |
| Caching (B96)      | Opt-in `pure`, args as bound parameters  | Only the author knows the text ignores values; typed `Fragment` args make the promise checkable at the call.       |

## Edge cases

- **A Custom over a real column** (B214): a migration adds `users.avatar_url`
  after the entry declared `avatarUrl: Custom<string>`. `string & CustomTag` is
  assignable to the pulled `string`, so tsc takes the override; the resolver
  would shadow the stored column on every read, and a NOT NULL column would fail
  every create on a column cosmo refuses to write. `generate` refuses a Custom
  or CustomSql property whose name the table has a column for, naming the column
  and both ways out (drop the declaration and its resolver or expression, or
  rename the custom column); `pull` prints the same line, read from the entry's
  text, when it emits such a column (`src/cli/drift.ts`). A column with a
  default is `Auto`, which tsc already rejects.

- **Nullable custom columns** (`Nullable<Custom<number>>`): the value type keeps
  `| null` through `Unwrap`; selection still requires `NonNullable` at the tag
  check.
- **Argless `CustomSql` in orderBy** keeps plain `SortDir | SortInput` — no
  argument, no object shape.
- **`args` collisions with operator names** can't happen: no operator set has an
  `args` member.
- **Custom columns in nested relation selects** work — `Select<Ref>` is the same
  type at every depth; batching is per relation level.
- **`_count`/`distinct`/`by` and custom columns**: aggregate pickers and `omit`
  exclude them (dead knobs). `by` takes an argless `CustomSql` (B253): the group
  is its expression, the result key typed from its carrier — a per-day count is
  `by: ['day']` over `CustomSql<Date>` of `date_trunc('day', created_at)`; an
  app `Custom` (it resolves in the application) and an argumented `CustomSql`
  (`by` has nowhere to pass its args) are excluded (`GroupByKey`). `distinct`
  excludes custom keys (`DistinctKey`, `query.ts`): an app resolver never
  reaches SQL, so `DISTINCT ON` it is unimplementable, not merely odd.
- **Two custom columns selected at once**: independent resolver calls; deps
  deduplicated by the runtime, not the types.
- **Resolver throw / length mismatch**: fails the whole query (silently nulling
  an explicitly selected column would lie). `continueOnError` belongs to bulk
  mutation streaming, not here.
- **Subscriptions**: a live query re-runs its resolvers on every re-emit — the
  runtime should document the cost.
- **`Revision`-style polymorphic models**: custom columns resolve like any other
  — deps select what the model declares.

## Interactions

- **`postgis.md`**: `Place.distance` realizes the deferred computed-distance
  case. (Rank-as-a-value from `full-text-search.md` is the same shape.)
- **`i18n.md`**: both tags are untranslatable. A resolver's deps may select
  translated columns; rows then carry the lang-resolved values for the query's
  `lang`.
- **`soft-delete.md` / `views.md`**: custom columns ride reads unchanged —
  soft-delete filtering happens before rows reach a resolver; view models may
  declare custom columns.
- **`transactions.md`**: `CustomSql` runs inside the query and rides the
  transaction connection; app resolvers run outside SQL entirely.
- **`subscriptions.md`**: states the re-emit semantics for resolver-bearing
  queries — resolvers re-run on every refresh; the subscription's throttle
  window is the cost lever (see edge cases).

## Metadata and codegen (`cli.md` / `metadata.md`)

- **The metadata records a kind flag only** — `custom: 'app' | 'sql'` on the
  column entry. That is everything the runtime needs to route: `app` never
  appears in SQL and resolves through `CustomConfig`; `sql` interpolates the
  configured fragment. `Args` and value types are compile-time contracts and are
  deliberately absent from the artifact.
- **Custom columns live in the user-owned entry file** (the split-file
  round-trip convention in `cli.md`): they don't exist in the database, so
  `pull` never sees or touches them; `generate` picks them up from the final
  interfaces like any other tagged member.

## Runtime notes

- Scheduling policy — deps deduplication, resolver concurrency, caching, retry —
  is entirely a runtime decision.
- The SQL fragment's correctness (that `expressions.distance.sql` really yields
  a `number`) is a runtime contract; the type layer pins only arity and args.
- Codegen for resolver stubs, and any `$extends`-style dynamic column
  registration, are not modeled.
