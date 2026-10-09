// Per-operation query shapes (findOne / findMany / count / aggregate /
// groupBy / create / update / delete).
import type { Fragment, Sql } from 'postgres';
import type {
  ArgsCustomSqlKey,
  CodecKey,
  CustomKey,
  CustomSqlKey,
  DeletedAtKey,
  GeneratedKey,
  LazyBytesKey,
  PKeyKey,
  Refused,
  ScalarKey,
  TsVectorKey,
  UniqueKey,
  UnorderableKey,
  UpdatedAtKey,
  VersionKey,
} from './core.ts';
import type {
  AggNumericFields,
  CreatePayload,
  DeletedFilter,
  HardDelete,
  Having,
  MinMaxFields,
  OrderBy,
  OrderByGroupBy,
  PartitionPruning,
  RefScope,
  SelectOmitInclude,
  SelectScalarFields,
  TopScope,
  UniqueWhere,
  UpdatePayload,
  ValueCursor,
  Where,
  WhereIn,
} from './inputs.ts';

// ---------------------- Query -------------------------

// i18n (specs/i18n.md): `lang` exists only on translated models (`HasI18n`,
// derived from the Models registration's `i18n` entry) and is typed as the
// client's configured lang union. Never-blocked elsewhere — a dead knob on an
// untranslated model is rejected, not ignored. Top-level only: nested reads
// inherit the query's lang (their embeds keep the `false` default).
/** @internal */
export type I18nLang<Lang extends string, HasI18n extends boolean> =
  HasI18n extends true ? { lang?: Lang } : { lang?: never };

// The per-call options every verb takes beside its query, neither of which
// is part of a statement's shape (the cache key walk skips both).
// Cancellation (specs/cancellation.md): an aborted signal keeps the statement
// off the wire; an abort in flight cancels it through the driver and the query
// rejects with the signal's own `reason`. `label`: `QueryLabel`.
/** @internal */
export type Cancellable = { signal?: AbortSignal; label?: QueryLabel };

// A call-site label (specs/observability.md "Tracing a statement", B239):
// the statement carries it as a leading `/* label */` comment — what
// `pg_stat_activity`, `pg_stat_statements` and the slow-query log show — and
// the `onQuery` event as `label`. Static per call site, not per request:
// each label is its own statement text, prepared on its own. 1–128
// printable ASCII characters, no `*` (it would end the comment); the runtime
// refuses any other. Not part of the statement cache's shape key.
/** @internal */
export type QueryLabel = string;

/** @internal */
export type QueryCommon<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = SelectOmitInclude<Model> & I18nLang<Lang, HasI18n> & Cancellable;

// The live-query knob (specs/subscriptions.md): `true` subscribes with the
// client-level throttle; the object form overrides the trailing-edge
// throttle window (milliseconds) per subscription.
/** @internal */
// `every` (B303): also re-run on an interval, in ms — for a query that reads
// the clock (`now()` in a `$sql`, a view, a CustomSql), whose answer no write
// changes.
export type SubscribeKnob = true | { throttle?: number; every?: number };

// The offset findMany's knob adds `count: false` (B233): the live surface
// without its total — no refresh counts, and `count`/`pages`/`last()` are
// typed away. Only the literal: the result type follows it.
/** @internal */
export type ListSubscribeKnob = true | {
  throttle?: number;
  every?: number;
  count?: false;
};

// The streaming knob (specs/streaming-reads.md): `true` walks the result
// through a server-side cursor in chunks of the default size; the object form
// sets the rows fetched per round trip.
/** @internal */
export type StreamKnob = true | { chunk?: number };

// The offset form of findMany either streams or paginates/subscribes — never
// both (the DeletedFilter never-block pattern): a stream is unbounded and
// forward-only, and a live query has to hold the whole result to diff it.
/** @internal */
export type StreamMode =
  | { stream?: never }
  | {
    stream: StreamKnob;
    subscribe?: never;
    page?: never;
    pageSize?: never;
    offset?: never;
  };

// Row locking (specs/row-locking.md): the locking clause a read appends —
// `for <mode> of <root>` — with at most one wait policy. `skipLocked` and
// `nowait` never-block each other: Postgres rejects the pair.
export type LockMode = 'update' | 'no key update' | 'share' | 'key share';
export type LockWait =
  | { skipLocked?: boolean; nowait?: never }
  | { nowait?: boolean; skipLocked?: never };
/** The bare mode locks and waits; the object form adds the wait policy.
 * @internal */
export type LockKnob = LockMode | ({ mode: LockMode } & LockWait);

// A lock outside a transaction is released when the statement ends, so the
// knob exists only on a transaction's clients (`InTx`, threaded from
// `BaseClient`); elsewhere it is never-blocked like every dead knob. A
// locked read cannot `subscribe` (a live query never locks) and cannot
// `distinct` (Postgres refuses FOR UPDATE with DISTINCT — the outer layer
// the distinct form wraps the statement in has no root to lock).
/** @internal */
export type Lockable<InTx extends boolean> = InTx extends true ?
    | { lock?: never }
    | { lock: LockKnob; subscribe?: never; distinct?: never }
  : { lock?: never };

// The claim form of the bulk verbs (specs/row-locking.md): `limit` bounds
// the matched rows, picked in `orderBy` order when one is given (an order
// without a bound is a dead knob), and `lock` sets the wait policy on the
// pick — `for update` is implied, the mutation locks its rows regardless;
// `skipLocked` is what makes a queue of workers claim disjoint rows.
/** @internal */
export type BulkClaim<Model> =
  & ({ limit?: never; orderBy?: never } | {
    limit: number;
    orderBy?: OrderBy<Model>;
  })
  & { lock?: LockWait };

// Every where-bearing operation carries PartitionPruning (specs/partitions.md)
// and DeletedFilter (specs/soft-delete.md): `pruned: true` makes the
// partition-key columns required in `where`; `withDeleted`/`onlyDeleted`
// override the default exclusion of soft-deleted rows.
// `S` is where the `where`'s references start from: the query's own row, or
// for an include's embed its parent as `$outer` (specs/column-refs.md).
export type FindOneQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
  S extends RefScope = TopScope<Model>,
> =
  & QueryCommon<Model, Lang, HasI18n>
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & {
    where?: WhereIn<Model, S>;
    orderBy?: OrderBy<Model>;
    subscribe?: SubscribeKnob;
  };

// DISTINCT ON needs a real SQL column: filter-only (TsVector) and app/
// expression-resolved (Custom/CustomSql) keys can't be DISTINCT'd, so they
// are excluded — the SelectScalarFields stance (specs/full-text-search.md,
// specs/custom-columns.md).
type DistinctKey<Model> = Exclude<
  ScalarKey<Model>,
  | TsVectorKey<Model>
  | CustomKey<Model>
  | CustomSqlKey<Model>
  | LazyBytesKey<Model>
>;

// findMany paginates in exactly one of two modes (specs/pagination.md). Each
// branch `never`-blocks the other's fields so mixing them fails even under
// generic-constraint checking, which skips excess-property freshness.
// `subscribe` (audit 2026-07 §4 point 2) discriminates the return type at the
// client method, same as findOne/count/aggregate: `true` yields the reactive
// Paginated/CursorPaginated surface (jump/next/prev), omitted yields a plain
// awaitable array.
export type OffsetFindManyQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
  S extends RefScope = TopScope<Model>,
> = OffsetPaging<Model, Lang, HasI18n, S> & {
  // Prisma's offset spelling (B223): `take` / `skip` without a `cursor`. A
  // `never` here sent an include arm's error nowhere useful; a brand lands it
  // on `take` and says what to write. Written out rather than aliased, so the
  // error spells the message.
  take?: { 'take needs a cursor; offset pages are page / pageSize': never };
  skip?: { 'skip needs a cursor; offset pages are page / pageSize': never };
};

/** The offset mode without its answer to `take` / `skip`. */
type OffsetPaging<
  Model,
  Lang extends string,
  HasI18n extends boolean,
  S extends RefScope,
> = FindOneQuery<Model, Lang, HasI18n, S> & StreamMode & {
  page?: number;
  pageSize?: number;
  // An arbitrary start (B254): the rows skipped before the page, instead of
  // `page`; `pageSize` is the limit. `CursorlessPaging` refuses the pair.
  offset?: number;
  distinct?: DistinctKey<Model>[];
  cursor?: never;
  subscribe?: ListSubscribeKnob;
};

export type CursorFindManyQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = CursorPaging<Model, Lang, HasI18n> & {
  // A row (its unique key, inclusive — `skip: 1` steps past it) or values
  // (`{ after: { …order keys, …primary key } }`, exclusive; B275).
  cursor: UniqueWhere<Model> | ValueCursor<Model>;
};

/** The cursor mode without its cursor. */
type CursorPaging<
  Model,
  Lang extends string,
  HasI18n extends boolean,
> =
  & QueryCommon<Model, Lang, HasI18n>
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & {
    where?: Where<Model>;
    // Required: without a stable order a cursor silently skips/repeats rows.
    // No `$sql` key (specs/raw-sql.md): the keyset reads the anchor row's
    // value of every order expression, which a raw one has no way to yield.
    orderBy: Omit<OrderBy<Model>, '$sql'>;
    subscribe?: SubscribeKnob;
    distinct?: DistinctKey<Model>[];
    // Signed, as in Prisma: negative walks backward from the cursor.
    take: number;
    skip?: number;
    page?: never;
    pageSize?: never;
    offset?: never;
    stream?: never; // offset form only (specs/streaming-reads.md)
  };

export type FindManyQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  | OffsetFindManyQuery<Model, Lang, HasI18n>
  | CursorFindManyQuery<Model, Lang, HasI18n>;

// What the client's `findMany` admits before it checks (B223): the two modes,
// the offset one admitting Prisma's `take` / `skip` so the query still matches
// an arm — then `CursorlessPaging` refuses them, its error on `take` itself. Against the two arms alone, the failed match reported the
// literal's first key instead (`where` "is not assignable to undefined").
//
// A third arm takes the "first page has no cursor" shape (B386):
// `cursor: c === undefined ? undefined : { id: c }`, or a cursor spread in
// only when there is one. It matched neither mode, and the error named the
// literal's first key (`where`); here it matches, and `CursorlessPaging`
// refuses it on `take`, where the fix is. The mode's other rules hold in it
// (a required `orderBy` without `$sql`, no `page`).
export type FindManyArgs<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  | (
    & OffsetPaging<Model, Lang, HasI18n, TopScope<Model>>
    & { take?: unknown; skip?: unknown }
  )
  | CursorFindManyQuery<Model, Lang, HasI18n>
  | (
    & CursorPaging<Model, Lang, HasI18n>
    & { cursor?: UniqueWhere<Model> | ValueCursor<Model> | undefined }
  );

/** `take` / `skip` without a `cursor` (B223), refused on the key.
 * @internal */
export type CursorlessPaging<Q> = Q extends { cursor: object } ? unknown
  : Q extends { take: unknown } | { skip: unknown } ? {
      take?: {
        'take needs a cursor; offset pages are page / pageSize': never;
      };
      skip?: {
        'skip needs a cursor; offset pages are page / pageSize': never;
      };
    }
  // `offset` beside `page` (B254): two starts for one page.
  : Q extends { offset: unknown; page: unknown } ? {
      offset?: {
        'offset and page are alternatives: { offset, pageSize } or { page, pageSize }':
          never;
      };
    }
  : unknown;

// A raw row source (specs/raw-sql.md): the caller's SELECT becomes the root
// FROM; everything else compiles as in findMany. No `subscribe` (a source
// cosmo did not compile has no footprint), no soft-delete filter (the source
// is the row set), no cursor mode (a filtering source is findMany's
// `where.$sql`, which has one). `stream` walks it like findMany's (B95).
/** @internal */
export type RawSource = (sql: Sql) => Fragment;
/** @internal */
export type RawQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = QueryCommon<Model, Lang, HasI18n> & StreamMode & {
  where?: Where<Model>;
  orderBy?: OrderBy<Model>;
  page?: number;
  pageSize?: number;
};

export type CountQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & I18nLang<Lang, HasI18n>
  & Cancellable
  & {
    where?: Where<Model>;
    subscribe?: SubscribeKnob;
  };

// The aggregate field pickers + common members, shared by aggregate and
// groupBy. Kept separate from the PartitionPruning intersection so GroupByQuery
// can Omit from a plain object type (Omit over a union collapses it).
type AggregateFields<Model> = {
  _count?:
    | (SelectScalarFields<Model> & {
      _all?: true;
    })
    | true;
  // Decimal joined _avg/_sum (the scalars.md deferral, closed with audit
  // B-7); results keep the exact string carrier — see AggregateResult.
  // Argless numeric CustomSql columns too (B349).
  _avg?: AggNumericFields<Model>;
  _sum?: AggNumericFields<Model>;
  // Date joined the pickers (specs/aggregates.md); results are typed from the
  // column, not blanket `number` — see AggregateResult. UUID is excluded
  // (MinMaxFields): Postgres has no min(uuid)/max(uuid).
  _min?: MinMaxFields<Model>;
  _max?: MinMaxFields<Model>;
  where?: Where<Model>;
  orderBy?: OrderBy<Model>;
  page?: number;
  pageSize?: number;
  subscribe?: SubscribeKnob;
  signal?: AbortSignal;
  label?: QueryLabel;
};

export type AggregateQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & I18nLang<Lang, HasI18n>
  // orderBy/page/pageSize are meaningless on aggregate()'s single-row result
  // (specs/aggregates.md housekeeping note) — GroupByQuery re-adds them below,
  // where they're meaningful over groups.
  & Omit<AggregateFields<Model>, 'orderBy' | 'page' | 'pageSize'>;

// `By` defaults wide; the client's groupBy narrows `having` to the query's
// actual `by` columns via an intersection on the parameter (specs/aggregates.md).
// `subscribe` (audit 2026-07 §4 point 2) discriminates the return type at the
// client method, same as findMany: `true` yields the reactive PaginatedResult,
// omitted yields a plain awaitable array.
/** What a groupBy's `by` takes: a column SQL can group. Not a Custom column
 * (it resolves in the application), not a CustomSql column with arguments
 * (`by` has nowhere to pass them), and not an Opaque type Postgres cannot
 * compare (xml, the geometric types — B135). Plain `json` cannot group
 * @internal
 * either, but the types cannot tell it from `jsonb`: the runtime refuses it. */
export type GroupByKey<Model> = Exclude<
  ScalarKey<Model>,
  | CustomKey<Model>
  | ArgsCustomSqlKey<Model>
  | UnorderableKey<Model>
  | CodecKey<Model>
  | LazyBytesKey<Model>
>;

export type GroupByQuery<
  Model,
  By extends GroupByKey<Model> = GroupByKey<Model>,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & I18nLang<Lang, HasI18n>
  & Omit<AggregateFields<Model>, 'orderBy'>
  & {
    by: [By, ...By[]]; // non-empty: GROUP BY () is aggregate()'s job
    having?: Having<Model, By>;
    orderBy?: OrderByGroupBy<Model, By>;
  };

// Mutations split singular vs bulk (specs/mutations.md): singular forms are
// unique-keyed and resolve the projected row; bulk forms resolve an
// affected-row count, or stream rows with `stream: true`. Bulk-only fields are
// never-blocked on the singular forms because generic constraint checking
// skips excess-property freshness once the required members match.

export type CreateQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = QueryCommon<Model, Lang, HasI18n> & {
  data: CreatePayload<Model>;
  skipDuplicates?: never; // belongs to createMany
  stream?: never; // bulk-only
  continueOnError?: never;
};

// Optimistic locking (specs/timestamps-versions.md): the singular verbs take
// `ifVersion`, ANDed into the row addressing; a present row with another
// version raises VersionConflictError. Never-blocked on models without a
// Version column (the DeletedFilter pattern); the bulk verbs tombstone it —
// a set of rows has no single version to conflict on.
/** @internal */
export type VersionGuard<Model> = [VersionKey<Model>] extends [never] ? {
    ifVersion?: Refused<
      'ifVersion needs a Version column, and this model has none'
    >;
  }
  : { ifVersion?: number };

// The bulk verbs' tombstone for it.
type SingularOnly = Refused<
  'ifVersion is for the singular verbs: a set of rows has no one version'
>;

// update/upsert/delete carry DeletedFilter too (specs/soft-delete.md):
// soft-deleted rows are invisible to mutations by default; `withDeleted: true`
// opts in (upsert's branch choice follows the same visibility).
// Pruning is bulk-only (specs/mutations.md) — the singular forms tombstone
// `pruned` so the flag can't silently no-op (specs/partitions.md).
export type UpdateQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & QueryCommon<Model, Lang, HasI18n>
  & DeletedFilter<Model>
  & VersionGuard<Model>
  & {
    where: UniqueWhere<Model>;
    data: UpdatePayload<Model>;
    pruned?: never;
    stream?: never;
    continueOnError?: never;
  };

export type UpsertQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & QueryCommon<Model, Lang, HasI18n>
  & DeletedFilter<Model>
  & VersionGuard<Model>
  & {
    where: UniqueWhere<Model>;
    update: UpdatePayload<Model>;
    create: CreatePayload<Model>;
    pruned?: never;
    stream?: never;
    continueOnError?: never;
  };

// On tagged models `delete` soft-deletes (SET deletedAt = now()); `force:
// true` hard-deletes, and `force` + `withDeleted`/`onlyDeleted` spells purge.
// On untagged models delete is always hard and the flags are never-blocked.
export type DeleteQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & QueryCommon<Model, Lang, HasI18n>
  & DeletedFilter<Model>
  & HardDelete<Model>
  & VersionGuard<Model>
  & {
    where: UniqueWhere<Model>;
    // Tombstone for the retired placeholder: without the never-block the old
    // spelling would pass silently through generic inference (no freshness).
    soft?: never;
    pruned?: never;
    stream?: never;
    continueOnError?: never;
  };

// Bulk mutations default to a count; only `stream: true` unlocks a projection,
// since a count can't be projected (specs/mutations.md).
/** @internal */
export type BulkMutationMode<Model> =
  & Cancellable
  & (
    | {
      stream?: never;
      continueOnError?: never;
      select?: never;
      omit?: never;
      include?: never;
    }
    | (SelectOmitInclude<Model> & {
      stream: true;
      continueOnError?: boolean; // default false: abort + roll back
    })
  );

export type CreateManyQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = BulkMutationMode<Model> & I18nLang<Lang, HasI18n> & {
  data: CreatePayload<Model>[];
  skipDuplicates?: boolean;
  onConflict?: BulkConflict<Model>;
};

// A conflict on a unique key is skipped (`skipDuplicates`) or updated
// (`onConflict`, B255) — never both, and an upsert is one batch statement,
// so it does not stream. A refusal over the query rather than a union in
// `CreateManyQuery`: a second union there leaves TypeScript 5.9 unable to
// discriminate, and it reports every refused key at the argument instead.
/** @internal */
export type ConflictMode<Q> = Q extends { onConflict: object }
  ? Q extends { skipDuplicates: unknown } ? {
      skipDuplicates?: {
        'onConflict and skipDuplicates are alternatives': never;
      };
    }
  : Q extends { stream: unknown } ? {
      stream?: { 'an onConflict upsert does not stream': never };
    }
  : unknown
  : unknown;

/** A columns-only key a conflict can be on: the primary key's, or a unique's.
 * The runtime holds the set to exactly one of them. */
type ConflictKey<Model> = PKeyKey<Model> | UniqueKey<Model>;

/** A column an upsert may take from the incoming row. */
type UpsertColumn<Model> = Exclude<
  ScalarKey<Model>,
  | CustomKey<Model>
  | CustomSqlKey<Model>
  | DeletedAtKey<Model>
  | GeneratedKey<Model>
  | TsVectorKey<Model>
  | UpdatedAtKey<Model>
  | VersionKey<Model>
>;

/** `createMany({ onConflict })` (B255, specs/mutations.md "Bulk upsert"):
 * `target` is the key the conflict is on; `update` the columns a row that is
 * already there takes from the incoming one — `'all'` for every column the
 * row sets beyond the target. */
export type BulkConflict<Model> = {
  target: ConflictKey<Model> | [ConflictKey<Model>, ...ConflictKey<Model>[]];
  update: 'all' | [UpsertColumn<Model>, ...UpsertColumn<Model>[]];
};

// `where` is required on bulk update/delete — an all-rows mutation must be an
// explicit `where: {}`, never an omission.
export type UpdateManyQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & BulkMutationMode<Model>
  & BulkClaim<Model>
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & I18nLang<Lang, HasI18n>
  & {
    where: Where<Model>;
    data: UpdatePayload<Model>;
    ifVersion?: SingularOnly; // specs/timestamps-versions.md
  };

export type DeleteManyQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & BulkMutationMode<Model>
  & BulkClaim<Model>
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & HardDelete<Model>
  & I18nLang<Lang, HasI18n>
  & {
    where: Where<Model>;
    soft?: never; // retired placeholder — see DeleteQuery
    ifVersion?: SingularOnly;
  };

// Restore (specs/soft-delete.md): the inverse verbs, addressing soft-deleted
// rows only — no flag needed, the verbs partition the row space, so the
// visibility flags are tombstoned rather than inherited. `lang` rides along
// like every other mutation (specs/i18n.md): the projected (restored) row
// needs it on translated models. The singular form resolves the projected row
// like update (and tombstones `pruned`, bulk-only per specs/mutations.md);
// the bulk form counts or streams.
export type RestoreQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = QueryCommon<Model, Lang, HasI18n> & VersionGuard<Model> & {
  where: UniqueWhere<Model>;
  withDeleted?: never;
  onlyDeleted?: never;
  pruned?: never;
};

export type RestoreManyQuery<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & BulkMutationMode<Model>
  & PartitionPruning<Model>
  & I18nLang<Lang, HasI18n>
  & {
    where: Where<Model>;
    withDeleted?: never;
    onlyDeleted?: never;
    ifVersion?: SingularOnly;
  };

// ---------------------- Strict (exact-key) checking ------------------------

// Generic inference through the client applies excess-property freshness
// erratically — a bogus key alone in `include` is flagged, the same key next
// to a valid one leaks, top-level and `data` keys always leak — and freshness
// never covered non-literal arguments at all. Every client method therefore
// intersects its inferred Q with `Strict<Q, Shape>`: keys of the actual query
// that the shape doesn't know map to `never`, recursively, so an unknown key
// fails structurally at the key that carries it. Only keys are policed here —
// value types stay the constraint's job.
//
// Union shapes rely on the house never-block symmetry at the top level
// (pagination modes, BulkMutationMode), and asymmetric value unions
// (UniqueWhere branches, the bare-payload | connect BelongsTo update) go
// through StrictSome: it distributes, and a union of Strict alternatives in a
// parameter type reads as "exact against at least one constituent".

// `never` would be the natural rejection spelling, but a never-typed property
// makes the checker reduce the whole intersected object type to `never` while
// elaborating a fresh literal, and every sibling key then errors alongside
// the offender. This unsatisfiable marker keeps the failure pinned to the
// unknown key itself, and its name is the diagnosis in the error message —
// with the key in it where one is known (B165): "Property ''unknown query
// key'' is missing" left the reader to find which of a nested payload's
// keys it meant.
type UnknownQueryKey<K = never> = [K] extends [never]
  ? { 'unknown query key': never }
  : K extends keyof ForeignKeyHints
    ? { [P in `unknown query key: ${K}; ${ForeignKeyHints[K]}`]: never }
  : { [P in `unknown query key: ${K & string}`]: never };

/** Keys another ORM's habit writes where cosmo has its own spelling (B430):
 * an unknown one of these names cosmo's in the same error. */
type ForeignKeyHints = {
  mode:
    'case-insensitive matching is iContains / iEq / iStartsWith / iEndsWith';
  equals: 'cosmo spells it eq';
  not: 'cosmo spells it neq, or NOT: { … } around operators';
  has: 'a list filter is contains: [x]';
  hasSome: 'a list filter is overlap: [ … ]';
  hasEvery: 'a list filter is contains: [ … ]';
  isEmpty: 'a list filter is length: { eq: 0 }';
  connectOrCreate: 'cosmo spells it connect: { where, create }';
  createMany: 'cosmo spells it create: { data, skipDuplicates? }';
};

// Every key any constituent of a shape union knows.
type AnyKey<C> = C extends object ? keyof C : never;

// The object-shaped constituents of the shape side, arrays excluded (they are
// handled element-wise in StrictValue). Distributes over C: a union of Strict
// alternatives in a parameter type reads as "exact against at least one
// constituent"; a value matching none is rejected as a whole.
type StrictSome<V, C> = [C] extends [never] ? unknown
  : StrictEach<V, C> extends infer S
    ? [S] extends [never] ? UnknownQueryKey<Exclude<keyof V, AnyKey<C>>> : S
  : never;

type StrictEach<V, C> = C extends object ? V extends C ? Strict<V, C> : never
  : never;

// The `[T] extends [V]` fast path skips identical types, so re-passing a
// wide, already-typed query object costs nothing and cannot recurse into the
// cyclic model graph. Date and AbortSignal are the class instances query
// values carry — recursing into their members would be noise, and would
// reject a signal subclass's own properties as unknown query keys.
type StrictValue<V, T> = [T] extends [V] ? unknown
  : [V] extends [Date] ? unknown
  : [V] extends [AbortSignal] ? unknown
  : V extends readonly unknown[]
    ? [Extract<T, readonly unknown[]>] extends [never] ? unknown
    : Extract<T, readonly unknown[]> extends readonly (infer E)[]
      ? { [I in keyof V]: StrictValue<V[I], E> }
    : unknown
  : [V] extends [object]
    ? StrictSome<V, Exclude<Extract<T, object>, readonly unknown[]>>
  : unknown;

// NoInfer: the client infers Q from the naked `Q &` member alone. Without it,
// the homomorphic mapped type is a reverse-inference site, and a union-typed
// argument (a wide FindOneQuery variable re-passed) yields a second, mangled
// Q candidate that fails the very shape it came from.
//
// The `[Shape] extends [Sub]` fast path (B199): a query that is the shape
// itself has no key the shape does not know. It is what an editor resolves
// the call with while completing inside the argument — inference blocked, Q
// falls back to its constraint, the whole query union — and without it the
// mapped type distributes over that union, intersects with it, and every
// member's StrictValue is resolved to reduce the result: most of a
// keystroke's cost. Against an inferred literal the test fails at the first
// key the literal requires and the shape leaves optional.
/** @internal */
export type Strict<Sub, Shape> = NoInfer<
  [Shape] extends [Sub] ? unknown : {
    [K in keyof Sub]?: K extends keyof Shape
      ? StrictValue<NonNullable<Sub[K]>, NonNullable<Shape[K]>>
      : UnknownQueryKey<K>;
  }
>;

/** A generic helper's query parameter (B347): `q: Exact<Q, FindManyQuery<…>>`
 * with `Q extends FindManyQuery<…>` rejects a key the shape does not know —
 * at the top level and nested — at the helper's call site, where the
 * literal is written, as the client's own methods do. TypeScript cannot
 * prove a type parameter carries no extra keys, so the client cannot take
 * one; the helper casts once inside and returns `FindManyRow<Model, Q>`
 * (docs/typing.md "Generic code"). */
export type Exact<Q, Shape> = Q & Strict<Q, Shape> & NoInfer<Shape>;
