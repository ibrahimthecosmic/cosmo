// Result types: the shape returned for a query (select / include / omit),
// aggregate and group-by results, plus subscription / paginated-result surfaces.
import type { NonUndefined } from 'utility-types';
import type { IEventEmitter, Listener } from 'tseep';
import type {
  BelongsToTag,
  CustomKey,
  CustomSqlKey,
  DecimalTag,
  DeletedAtKey,
  HiddenKey,
  RelationPart,
  Scalar,
  ScalarPart,
  TsVectorKey,
  Unwrap,
  UnwrapModel,
} from './core.ts';
import type {
  Include,
  OmitFields,
  Select,
  SelectOmitInclude,
  UniqueWhere,
} from './inputs.ts';

// ---------------------- Result -------------------------

// The branded lazy promise every Promise-returning model query method returns
// (specs/transactions.md). Awaiting reads exactly as before; the brand exists
// so the batch $transaction can demand not-yet-dispatched queries — a bare
// Promise has already executed by construction. Execution contract:
// construction does not dispatch; dispatch happens once, on whichever comes
// first — .then/await, or adoption by a batch $transaction, which re-routes
// the query onto the transaction's connection. $refresh, $commit/$rollback/
// $savepoint and the i18n management verbs stay plain Promise: commands, not
// queries.
// The brand is a symbol the barrel does not export (B225): a string key
// (`__queryPromise`) showed in every query's autocomplete beside `then` and
// `toSQL`, and was a name a consumer could come to depend on. Type-only — at
// runtime the batch $transaction recognizes a query by a symbol of its own.
declare const queryPromiseBrand: unique symbol;

export interface QueryPromise<R> extends Promise<R> {
  readonly [queryPromiseBrand]: true;
  /** The statement this query would send — text with `$n` parameters and
   * the parameter values in order — compiled without executing
   * (specs/observability.md). */
  toSQL(): CompiledSql;
}

/** What `toSQL()` returns and what the query hook reports. */
export type CompiledSql = { text: string; params: readonly unknown[] };

/** A streaming read (specs/streaming-reads.md): the array form's rows one at
 * a time over a server-side cursor. Lazy — nothing is dispatched until the
 * first `next()`; `break`/`return` closes the cursor. Not a Promise, so a
 * batch $transaction cannot adopt it (use the callback form). */
export interface RowStream<R> extends AsyncIterable<R> {
  /** The statement the stream walks — the array form's, verbatim. */
  toSQL(): CompiledSql;
}

/** A result row as its own keys (B175): what an editor's hover and an
 * error message print. Without it the row read as the alias chain that built
 * it — `UnwrapModel<Omit<ScalarPart<ResolveMembers<Models, Author>>, …>>` —
 * and never showed a column. Distributes, so a discriminated row stays a
 * union of its arms. */
type Flat<T> = T extends unknown ? { [K in keyof T]: T[K] } : never;

// The default (no `select`) row shape: every scalar column except `Custom<T>`
// ones — computed / externally-sourced columns are opt-in via explicit
// `select`, so a plain read never implies the external round-trip — TsVector
// columns, which are filter/order-only and never in any result
// (specs/full-text-search.md), and `Hidden<T>` ones, which a read reaches
// only by naming them (specs/hidden-columns.md). Every surface built on the
// default row inherits all three exclusions.
type DefaultResult<Model> = Flat<
  UnwrapModel<
    Omit<
      ScalarPart<Model>,
      | CustomKey<Model>
      | CustomSqlKey<Model>
      | TsVectorKey<Model>
      | HiddenKey<Model>
    >
  >
>;

// Resolve one relation entry of a `select`/`include` object: `true` (or any
// non-query value) yields the relation's default shape; a nested query
// recurses through `Result`.
type SubResult<Ref, Q> = Q extends SelectOmitInclude<Ref> ? Result<
    Ref,
    Q['select'] extends Select<Ref> ? Q['select'] : undefined,
    Q['omit'] extends OmitFields<Ref> ? Q['omit'] : undefined,
    Q['include'] extends Include<Ref> ? Q['include'] : undefined
  >
  : DefaultResult<Ref>;

// A nullable to-one relation (`HasOne<Nullable<Ref>>`) keeps its `| null` in
// the result — the row can be absent at runtime. So does one whose target is
// soft-deletable (B332): a deleted target reads `null`
// (specs/soft-delete.md), so `comment.Author.name` compiled and threw on the
// first comment whose author was deleted. `withDeleted: true` on the
// relation reads it whatever its state, and keeps it non-null.
type ResolveRelation<Value, Q> = Value extends Array<infer T>
  ? SubResult<Unwrap<T>, Q>[]
  :
    | SubResult<NonNullable<Unwrap<Value>>, Q>
    | (null extends Unwrap<Value> ? null
      : SoftDeletedNull<NonNullable<Unwrap<Value>>, Q>);

type SoftDeletedNull<Ref, Q> = [DeletedAtKey<Ref>] extends [never] ? never
  : Q extends { withDeleted: true } ? never
  : null;

// Relation `_count` (specs/aggregates.md): resolve the pseudo-field to a
// number per counted relation; `true` counts every list relation. Filtered
// entries narrow the counted rows, not the type.
type ListRelationKey<Model, _RelPart = RelationPart<Model>> = {
  [K in keyof _RelPart]: _RelPart[K] extends Array<unknown> ? K : never;
}[keyof _RelPart];

type ResolveCount<Model, Arg> = Arg extends true
  ? { [K in ListRelationKey<Model>]: number }
  : Arg extends { select: infer S } ? { [K in keyof S]: number }
  : never;

// Relation aggregates (specs/relation-aggregates.md "Projection"): one value
// per picked column, typed as `aggregate()` types it over a set that can be
// empty — an empty relation, or one whose values are all NULL, is `null`.
// `_avg` is a number (a Decimal column keeps its exact string carrier);
// `_sum` keeps the column's width, `_min` / `_max` its type.
type RelationAggBlock = '_avg' | '_sum' | '_min' | '_max';

type RelationAggValue<Ref, K, Block> =
  | (K extends keyof Ref
    ? Block extends '_avg'
      ? NonNullable<Ref[K]> extends DecimalTag ? string : number
    : NonNullable<Unwrap<Ref[K]>>
    : never)
  | null;

type ResolveAgg<Model, Block, Arg> = Arg extends { select: infer S } ? {
    [R in keyof S]: R extends keyof Model
      ? Model[R] extends Array<infer Ref>
        ? { [K in keyof S[R]]: RelationAggValue<Ref, K, Block> }
      : never
      : never;
  }
  : never;

// A row's columns and relations are mapped over the model's own keys,
// filtered by the select (B201): a key remapped with `as` keeps its link to
// the declaration, so go-to-definition from `row.title` lands on the model's
// `title`, and find-references on a column lists the rows that read it. A
// mapping over the select's keys linked the row to the query literal instead.
// The `_count` and relation-aggregate blocks are the select's own.
//
// What a pick says about its key (B342): `'always'` when the key is required
// and its value can be neither `false` nor `undefined` — the row has it;
// `'never'` when it can only be those — the row does not; `'maybe'` for the
// rest — a `boolean`, an optional key (a conditional spread, a wide
// `Select<Model>` parameter) — and the row has it optionally. The runtime
// takes `false` as "not picked", so a row never claims a key it may lack.
type Picked<Q, Key> = Key extends keyof Q
  ? [Exclude<Q[Key], false | undefined>] extends [never] ? 'never'
    // An optional key: the empty object has it (`{}`, deliberately — the
    // lint rule's "any non-nullish" reading is the point here).
    // deno-lint-ignore ban-types
  : {} extends Pick<Q, Key> ? 'maybe'
  : [Q[Key]] extends [Exclude<Q[Key], false | undefined>] ? 'always'
  : 'maybe'
  : 'never';

/** A pick's value with its "not picked" members gone. */
type PickArg<Q, Key> = Exclude<Q[Key & keyof Q], false | undefined>;

type SelectValue<Model, Key extends keyof Model, _Select> = Model[Key] extends
  Scalar ? Unwrap<Model[Key]>
  : ResolveRelation<Model[Key], PickArg<_Select, Key>>;

type PseudoValue<Model, Key, Q> = Key extends '_count'
  ? ResolveCount<Model, PickArg<Q, Key>>
  : Key extends RelationAggBlock ? ResolveAgg<Model, Key, PickArg<Q, Key>>
  : never;

export type SelectResult<
  Model,
  _Select extends Select<Model> | undefined = undefined,
> = _Select extends undefined ? DefaultResult<Model>
  :
    & {
      [
        Key in keyof Model as Picked<_Select, Key> extends 'always' ? Key
          : never
      ]: SelectValue<Model, Key, _Select>;
    }
    & {
      [
        Key in keyof Model as Picked<_Select, Key> extends 'maybe' ? Key : never
      ]?: SelectValue<Model, Key, _Select>;
    }
    & {
      [
        Key in Exclude<keyof _Select, keyof Model> as Picked<
          _Select,
          Key
        > extends 'always' ? Key : never
      ]: PseudoValue<Model, Key, _Select>;
    }
    & {
      [
        Key in Exclude<keyof _Select, keyof Model> as Picked<
          _Select,
          Key
        > extends 'maybe' ? Key : never
      ]?: PseudoValue<Model, Key, _Select>;
    };

type IncludeValue<Model, Key extends keyof Model, _Include> = ResolveRelation<
  Model[Key],
  PickArg<_Include, Key>
>;

/** `Picked`, where the whole pick may be absent (`include: cond ? { … } :
 * undefined`): nothing in it is certain. */
type PickedIn<Q, Key, Absent> = Absent extends true
  ? Picked<Q, Key> extends 'never' ? 'never' : 'maybe'
  : Picked<Q, Key>;

// `Absent`: the include may be `undefined` — every relation it names is
// then optional, so a wide `include?: Include<Model>` in an options bag
// gives optional relations (B342).
export type IncludeResult<
  Model,
  _Include extends Include<Model>,
  Absent = false,
> =
  & {
    [
      Key in keyof Model as PickedIn<_Include, Key, Absent> extends 'always'
        ? Key
        : never
    ]: IncludeValue<Model, Key, _Include>;
  }
  & {
    [
      Key in keyof Model as PickedIn<_Include, Key, Absent> extends 'maybe'
        ? Key
        : never
    ]?: IncludeValue<Model, Key, _Include>;
  }
  & {
    [
      Key in Exclude<keyof _Include, keyof Model> as PickedIn<
        _Include,
        Key,
        Absent
      > extends 'always' ? Key : never
    ]: PseudoValue<Model, Key, _Include>;
  }
  & {
    [
      Key in Exclude<keyof _Include, keyof Model> as PickedIn<
        _Include,
        Key,
        Absent
      > extends 'maybe' ? Key : never
    ]?: PseudoValue<Model, Key, _Include>;
  };

/** The default row after `omit` (B342): a key omitted for certain is gone,
 * one that may be omitted is optional, the rest stay as they were. */
type OmitResult<R, _Omit, Absent> =
  & {
    [K in keyof R as PickedIn<_Omit, K, Absent> extends 'never' ? K : never]-?:
      R[K];
  }
  & {
    [K in keyof R as PickedIn<_Omit, K, Absent> extends 'maybe' ? K : never]?:
      R[K];
  };

// Polymorphic-relation discriminator (specs/polymorphic-relations.md). `Select`/`Include`/`Where` only ever see
// the union's common keys — there's no row yet to know which `Ref` member
// applies when a query is authored. A *fetched* row is a different story: it
// is one concrete value, so if the relation's tag carries a `DiscKey`/
// `DiscMap` pair (`BelongsTo`'s two discriminator params, `core.ts`), the row
// can be rebuilt as a genuine discriminated union and `row[DiscKey] ===
// 'Article'` narrows `row[Key]` the ordinary TypeScript way.

// The relation key on Model carrying a real discriminator, or `never` for
// every ordinary (monomorphic) model — a no-op down the chain. Assumes at
// most one such key per model (true of every model in this codebase); two
// would infer as one unioned "Key" below rather than compound correctly.
type DiscriminatedRelationKey<Model> = {
  [Key in keyof Model]: NonNullable<Model[Key]> extends BelongsToTag<
    unknown,
    unknown,
    unknown,
    unknown,
    unknown,
    unknown,
    infer DiscMap
  > ? [DiscMap] extends [never] ? never : Key
    : never;
}[keyof Model];

// The original select/include argument for `Key` (`true` when unspecified) —
// `Base[Key]` has already lost the query shape by the time it's the merged
// union of every possible member's sub-result, so re-deriving each branch
// needs to re-resolve from the source argument, not slice up that union.
type RelationArg<Model, Key extends keyof Model, _Select, _Include> =
  Key extends keyof _Select ? _Select[Key]
    : Key extends keyof _Include ? _Include[Key]
    : true;

// The discriminator's value on one arm. An enum column extracts its own
// member (see below); a plain `text` column (`taggable_type`, B134) has no
// member to extract — `Extract<string, 'Article'>` is `never` — so the arm
// takes the map key itself.
type DiscValue<Column, Variant> = [Extract<Column, Variant>] extends [never]
  ? Variant & Column
  : Extract<Column, Variant>;

type ApplyDiscriminatedRelation<Model, Key extends keyof Model, Base, Arg> =
  NonNullable<Model[Key]> extends BelongsToTag<
    unknown,
    unknown,
    unknown,
    unknown,
    unknown,
    infer DiscKey extends PropertyKey,
    infer DiscMap
  > ? [DiscMap] extends [never] ? Base
    : DiscKey extends keyof Base ? Key extends keyof Base ? {
          // `Extract<Base[DiscKey], Variant>` (not the bare `Variant` map key)
          // is load-bearing: a string-enum member is assignable to its own
          // literal ('Article' extends RevisionTable ✕ narrowing wouldn't fire
          // off a bare literal — RevisionTable.Article extends 'Article' ✓),
          // so extracting recovers the real, narrowable enum member.
          [Variant in keyof DiscMap]:
            & Omit<Base, DiscKey | Key>
            & Record<DiscKey, DiscValue<Base[DiscKey], Variant>>
            & Record<Key, ResolveRelation<DiscMap[Variant], Arg>>;
        }[keyof DiscMap]
      : Base
    : Base
    : Base;

type CorrelateDiscriminator<Model, Base, _Select, _Include> =
  DiscriminatedRelationKey<Model> extends infer Key extends keyof Model
    ? [Key] extends [never] ? Base
    : ApplyDiscriminatedRelation<
      Model,
      Key,
      Base,
      RelationArg<Model, Key, _Select, _Include>
    >
    : Base;

export type Result<
  Model,
  _Select extends Select<Model> | undefined = undefined,
  _Omit extends OmitFields<Model> | undefined = undefined,
  _Include extends Include<Model> | undefined = undefined,
  _Result = SelectResult<Model, _Select>,
  _Omitted = [_Omit] extends [undefined] ? _Result
    : OmitResult<
      _Result,
      NonUndefined<_Omit>,
      undefined extends _Omit ? true : false
    >,
  _Combined = [_Include] extends [undefined] ? _Omitted
    :
      & _Omitted
      & IncludeResult<
        Model,
        NonUndefined<_Include>,
        undefined extends _Include ? true : false
      >,
> = Flat<CorrelateDiscriminator<Model, _Combined, _Select, _Include>>;

// ---------------------- the row a query reads (B347) ----------------------

/** Query member `K` of `Q` when it is a `Shape` (or absent), else
 * `undefined`. */
type QueryPart<Q, K extends string, Shape> = K extends keyof Q
  ? Q[K & keyof Q] extends Shape | undefined ? Q[K & keyof Q] : undefined
  : undefined;

/** The row a `findMany` with query `Q` resolves to — the one the client
 * computes for every row-returning verb (`findMany`, `$raw`, a mutation's
 * read-back), from `Q`'s `select`, `omit` and `include`. A generic helper
 * names it in its return type (docs/typing.md "Generic code"). An `any`
 * query reads `any` rows: the projection is unknowable. */
export type FindManyRow<Model, Q> = 0 extends 1 & Q
  // deno-lint-ignore no-explicit-any
  ? any
  : Result<
    Model,
    QueryPart<Q, 'select', Select<Model>>,
    QueryPart<Q, 'omit', OmitFields<Model>>,
    QueryPart<Q, 'include', Include<Model>>
  >;

/** What a `findOne` with query `Q` resolves to: its row, or `null`. */
export type FindOneRow<Model, Q> = FindManyRow<Model, Q> | null;

// Live-query emissions (specs/subscriptions.md emit contract): every `data`
// carries the FULL result of a fresh run of the compiled statement — never a
// delta. `last` is the SETTLED marker: `true` when no further refresh is
// scheduled for this subscription at emit time, `false` when another
// throttle window is already pending (a UI may skip rendering non-settled
// emissions). `error` covers refresh and transport failures and is never
// terminal by itself — reconnects mark the subscription stale and retry.
export type SubscriptionEvents<Q, R> = {
  data: (data: R, last: boolean) => void;
  error: (error: Error) => void;
  patch: (query: Q) => void;
  loading: () => void;
  destroy: () => void;
};

// Delta emissions (specs/subscriptions.md "Delta emissions"): the row
// surfaces (offset and cursor `findMany`) also report how each `data` differs
// from the previous one, by primary key — rows that entered, rows whose
// content changed, and the keys of rows that left. Fired right after `data`
// whenever a `delta` listener is attached; the first delta a listener sees
// lists every row as `added`. Groups have no row identity, so a live
// `groupBy` carries the `PaginatedResult` surface without the event
// (`Key = never`). An `added` / `changed` row always carries its key, even
// when the projection leaves it out (B370): a consumer applies a delta by key.
export interface Delta<Row, Key> {
  added: KeyedRow<Row, Key>[];
  changed: KeyedRow<Row, Key>[];
  removed: Key[];
}

/** A delta row with its key (B370): the row as it is when the projection
 * holds the key, else the row and the key's columns — the selector's
 * required members (its other columns are never-blocked). */
type KeyedRow<Row, Key> = Row extends KeyColumns<Key> ? Row
  : Row & KeyColumns<Key>;

type KeyColumns<Key> = {
  [K in keyof Key as undefined extends Key[K] ? never : K]: Key[K];
};

export type DeltaEvents<Row, Key> = [Key] extends [never] ? Record<never, never>
  : { delta: (delta: Delta<Row, Key>, last: boolean) => void };
// Bulk mutations with `stream: true` (specs/mutations.md): the runtime mutates
// row-by-row inside one transaction, emitting each applied row. On a row
// failure the default is error → rollback → finish(0, false); with
// `continueOnError: true` errors are per-row and survivors commit as
// finish(n, true). `finish` always fires exactly once, last.
export type MutationStreamEvents<R> = {
  data: (row: R, index: number) => void;
  // `index` present for per-row failures; absent for whole-statement failures.
  error: (error: Error, index?: number) => void;
  finish: (count: number, committed: boolean) => void;
};

/** The events, and (B274) the stream as a promise of the rows it applied —
 * resolved on a committed `finish` (with `continueOnError`, the survivors),
 * rejected with the first error on a rolled-back one — and as an async
 * iterable of them, which throws that error at its end. Await or iterate it
 * before its first event: nothing is buffered until one of them is used. */
export type MutationStream<R> =
  & IEventEmitter<MutationStreamEvents<R>>
  & PromiseLike<R[]>
  & AsyncIterable<R>;

export interface Subscription<
  Query,
  Result,
  Events extends Record<string, Listener> = Record<never, never>,
> extends IEventEmitter<SubscriptionEvents<Query, Result> & Events> {
  readonly query: Query;

  /** The last `data` payload, `undefined` before the first (B273). */
  readonly current: Result | undefined;

  /** `current` at once when there is one; else the first `data`. Rejects on
   * an `error` before it, and when the live query is destroyed first. */
  latest(): Promise<Result>;

  patch(query: Omit<Query, 'select' | 'include' | 'omit' | 'subscribe'>): void;

  reload(): void;

  destroy(): void;
}

export interface PaginatedResult<Query, Result, Key = never>
  extends
    Subscription<
      Query,
      { data: Result[]; count: number },
      DeltaEvents<Result, Key>
    > {
  readonly pageSize: number;
  readonly page: number;

  readonly pages: number;
  readonly count: number;

  readonly hasNext: boolean;
  readonly hasPrev: boolean;

  jump(page: number): void;

  next(): void;

  prev(): void;

  first(): void;

  last(): void;
}

// The offset surface opened with `subscribe: { count: false }` (B233): page
// navigation without the total. No `count`/`pages`/`last()`; `hasNext` comes
// from one row the runtime peeks past the page.
export interface UncountedPaginatedResult<Query, Result, Key = never>
  extends
    Subscription<
      Query,
      { data: Result[] },
      DeltaEvents<Result, Key>
    > {
  readonly pageSize: number;
  readonly page: number;

  readonly hasNext: boolean;
  readonly hasPrev: boolean;

  jump(page: number): void;

  next(): void;

  prev(): void;

  first(): void;
}

// The cursor-mode counterpart of PaginatedResult (specs/pagination.md).
// Deliberately no `count`/`pages`/`jump`/`first`/`last`: cursor pagination
// exists to avoid total counts and random access. `hasNext`/`hasPrev` oblige
// the runtime to peek one row beyond the window.
export interface CursorPaginatedResult<Model, Query, Result, Key = never>
  extends Subscription<Query, { data: Result[] }, DeltaEvents<Result, Key>> {
  readonly hasNext: boolean;
  readonly hasPrev: boolean;

  // PKs of the window's first/last rows; null when the page is empty (e.g.
  // the cursor row was deleted or filtered out).
  readonly startCursor: UniqueWhere<Model> | null;
  readonly endCursor: UniqueWhere<Model> | null;

  // Sugar over patching `cursor`: re-anchor at endCursor / startCursor.
  next(): void;

  prev(): void;
}

// Payload / query extractors for a reactive surface (specs/subscriptions.md):
// `SubscriptionData<typeof sub>` is the type of a `data` emission,
// `SubscriptionQuery<typeof sub>` the query it was opened with. Each branch
// is guarded by a member only that surface has (`jump`, `startCursor`)
// before anything is inferred: TS infers `unknown` for the result slot when
// it matches a PaginatedResult against the bare `Subscription<_, infer R>`
// shape, and relating a plain Subscription to the paginated shape (whose
// event map carries the delta event) is an excessively deep instantiation
// (both probed; pinned in tests/type-tests.ts). `any` is required in the
// infer positions: the query slot is invariant (`patch()` takes it, `query`
// returns it), so `unknown` never matches.
export type SubscriptionData<S> = S extends { jump(page: number): void }
  // deno-lint-ignore no-explicit-any
  ? S extends PaginatedResult<any, infer R, any> ? { data: R[]; count: number }
    // deno-lint-ignore no-explicit-any
  : S extends UncountedPaginatedResult<any, infer R, any> ? { data: R[] }
  : never
  : S extends { startCursor: unknown }
  // deno-lint-ignore no-explicit-any
    ? S extends CursorPaginatedResult<any, any, infer R, any> ? { data: R[] }
    : never
  // deno-lint-ignore no-explicit-any
  : S extends Subscription<any, infer R> ? R
  : never;

// deno-lint-ignore no-explicit-any
export type SubscriptionQuery<S> = S extends Subscription<infer Q, any> ? Q
  : never;

// Precise aggregate results (specs/aggregates.md): every value is typed from
// its column, and nullability is SQL-faithful. `aggregate()` (Grouped=false)
// can see an empty set, so _avg/_sum/_min/_max are nullable; a groupBy group
// (Grouped=true) always has ≥1 row, so only the column's own nullability
// survives. `_count` is never null.
type AggregateOp = '_count' | '_avg' | '_sum' | '_min' | '_max';

type AggNull<Model, K, Grouped> = Grouped extends true
  ? K extends keyof Model ? null extends Unwrap<Model[K]> ? null : never
  : never
  : null;

// Query is intentionally unconstrained: callers pass (subsets of)
// AggregateQuery, but an `extends` constraint here chokes on the generic
// PartitionPruning keys when a generic Query flows through GroupByResult.
// Mapping over `keyof Query & AggregateOp` keeps the non-aggregate members
// (where, page, …) out of the result.
export type AggregateResult<
  Model,
  Query,
  Grouped = false,
> = {
  [Key in keyof Query & AggregateOp]: Key extends '_count'
    ? Query[Key] extends true ? number
    : { [K in keyof Query[Key]]: number } // per-column counts and `_all`
    : Key extends '_avg' ? {
        // avg() returns numeric/double regardless of input width — number —
        // except over Decimal columns, where the numeric result keeps the
        // exact string carrier (specs/scalars.md).
        [K in keyof Query[Key]]:
          | (K extends keyof Model
            ? NonNullable<Model[K]> extends DecimalTag ? string : number
            : number)
          | AggNull<Model, K, Grouped>;
      }
    : Key extends '_sum' | '_min' | '_max' ? {
        // sum keeps the column's width (bigint stays bigint); min/max return
        // a value from the column (Date ⇒ Date, string ⇒ string).
        [K in keyof Query[Key]]:
          | (K extends keyof Model ? NonNullable<Unwrap<Model[K]>> : never)
          | AggNull<Model, K, Grouped>;
      }
    : never;
};

// Constrained by shape, not by GroupByQuery: the client instantiates
// GroupByQuery with its Lang/HasI18n parameters, and a lang-carrying query
// would fail an `extends GroupByQuery<Model>` (whose default blocks `lang`).
export type GroupByResult<
  Model,
  Query extends { by: readonly (keyof Model)[] },
> = Flat<
  & AggregateResult<Model, Query, true>
  & {
    [Key in Query['by'][number]]: Key extends keyof Model ? Unwrap<Model[Key]>
      : never;
  }
>;
