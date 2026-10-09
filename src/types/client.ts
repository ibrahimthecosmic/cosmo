// The typed client surface: per-model methods and the top-level Client.
import type { Fragment, PendingQuery, Row, Sql } from 'postgres';
import type { UnionToIntersection } from 'utility-types';
import type { JsonNull } from '../client/json-null.ts';
import type {
  BelongsToTag,
  CodecTag,
  CustomKey,
  CustomSqlKey,
  CustomSqlTag,
  CustomTag,
  DeletedAtKey,
  HasManyTag,
  HasManyThroughTag,
  HasOneTag,
  HasOneThroughTag,
  MaterializedTag,
  OpaqueTag,
  PKeyPart,
  RelationKey,
  RelationTag,
  ScalarPart,
  StripModelTags,
  TenantKey,
  TenantTag,
  Unwrap,
  UnwrapModel,
  ViewTag,
} from './core.ts';
import type {
  AggregateQuery,
  ConflictMode,
  CountQuery,
  CreateManyQuery,
  CreateQuery,
  CursorFindManyQuery,
  CursorlessPaging,
  DeleteManyQuery,
  DeleteQuery,
  FindManyArgs,
  FindOneQuery,
  GroupByKey,
  GroupByQuery,
  ListSubscribeKnob,
  Lockable,
  OffsetFindManyQuery,
  RawQuery,
  RawSource,
  RestoreManyQuery,
  RestoreQuery,
  StreamKnob,
  Strict,
  SubscribeKnob,
  UpdateManyQuery,
  UpdateQuery,
  UpsertQuery,
} from './query.ts';
import type {
  CursorToken,
  CursorValues,
  Having,
  OrderByGroupBy,
  PrimaryKeyWhere,
  RawColumnProp,
  Select,
  UniqueWhere,
} from './inputs.ts';
import type {
  AggregateResult,
  CursorPaginatedResult,
  FindManyRow,
  FindOneRow,
  GroupByResult,
  MutationStream,
  PaginatedResult,
  QueryPromise,
  Result,
  RowStream,
  Subscription,
  UncountedPaginatedResult,
} from './results.ts';

// A groupBy's `having` re-checked against the query's actual `by` columns
// (specs/aggregates.md), once `Q` is inferred. Not a plain intersection
// member: its references' paths depend on `Q['by']`, and as a contextual
// type that generic path set widened a reference's literal to `string`, so
// `Q` failed its constraint and fell back to the by-wide default — which
// accepted a non-`by` reference and lost the result type
// (specs/column-refs.md "Aggregates and counts"). A conditional on `Q` is
// deferred during inference and resolves after it.
// An `any` query (B347) is not checked: `any` has every key, and the check
// over it recursed past TypeScript's depth limit (TS2589).
type HavingByCheck<Model, Q> = 0 extends 1 & Q ? unknown
  : Q extends { having: infer H; by: infer By }
    ? By extends readonly (infer Key)[]
      ? [H] extends [Having<Model, Key & keyof Model>] ? unknown
      : { having?: Having<Model, Key & keyof Model> }
    : unknown
  : unknown;

// A groupBy's `orderBy` against the query's actual `by` columns; none for an
// `any` query (HavingByCheck).
type GroupOrderCheck<Model, Q extends { by: readonly unknown[] }> = 0 extends
  1 & Q ? unknown
  : { orderBy?: OrderByGroupBy<Model, Q['by'][number] & keyof Model> };

// An aggregate() names at least one block (B338): one with none has no
// result to return, and the runtime always refused it — `aggregate({})` and
// `aggregate()` type-checked. A conditional on the inferred `Q`, like
// HavingByCheck: with none, `_count` is asked for, and the error names it.
type AggregateBlockCheck<Q> = [
  Extract<keyof Q, '_count' | '_avg' | '_sum' | '_min' | '_max'>,
] extends [never] ? { _count: true } : unknown;

// ---------------------- Client ----------------------

// The registry `createClient<M>` takes. `ModelEntry` fills `base` and
// `unwrapped` too, for the runtime and codegen; the constraint names only the
// slots the client types read (B199). Checking `M` against it resolves each
// named slot of every entry, and `base` / `unwrapped` run the key selectors
// over every model — a cost linear in the schema, paid wherever a file's
// client type is re-derived, which in an editor is every keystroke.
export interface ModelsCombined {
  [Key: string]: {
    withRelations: object;
    // The derived I18nTable, when the model is translated (specs/i18n.md).
    // Its presence turns `lang` on and adds the $translations surface.
    i18n?: object;
  };
}

// The entry-file registration sugar (specs/cli.md): one line per model in the
// user-owned entry file — `user: ModelEntry<User>` — expanding to the three
// slots `ModelsCombined` requires (plus the `i18n` slot when the model is
// translated). `StripModelTags` keeps view brands out of the scalar slots the
// same way `BaseClient` keeps them out of the query machinery.
export type ModelEntry<Model, I18n = never> = [I18n] extends [never] ? {
    base: ScalarPart<StripModelTags<Model>>;
    unwrapped: UnwrapModel<ScalarPart<StripModelTags<Model>>>;
    withRelations: Model;
  }
  : {
    base: ScalarPart<StripModelTags<Model>>;
    unwrapped: UnwrapModel<ScalarPart<StripModelTags<Model>>>;
    withRelations: Model;
    i18n: I18n;
  };

// Relation targets resolve to registered models (specs/cli.md "Relation
// properties in base interfaces reference `*Base` types"). A pulled base file
// can only point relations at other `*Base` interfaces; the semantics a user
// authors in the entry file (translated columns, a narrowed `Json`, a
// `DeletedAt` election, `Custom` columns) live on the entry model that
// extends the base. The runtime resolves targets by table identity; the types
// do the equivalent here, once per model, at the client boundary: every
// relation member of a model is re-pointed at the registered entry model its
// declared target names, recursively (lazily — each level instantiates when a
// query traverses it).
//
// The match is by table, through the brand `pull` writes into every base — a
// call signature `(table: never): 'public.articles'`, carried by the entry
// model that extends the base. `TableIndex` inverts the registry into a
// table -> key map once per registry, so a lookup is one index read; the scan
// it replaces was O(N) per lookup and made including a hub quadratic in the
// registry's size (B74, `deno task bench:types`). A call signature is used
// and not a property because `ScalarKey`/`RelationKey` split a model's keys
// by value type and `Select`/`WhereCondition` map over raw `keyof Model`: a
// property would surface as a selectable key in every nested model. `keyof`,
// `Pick`, `Omit` and mapped types all drop call signatures, so the brand
// reaches no selector, payload or result, and `getProperties()` (what
// `generate`'s extractor walks) does not see it either.
//
// A target carrying no brand — a hand-written model, a base pulled before
// this — falls back to the structural scan, which is the older rule exactly:
// the one registered `withRelations` assignable to the target. Two registered
// models on one table tie (structurally, two assignable candidates do), and a
// tie — like no candidate at all (an unregistered table such as a derived
// i18n table) — keeps the declared target; the escape hatch is to redeclare
// the relation against the entry model in the entry file. `null` (a nullable
// to-one) and union members (a polymorphic `BelongsTo`) resolve per member,
// branded and unbranded side by side.
type IsUnion<T, U = T> = T extends unknown ? [U] extends [T] ? false : true
  : never;

// The brand is read back as a call signature written the same way it is
// emitted: `{ (table: never): ... }`, never `(table: never) => ...`, because
// an arrow's return type swallows the conditional's own `?`.
type TableOf<T> = T extends { (table: never): infer Id extends string } ? Id
  : never;

type TableIndex<M extends ModelsCombined> = {
  [K in keyof M as TableOf<M[K]['withRelations']>]: K;
};

type StructuralKey<M extends ModelsCombined, Ref> = {
  [K in keyof M]: M[K]['withRelations'] extends Ref ? K : never;
}[keyof M];

// A property inference and not an indexed access, which is the difference
// between an index and no index at all: `TableIndex<M>[Id]` has to be kept
// total, and both ways of doing that walk the whole key union on every single
// lookup — the O(N) this type exists to remove. Measured on `bench:types`'s
// 200-table translated first query, against 360K before the index existed:
// `[Id & keyof TableIndex<M>]` 1.06M, `Id extends keyof TableIndex<M> ? …`
// 2.03M, and this 95.6K. A table the registry does not carry fails the
// conditional, which is the answer we want anyway.
type NominalKey<M extends ModelsCombined, Id extends string> =
  TableIndex<M> extends Record<Id, infer K> ? K : never;

// One distributive pass: each member of a `Ref` union is answered on its own —
// by the index when it carries a brand, by the scan when it does not — so a
// polymorphic target and `Adjacent`'s wide relation unions mix the two freely.
type RegisteredKey<M extends ModelsCombined, Ref> = Ref extends unknown
  ? Ref extends { (table: never): infer Id extends string } ? NominalKey<M, Id>
  : StructuralKey<M, Ref>
  : never;

type Registered<M extends ModelsCombined, Ref> = RegisteredKey<M, Ref> extends
  infer K ? [K] extends [never] ? Ref
  : IsUnion<K> extends true ? Ref
  : M[K & keyof M]['withRelations']
  : Ref;

type Retarget<M extends ModelsCombined, Ref> = Ref extends null ? null
  : Ref extends object ? ResolveModel<M, Registered<M, Ref>>
  : Ref;

// The polymorphic DiscMap: `never` (no discriminator) stays `never`.
type RetargetMap<M extends ModelsCombined, Map> = [Map] extends [never] ? never
  : { [K in keyof Map]: Retarget<M, Map[K]> };

// The Has* arms spell the tag object out instead of going through the
// taggers: `HasOneTag<Ref, Rel extends RelationKey<Ref>>` cannot be proven
// for an inferred `Rel` against a not-yet-instantiated resolved `Ref`.
type RetargetRelation<M extends ModelsCombined, T> = T extends BelongsToTag<
  infer Ref,
  infer RefCal,
  infer ReverseRel,
  infer Self,
  infer SelfCal,
  infer DiscKey,
  infer DiscMap
> ?
    & Retarget<M, Ref>
    & BelongsToTag<
      Retarget<M, Ref>,
      RefCal,
      ReverseRel,
      Retarget<M, Self>,
      SelfCal,
      DiscKey,
      RetargetMap<M, DiscMap>
    >
  : T extends HasOneTag<infer Ref, infer Rel> ? Retarget<M, Ref> & {
      __hasOne: true;
      __hasOneRef: Retarget<M, Ref>;
      __hasOneRel: Rel;
    }
  : T extends HasManyTag<infer Ref, infer Rel> ? Retarget<M, Ref>[] & {
      __hasMany: true;
      __hasManyRef: Retarget<M, Ref>;
      __hasManyRel: Rel;
    }
  : T extends HasOneThroughTag<
    infer Ref,
    infer RefCal,
    infer ReverseRel,
    infer Through,
    infer ThroughCal
  > ?
      & Retarget<M, Ref>
      & HasOneThroughTag<
        Retarget<M, Ref>,
        RefCal,
        ReverseRel,
        Retarget<M, Through>,
        ThroughCal
      >
  : T extends HasManyThroughTag<
    infer Ref,
    infer RefCal,
    infer ReverseRel,
    infer Through,
    infer ThroughCal
  > ?
      & Retarget<M, Ref>[]
      & HasManyThroughTag<
        Retarget<M, Ref>,
        RefCal,
        ReverseRel,
        Retarget<M, Through>,
        ThroughCal
      >
  : T;

// Exported (as machinery, B225) because a live query's and an aggregate's
// result types carry it unevaluated: a consumer's declaration emit has to
// name it, and an unexported alias fails that with TS4023 (B228).
/** @internal */
export type ResolveMembers<M extends ModelsCombined, T> = {
  [K in keyof T]: T[K] extends RelationTag ? RetargetRelation<M, T[K]> : T[K];
};

// A translated model's relation to its own shadow table (`Post.PostsI18ns`,
// which `pull` emits like any other) is not a relation at runtime: the shadow
// table is unregistered by design (specs/i18n.md), so `generate` drops the
// relation from the artifact and every read of it failed (B133). The client
// model drops it, so no position accepts it and `_count: true` stops claiming
// it. The shadow table is found the way `generate` finds it — the parent's
// table plus `_i18n` — through the brand, so a hand-written (unbranded) model
// keeps whatever it declares.
//
// The drop is outside the mapped type on purpose: any key remapping (`as`,
// even `as K`) costs the homomorphic shortcut, +13K instantiations on
// `bench:types`' first query. A registry with no translated model answers
// the first test and resolves exactly as before; one with some sends only its
// translated models through `Omit`.
type TranslatedTables<M extends ModelsCombined> = {
  [K in keyof M]: M[K] extends { i18n: object } ? TableOf<M[K]['withRelations']>
    : never;
}[keyof M];

type ShadowRelationKey<T, Shadow extends string> = {
  [K in keyof T]-?: T[K] extends { __hasManyRef: { (table: never): Shadow } }
    ? K
    : never;
}[keyof T];

/** @internal */
export type ResolveModel<M extends ModelsCombined, T> =
  [TranslatedTables<M>] extends [never] ? ResolveMembers<M, T>
    : TableOf<T> extends infer Id extends TranslatedTables<M>
      ? ResolveMembers<M, Omit<T, ShadowRelationKey<T, `${Id}_i18n`>>>
    : ResolveMembers<M, T>;

/** The model `client[K]` is typed against: the registered `withRelations`
 * model with every relation target resolved to its registered entry model.
 * `Result<ClientModel<Models, 'post'>, …>` names a query's return type
 * precisely; `Result<Post, …>` names the entry interface's view of it. */
export type ClientModel<M extends ModelsCombined, K extends keyof M> =
  ResolveModel<M, M[K]['withRelations']>;

// Client-level i18n configuration (specs/i18n.md): `langs` is the union of
// ISO codes every `lang` knob accepts; `defaultLang` is what an omitted lang
// resolves to (reads fall back requested → default → oldest translation).
export type LangConfig = { langs: string; defaultLang: string };

type DefaultLangConfig = { langs: string; defaultLang: string };

// `HasI18n` is whether `lang` is live on this model's queries — the model or
// a model reachable through its relations is translated (`LangLive`, below).
// `Translated` is whether the model itself carries a translation table, which
// alone brings the $translations surface; it defaults to `HasI18n` for the
// hand-built case where the two coincide.
export type ModelClient<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
  Translated extends boolean = HasI18n,
  InTx extends boolean = false,
> =
  & {
    // Every query parameter is `Q & Strict<Q, Shape> & NoInfer<Shape>`. The
    // last member changes nothing a query may be (Q already extends Shape):
    // it is the contextual type an editor completes against (B199). Without
    // it, completing inside the argument unions the inferred literal's
    // types with the constraint's, and building that union's members
    // resolves every key of a `where` on a fresh checker per keystroke;
    // with it, both resolutions agree and the union collapses.
    // The optional-query reads are no-arg + required-arg overload pairs, not
    // a single `query?:` signature: an optional parameter's `| undefined`
    // makes inference decompose a union-typed argument and Q collapses to
    // its first constituent — and the SelectOmitInclude/DeletedFilter unions
    // make every wide, re-passed query object union-typed. A required
    // parameter keeps inference whole (and keeps rejections pinned to the
    // offending property); the no-arg overload restores the bare call.
    // `lock` (specs/row-locking.md) is live only on a transaction's clients
    // (`InTx`): a row lock outside one ends with the statement.
    findOne: {
      (): QueryPromise<Result<Model> | null>;
      <
        Q extends FindOneQuery<Model, Lang, HasI18n> & Lockable<InTx>,
        R = FindOneRow<Model, Q>,
      >(
        query:
          & Q
          & Strict<Q, FindOneQuery<Model, Lang, HasI18n> & Lockable<InTx>>
          & NoInfer<FindOneQuery<Model, Lang, HasI18n> & Lockable<InTx>>,
      ): 0 extends 1 & Q ? QueryPromise<R>
        : Q['subscribe'] extends SubscribeKnob
          ? Subscription<FindOneQuery<Model, Lang, HasI18n>, R>
        : QueryPromise<R>;
    };

    // `subscribe` discriminates the return type (audit 2026-07 §4 point 2):
    // `true` yields the reactive Paginated/CursorPaginated surface
    // (jump/next/prev); omitted yields a plain awaitable row array. `stream`
    // (specs/streaming-reads.md) discriminates first: an async iterable of
    // the same rows.
    findMany: {
      (): QueryPromise<Result<Model>[]>;
      <
        Q extends FindManyArgs<Model, Lang, HasI18n> & Lockable<InTx>,
        R = FindManyRow<Model, Q>,
      >(
        query:
          & Q
          & Strict<Q, FindManyArgs<Model, Lang, HasI18n> & Lockable<InTx>>
          & NoInfer<FindManyArgs<Model, Lang, HasI18n> & Lockable<InTx>>
          & CursorlessPaging<Q>,
      ): 0 extends 1 & Q ? QueryPromise<R[]>
        : Q['stream'] extends StreamKnob ? RowStream<R>
        // The list knob: `{ count: false }` alone shares no key with the
        // plain knob's weak `{ throttle? }`, so it would not match that.
        : Q['subscribe'] extends ListSubscribeKnob ? (
            Q extends { cursor: UniqueWhere<Model> } ? CursorPaginatedResult<
                Model,
                CursorFindManyQuery<Model, Lang, HasI18n>,
                R,
                PrimaryKeyWhere<Model>
              >
              : Q['subscribe'] extends { count: false }
                ? UncountedPaginatedResult<
                  OffsetFindManyQuery<Model, Lang, HasI18n>,
                  R,
                  PrimaryKeyWhere<Model>
                >
              : PaginatedResult<
                OffsetFindManyQuery<Model, Lang, HasI18n>,
                R,
                PrimaryKeyWhere<Model>
              >
          )
        : QueryPromise<R[]>;
    };

    /** A value cursor's anchor as an opaque string (B424,
     * specs/pagination.md "Cursor tokens"): the values a page ends on —
     * one per key of the walk's order and the primary key — kept exactly
     * through JSON, for `cursor: { after: token }` on the next request.
     * Not a secret: it carries the values, readable. */
    cursorOf(values: CursorValues<Model>): CursorToken;

    // Prisma's names for `findOne` (B430), refused with cosmo's: calling one
    // says "not callable" and quotes the text below, where a missing member
    // said only that it did not exist.
    /** cosmo has no `findFirst` — `findOne` takes any `where`. */
    findFirst: NotAVerb<
      'findFirst is findOne in cosmo: findOne takes any where'
    >;
    /** cosmo has no `findUnique` — `findOne` takes a unique `where` too. */
    findUnique: NotAVerb<
      'findUnique is findOne in cosmo: findOne takes a unique where too'
    >;
    /** cosmo has no `findFirstOrThrow` — `findOne`, then test for null. */
    findFirstOrThrow: NotAVerb<
      'findFirstOrThrow is findOne in cosmo: it returns null for no row'
    >;
    /** cosmo has no `findUniqueOrThrow` — `findOne`, then test for null. */
    findUniqueOrThrow: NotAVerb<
      'findUniqueOrThrow is findOne in cosmo: it returns null for no row'
    >;

    // A raw row source (specs/raw-sql.md): the caller's SELECT as the root
    // FROM, projected and decoded through the model's plan; select / include
    // / where / orderBy / pagination compose on top. Lazy and adoptable like
    // any read; never live. `stream` walks it through a cursor, as findMany.
    $raw: {
      (source: RawSource): QueryPromise<Result<Model>[]>;
      <
        Q extends RawQuery<Model, Lang, HasI18n>,
        R = FindManyRow<Model, Q>,
      >(
        source: RawSource,
        query:
          & Q
          & Strict<Q, RawQuery<Model, Lang, HasI18n>>
          & NoInfer<RawQuery<Model, Lang, HasI18n>>,
      ): 0 extends 1 & Q ? QueryPromise<R[]>
        : Q['stream'] extends StreamKnob ? RowStream<R>
        : QueryPromise<R[]>;
    };

    count: {
      (): QueryPromise<number>;
      <Q extends CountQuery<Model, Lang, HasI18n>>(
        query:
          & Q
          & Strict<Q, CountQuery<Model, Lang, HasI18n>>
          & NoInfer<CountQuery<Model, Lang, HasI18n>>,
      ): 0 extends 1 & Q ? QueryPromise<number>
        : Q['subscribe'] extends SubscribeKnob
          ? Subscription<CountQuery<Model, Lang, HasI18n>, number>
        : QueryPromise<number>;
    };

    aggregate: <
      Q extends AggregateQuery<Model, Lang, HasI18n>,
      R = AggregateResult<Model, Q>,
    >(
      query:
        & Q
        & AggregateBlockCheck<Q>
        & Strict<Q, AggregateQuery<Model, Lang, HasI18n>>
        & NoInfer<AggregateQuery<Model, Lang, HasI18n>>,
      // deno-lint-ignore no-explicit-any
    ) => 0 extends 1 & Q ? QueryPromise<any>
      : Q['subscribe'] extends SubscribeKnob
        ? Subscription<AggregateQuery<Model, Lang, HasI18n>, R>
      : QueryPromise<R>;

    // `having` and `orderBy` are re-checked against the query's actual `by`
    // columns via the parameter intersection — a plain column outside `by`
    // fails here even though GroupByQuery's own members are by-wide
    // (specs/aggregates.md). `subscribe` discriminates the return type
    // (audit 2026-07 §4 point 2), same as findMany.
    groupBy: <
      Q extends GroupByQuery<Model, GroupByKey<Model>, Lang, HasI18n> =
        GroupByQuery<Model, GroupByKey<Model>, Lang, HasI18n>,
    >(
      query:
        & Q
        & HavingByCheck<Model, Q>
        & GroupOrderCheck<Model, Q>
        & Strict<Q, GroupByQuery<Model, GroupByKey<Model>, Lang, HasI18n>>
        & NoInfer<GroupByQuery<Model, GroupByKey<Model>, Lang, HasI18n>>,
      // deno-lint-ignore no-explicit-any
    ) => 0 extends 1 & Q ? QueryPromise<any[]>
      : Q['subscribe'] extends SubscribeKnob ? PaginatedResult<
          GroupByQuery<Model, GroupByKey<Model>, Lang, HasI18n>,
          GroupByResult<Model, Q>
        >
      : QueryPromise<GroupByResult<Model, Q>[]>;

    // Mutations (specs/mutations.md): singular forms resolve the projected row
    // (runtime throws on no match); bulk forms resolve the affected-row count,
    // or stream rows one-by-one when the query carries `stream: true`.

    create: <
      Q extends CreateQuery<Model, Lang, HasI18n> = CreateQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query:
        & Q
        & Strict<Q, CreateQuery<Model, Lang, HasI18n>>
        & NoInfer<CreateQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      FindManyRow<Model, Q>
    >;

    createMany: <
      Q extends CreateManyQuery<Model, Lang, HasI18n> = CreateManyQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query:
        & Q
        & Strict<Q, CreateManyQuery<Model, Lang, HasI18n>>
        & NoInfer<CreateManyQuery<Model, Lang, HasI18n>>
        & ConflictMode<Q>,
    ) => Q extends { stream: true } ? MutationStream<
        FindManyRow<Model, Q>
      >
      : QueryPromise<number>;

    update: <
      Q extends UpdateQuery<Model, Lang, HasI18n> = UpdateQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query:
        & Q
        & Strict<Q, UpdateQuery<Model, Lang, HasI18n>>
        & NoInfer<UpdateQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      FindManyRow<Model, Q>
    >;

    updateMany: <
      Q extends UpdateManyQuery<Model, Lang, HasI18n> = UpdateManyQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query:
        & Q
        & Strict<Q, UpdateManyQuery<Model, Lang, HasI18n>>
        & NoInfer<UpdateManyQuery<Model, Lang, HasI18n>>,
    ) => Q extends { stream: true } ? MutationStream<
        FindManyRow<Model, Q>
      >
      : QueryPromise<number>;

    upsert: <
      Q extends UpsertQuery<Model, Lang, HasI18n> = UpsertQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query:
        & Q
        & Strict<Q, UpsertQuery<Model, Lang, HasI18n>>
        & NoInfer<UpsertQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      FindManyRow<Model, Q>
    >;

    delete: <
      Q extends DeleteQuery<Model, Lang, HasI18n> = DeleteQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query:
        & Q
        & Strict<Q, DeleteQuery<Model, Lang, HasI18n>>
        & NoInfer<DeleteQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      FindManyRow<Model, Q>
    >;

    deleteMany: <
      Q extends DeleteManyQuery<Model, Lang, HasI18n> = DeleteManyQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query:
        & Q
        & Strict<Q, DeleteManyQuery<Model, Lang, HasI18n>>
        & NoInfer<DeleteManyQuery<Model, Lang, HasI18n>>,
    ) => Q extends { stream: true } ? MutationStream<
        FindManyRow<Model, Q>
      >
      : QueryPromise<number>;
  }
  & SoftDeleteClient<Model, Lang, HasI18n>
  & I18nClient<Model, Lang, Translated>;

// restore/restoreMany exist only on soft-deletable models — absent, not
// never-typed, on everything else (the $refresh pattern; specs/soft-delete.md).
// They mirror the singular/bulk mutation split: row vs count-or-stream.
type SoftDeleteClient<Model, Lang extends string, HasI18n extends boolean> =
  [DeletedAtKey<Model>] extends [never] ? unknown
    : {
      restore: <
        Q extends RestoreQuery<Model, Lang, HasI18n> = RestoreQuery<
          Model,
          Lang,
          HasI18n
        >,
      >(
        query:
          & Q
          & Strict<Q, RestoreQuery<Model, Lang, HasI18n>>
          & NoInfer<RestoreQuery<Model, Lang, HasI18n>>,
      ) => QueryPromise<
        FindManyRow<Model, Q>
      >;

      restoreMany: <
        Q extends RestoreManyQuery<Model, Lang, HasI18n> = RestoreManyQuery<
          Model,
          Lang,
          HasI18n
        >,
      >(
        query:
          & Q
          & Strict<Q, RestoreManyQuery<Model, Lang, HasI18n>>
          & NoInfer<RestoreManyQuery<Model, Lang, HasI18n>>,
      ) => Q extends { stream: true } ? MutationStream<
          FindManyRow<Model, Q>
        >
        : QueryPromise<number>;
    };

// Translation management (specs/i18n.md), present only on translated models.
// The shadow table itself is never a client model: $translations lists a
// row's available langs; $deleteTranslation removes one (deleting the last
// remaining translation row is a runtime error — hard-delete the parent
// instead) and resolves the remaining langs.
type I18nClient<Model, Lang extends string, Translated extends boolean> =
  Translated extends true ? {
      $translations: (query: { where: UniqueWhere<Model> }) => Promise<Lang[]>;

      $deleteTranslation: (
        query: { where: UniqueWhere<Model>; lang: Lang },
      ) => Promise<Lang[]>;
    }
    : unknown;

/** A member another ORM's habit reaches for, typed so the call's error
 * quotes `Text` — what cosmo calls it (B430).
 * @internal */
export type NotAVerb<Text extends string> = { readonly [K in Text]: never };

// Views keep the full read surface — subscriptions and both pagination modes
// included — and simply have no mutation members (specs/views.md).
export type ReadonlyModelClient<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = Pick<
  ModelClient<Model, Lang, HasI18n>,
  | 'findOne'
  | 'findMany'
  | 'cursorOf'
  | 'findFirst'
  | 'findUnique'
  | 'findFirstOrThrow'
  | 'findUniqueOrThrow'
  | '$raw'
  | 'count'
  | 'aggregate'
  | 'groupBy'
>;

export type MaterializedViewClient<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = ReadonlyModelClient<Model, Lang, HasI18n> & {
  $refresh(options?: { concurrently?: boolean }): Promise<void>;
};

type HasI18nEntry<Entry> = Entry extends { i18n: object } ? true : false;

// Where `lang` is live (specs/i18n.md "lang reach"): on a translated model,
// and on every model from which a translated one is reachable through
// relations — a nested read inherits the top-level lang, so an untranslated
// parent including a translated child is exactly where the knob does work.
// The never-block stays for models that reach no translation table (and for
// a client with none at all): there the knob is dead. A search outward from
// the one model asked about (B199), level by level, that stops at the first
// translated model it reaches: what a query pays is the part of the graph
// between its model and a translation table, usually a hop or two. It was
// the registry's whole closure — every model that reaches one, a fixed point
// over every model's adjacency — which a file pays again whenever its client
// type is re-derived, and an editor re-derives it on every keystroke. Each
// adjacency lookup is one `TableIndex` read for a branded target (B74) and
// an O(N) structural scan for an unbranded one. A registry with no
// translated model pays none of it: no translated keys, answered before the
// first step (B73 — that round was ~310K instantiations of a 200-table
// schema's first query; `deno task bench:types` holds the line). `Adjacent`
// is the registered keys a model's relation targets resolve to, by the same
// structural rule as `Registered`, except a tie counts every candidate:
// reachability wants the superset.
type RelationRefs<T> = T extends BelongsToTag<infer Ref> ? NonNullable<Ref>
  : T extends HasOneTag<infer Ref> ? NonNullable<Ref>
  : T extends HasManyTag<infer Ref> ? Ref
  : T extends HasOneThroughTag<infer Ref, unknown, unknown, infer Through>
    ? NonNullable<Ref> | Through
  : T extends HasManyThroughTag<infer Ref, unknown, unknown, infer Through>
    ? Ref | Through
  : never;

type Adjacent<M extends ModelsCombined, K extends keyof M> = RegisteredKey<
  M,
  RelationRefs<M[K]['withRelations'][RelationKey<M[K]['withRelations']>]>
>;

type TranslatedKeys<M extends ModelsCombined> = {
  [K in keyof M]: HasI18nEntry<M[K]> extends true ? K : never;
}[keyof M];

/** The adjacency of every key of `Frontier` (distributes). */
type AdjacentOf<M extends ModelsCombined, Frontier> = Frontier extends keyof M
  ? Adjacent<M, Frontier>
  : never;

/** One level of the search: true once the frontier holds a translated key,
 * false once it is empty; otherwise the next frontier is what it reaches
 * that was not seen before. Tail-recursive. */
type Reaches<
  M extends ModelsCombined,
  Frontier extends keyof M,
  Seen extends keyof M,
  Translated extends keyof M,
> = [Frontier] extends [never] ? false
  : [Extract<Frontier, Translated>] extends [never]
    ? Exclude<AdjacentOf<M, Frontier>, Seen> extends infer Next extends keyof M
      ? Reaches<M, Next, Seen | Next, Translated>
    : false
  : true;

type LangLive<M extends ModelsCombined, K extends keyof M> =
  TranslatedKeys<M> extends infer Translated extends keyof M
    ? [Translated] extends [never] ? false : Reaches<M, K, K, Translated>
    : false;

// StripModelTags removes the view brand keys before the model reaches the
// query machinery, so `__view` never surfaces in Select/Where/Result.
// `InTx` (specs/row-locking.md): true on the clients a $transaction hands
// out, where reads may `lock` their rows; false on the client itself and on
// `$primary`.
export type BaseClient<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
  InTx extends boolean = false,
> =
  & {
    [Key in keyof M]: M[Key]['withRelations'] extends MaterializedTag
      ? MaterializedViewClient<
        StripModelTags<ClientModel<M, Key>>,
        L['langs'],
        LangLive<M, Key>
      >
      : M[Key]['withRelations'] extends ViewTag ? ReadonlyModelClient<
          StripModelTags<ClientModel<M, Key>>,
          L['langs'],
          LangLive<M, Key>
        >
      : ModelClient<
        ClientModel<M, Key>,
        L['langs'],
        LangLive<M, Key>,
        HasI18nEntry<M[Key]>,
        InTx
      >;
  }
  // Raw SQL, available on every client flavor including both transaction
  // clients — a typed transaction shouldn't be unable to carry raw SQL
  // (specs/transactions.md housekeeping note).
  & { $execute: Sql };

// ---------------------- Custom columns (specs/custom-columns.md) ----------

// What a resolver may depend on: Select-shaped, minus the model's own
// app-resolver columns — resolver-on-resolver deps would make resolution
// order a runtime graph problem. CustomSql keys stay selectable in deps (SQL
// computes them like any column); nested relations expose their own custom
// columns, which a runtime must reject (top-level-only enforcement — the
// recursive parallel Select isn't worth the surface).
/** @internal */
export type DepsSelect<Model> = Omit<Select<Model>, CustomKey<Model>>;

// The batched app resolver: one call per query, rows in / values out,
// positionally aligned (values[i] belongs to rows[i]) — O(N) solved by
// construction; a cheap per-row computation is just rows.map. `deps` is
// Select-shaped so a resolver can demand relational data; the runtime
// fetches deps even when the caller's select didn't ask for them (they are
// never added to the caller's result). Rows are typed from Deps; with no
// deps the resolver sees the default row shape. `Args = never` (argless)
// resolvers simply omit the second parameter.
export type CustomResolver<
  Model,
  Value,
  Args = never,
  Deps extends DepsSelect<Model> | undefined = undefined,
> = {
  deps?: Deps;
  // Rows intersect the PK row: the runtime always fetches the primary key
  // (it needs row identity to merge resolver output back), so every resolver
  // can rely on it — and it is what makes these precisely-typed resolvers
  // assignable to the deps-agnostic registry entries below (whose rows are
  // the PK row alone, checked bivariantly via method syntax).
  // `[Deps] extends [Select<Model>]` is non-distributive on purpose. While
  // `defineCustom` is still inferring `D`, `Deps` is an open type variable
  // and a naked `Deps extends Select<Model>` is a deferred conditional whose
  // constraint TS computes by substituting the whole `Select<Model>` — on
  // the resolved model that walks Select/Where/OrderBy of every relation
  // target, the entire schema graph (14 s and 5M+ instantiations on the type
  // suite, TS2589). The tuple form defers without that substitution; `Deps`
  // is never a union here.
  resolve(
    rows: (
      & UnwrapModel<PKeyPart<Model>>
      & Result<Model, [Deps] extends [Select<Model>] ? Deps : undefined>
    )[],
    args: Args,
  ): Promise<Value[]> | Value[];
};

// The SQL-expression flavor: the runtime interpolates the returned fragment
// into the SELECT/WHERE/ORDER BY position; `sql` is the client's postgres.js
// tag. The fragment must evaluate to the column's declared value type — a
// runtime contract, not provable in types. `Keys` is the registry's model
// keys, which `reads` names (specs/custom-columns.md "Reading other tables");
// it defaults to `never`, so a resolver annotated without the registry names
// no reads and stays assignable to every registry's slot. `Props` types
// `col`, the qualified column reference `$sql` builders get too (the
// registry supplies the model's `RawColumnProp`s); it defaults to `never`
// for the same reason.
//
// `pure: true` (B96) is the promise that the fragment's text depends on which
// args are present, never on their values. The args then arrive as bound
// parameters (`BoundArgs`) — interpolate them, never compute from them — and
// a query over the column is served from the statement cache instead of
// compiling fresh on every call.
export type CustomSqlResolver<
  Args = never,
  Keys extends string = never,
  Props = never,
> =
  | {
    /** `col(prop)` references one of the row's own columns, qualified to
     * the alias cosmo gives its table — the spelling that stays correct
     * inside a subquery whose table shares the column's name. */
    sql(sql: Sql, args: Args, col: (prop: Props) => Fragment): Fragment;
    /** The models whose tables the fragment reads beyond its own — a
     * subquery, a join. A live query or cached read over the column is then
     * invalidated by their writes too; a fragment that reads another table
     * without naming it here goes stale on that table's writes. */
    reads?: readonly Keys[];
    pure?: false;
  }
  | {
    sql(
      sql: Sql,
      args: BoundArgs<Args>,
      col: (prop: Props) => Fragment,
    ): Fragment;
    reads?: readonly Keys[];
    /** The text depends on which args are present, never on their values:
     * the args arrive as bound parameters and the compile is cached. */
    pure: true;
  };

/** A pure expression's args (B96): each one a bound parameter for the
 * fragment to interpolate. Its value is the call's, not the compile's, so
 * nothing may be computed from it; a plain-object arg (a GeoJSON point)
 * @internal
 * binds as its JSON text. */
export type BoundArgs<Args> = { [K in keyof Args]: Fragment };

type CustomArgsOf<Column> = NonNullable<Column> extends CustomTag<infer A> ? A
  : never;
type CustomSqlArgsOf<Column> = NonNullable<Column> extends CustomSqlTag<infer A>
  ? A
  : never;

// The registry's resolver map: every declared custom column must be
// configured — a Custom column without a resolver is a runtime error waiting
// for its first select. The registry cannot quantify over each entry's deps
// (that inference belongs to `defineCustom`, below), so its rows are the one
// guaranteed shape — the PK row; method syntax keeps the check bivariant, so
// a deps-precise CustomResolver (whose rows extend the PK row) assigns.
// Value and Args stay exact either way.
// `Model` is the raw registration (keys, args, values); `Rows` the resolved
// model (`ClientModel`) that types what a resolver reads — see `ModelOf`.
type RegistryResolvers<Model, Rows = Model> = {
  [Col in CustomKey<Model>]: {
    deps?: DepsSelect<Rows>;
    resolve(
      rows: UnwrapModel<PKeyPart<Model>>[],
      args: CustomArgsOf<Model[Col]>,
    ): Promise<Unwrap<Model[Col]>[]> | Unwrap<Model[Col]>[];
  };
};

// One model's entry: both maps are total, and a model without a flavor of
// custom column cannot carry that map at all (`?: never`). `Resolvers` is
// the seam `defineCustom` swaps its deps-precise map into.
type CustomEntry<
  Model,
  Rows = Model,
  Resolvers = RegistryResolvers<Model, Rows>,
  Keys extends string = string,
> =
  & ([CustomKey<Model>] extends [never] ? { resolvers?: never }
    : { resolvers: Resolvers })
  & ([CustomSqlKey<Model>] extends [never] ? { expressions?: never }
    : {
      expressions: {
        [Col in CustomSqlKey<Model>]: CustomSqlResolver<
          CustomSqlArgsOf<Model[Col]>,
          Keys,
          RawColumnProp<Model>
        >;
      };
    });

// Resolver rows are typed on the resolved model (relation deps see entry
// models); the key computations (which columns are Custom, their args) read
// the raw registration — resolution cannot change them, and computing them
// on the resolved model makes `defineCustom`'s inference instantiate the
// resolution over the whole registry while `K` is still open (TS2589).
type ModelOf<M extends ModelsCombined, K extends keyof M> = StripModelTags<
  ClientModel<M, K>
>;
type RawModelOf<M extends ModelsCombined, K extends keyof M> = StripModelTags<
  M[K]['withRelations']
>;

export type CustomConfig<M extends ModelsCombined> = {
  [
    Key in keyof M as [
      CustomKey<RawModelOf<M, Key>>,
      CustomSqlKey<RawModelOf<M, Key>>,
    ] extends [never, never] ? never : Key
  ]: CustomEntry<
    RawModelOf<M, Key>,
    ModelOf<M, Key>,
    RegistryResolvers<RawModelOf<M, Key>, ModelOf<M, Key>>,
    keyof M & string
  >;
};

// ---------------------- Scalar codecs (specs/extensible-scalars.md) --------

/** Text form ⇄ carrier for one Postgres type cosmo has no family for. */
export interface ScalarCodec<T> {
  /** Postgres output text → the declared carrier. */
  parse(text: string): T;
  /** The declared carrier → Postgres input text. */
  serialize(value: T): string;
}

// The Opaque columns of one model: property → PgType key. The tag is asked
// directly, without unwrapping (B199): `Unwrap<T, OpaqueTag>` stopped at the
// column itself whenever it carried the tag, so its answer always was "does
// it carry OpaqueTag" — reached by stripping every other column's tags one
// at a time first, and distributing over an enum's labels (B155: 100 enums
// of 96 labels made `createClient` one 2.06M-instantiation statement). Every
// tagger is an intersection (`Tagged`), which is what makes the direct test
// exact; B75 judged the saving not worth leaving the unwrap idiom when the
// scan was paid once per program, but an editor pays it on every keystroke
// in any file that re-derives the client's type. Over every key, not
// `ScalarKey`: that selector's relation test was most of what remained, and
// no relation carries the tag. A `never`-typed key is skipped explicitly —
// `ScalarKey` counted it as every type.
type OpaqueKey<Model> = {
  [Key in keyof Model]-?: [Model[Key]] extends [never] ? never
    : [NonNullable<Model[Key]>] extends [OpaqueTag] ? Key
    : never;
}[keyof Model];
type OpaquePgType<Model, Key extends keyof Model> = NonNullable<
  Model[Key]
> extends OpaqueTag<infer P, unknown> ? P : never;

/** Every PgType the registry's Opaque columns name. */
type OpaquePgTypes<M extends ModelsCombined> = {
  [K in keyof M]: {
    [Col in OpaqueKey<RawModelOf<M, K>>]: OpaquePgType<RawModelOf<M, K>, Col>;
  }[OpaqueKey<RawModelOf<M, K>>];
}[keyof M];

/** The carrier declared for one PgType: the union over every column of that
 * type (one Postgres type, one carrier — declare them alike). */
type OpaqueCarrier<M extends ModelsCombined, P extends string> = {
  [K in keyof M]: {
    [Col in OpaqueKey<RawModelOf<M, K>>]: CarrierIf<RawModelOf<M, K>, Col, P>;
  }[OpaqueKey<RawModelOf<M, K>>];
}[keyof M];
type CarrierIf<Model, Col extends keyof Model, P extends string> =
  OpaquePgType<Model, Col> extends P ? Unwrap<NonNullable<Model[Col]>> : never;

/** `createClient`'s `scalars` option: one codec per PgType the models declare
 * `Opaque` columns for — required when any such column carries a non-string
 * type (a declared parser the runtime does not have would make the type lie),
 * optional text pass-through otherwise. */
export type ScalarsConfig<M extends ModelsCombined> = [
  OpaquePgTypes<M>,
] extends [never] ? { [pgType: string]: never } // no Opaque column: only {}
  : ScalarsEntries<M>;
type ScalarsEntries<M extends ModelsCombined> =
  & {
    [
      P in OpaquePgTypes<M> as [OpaqueCarrier<M, P>] extends [string] ? never
        : P
    ]: ScalarCodec<OpaqueCarrier<M, P>>;
  }
  & {
    [
      P in OpaquePgTypes<M> as [OpaqueCarrier<M, P>] extends [string] ? P
        : never
    ]?: ScalarCodec<OpaqueCarrier<M, P>>;
  };

/** The `scalars` member of `ClientOptions`: required as a whole exactly when
 * some PgType needs a codec (a non-string carrier), so a missing registry is
 * caught at `createClient`, not at the first decoded row. */
export type ScalarsOption<M extends ModelsCombined> = [
  keyof {
    [
      P in OpaquePgTypes<M> as [OpaqueCarrier<M, P>] extends [string] ? never
        : P
    ]: true;
  },
] extends [never] ? { scalars?: ScalarsConfig<M> }
  : { scalars: ScalarsConfig<M> };

// ---------------------- Column codecs (B358) ----------------------

/** The stored form ⇄ carrier of the columns tagged `Codec<Name, …>`: `parse`
 * gets what the column reads as without the codec (a `string` for text, the
 * document for json), `serialize` returns it. Never called with SQL NULL. */
export interface ColumnCodec<T, Raw = string> {
  /** The column's stored value → the carrier. */
  parse(raw: Raw): T;
  /** The carrier → the column's stored value. `null` writes SQL NULL; over
   * a json column whose document may be `null`, `JsonNull` writes that
   * document (B360). */
  serialize(value: T): Raw | (null extends Raw ? typeof JsonNull : never);
}

// The codec columns of one model, asked directly of the tag (the OpaqueKey
// maneuver, B199).
type CodecColumn<Model> = {
  [Key in keyof Model]-?: [Model[Key]] extends [never] ? never
    : [NonNullable<Model[Key]>] extends [CodecTag] ? Key
    : never;
}[keyof Model];
type CodecNameOf<Model, Key extends keyof Model> = NonNullable<
  Model[Key]
> extends CodecTag<infer N, unknown, unknown> ? N : never;

/** The models with a `Codec` column, asked of the value union
 * `ClientTagged` already narrowed: a mapped type over every column of every
 * model put 30 % on `createClient` for a schema with none (bench/types.ts). */
type CodecModelKey<M extends ModelsCombined> = {
  [K in keyof M]: [Extract<ClientTagged<M, K>, CodecTag>] extends [never]
    ? never
    : K;
}[keyof M];

/** Every codec name the registry's columns carry. */
type CodecNames<M extends ModelsCombined> = CodecNameIn<
  Extract<ClientTagged<M, CodecModelKey<M>>, CodecTag>
>;
type CodecNameIn<T> = T extends CodecTag<infer N, unknown, unknown> ? N
  : never;

/** One name's carrier and raw form: the union over its columns (one codec,
 * one carrier — declare them alike). */
type CodecSide<
  M extends ModelsCombined,
  N extends string,
  Raw extends boolean,
> = {
  [K in CodecModelKey<M>]: {
    [Col in CodecColumn<RawModelOf<M, K>>]: CodecSideIf<
      RawModelOf<M, K>,
      Col,
      N,
      Raw
    >;
  }[CodecColumn<RawModelOf<M, K>>];
}[CodecModelKey<M>];
type CodecSideIf<
  Model,
  Col extends keyof Model,
  N extends string,
  Raw extends boolean,
> = CodecNameOf<Model, Col> extends N
  ? Raw extends true
    ? NonNullable<Model[Col]> extends CodecTag<string, unknown, infer R> ? R
    : never
  : Unwrap<NonNullable<Model[Col]>>
  : never;

/** `createClient`'s `codecs` option: one codec per name the models' `Codec`
 * columns carry, each typed over its carrier and the column's stored form. */
export type CodecsConfig<M extends ModelsCombined> = {
  [N in CodecNames<M>]: ColumnCodec<
    CodecSide<M, N, false>,
    CodecSide<M, N, true>
  >;
};

/** The `codecs` member of `ClientOptions` (B358): required exactly when a
 * model declares a `Codec` column — without its codec the column would read
 * as its stored form under a carrier's type. */
export type CodecsOption<M extends ModelsCombined> = [CodecModelKey<M>] extends
  [never] ? { codecs?: { [name: string]: never } }
  : { codecs: CodecsConfig<M> };

/** The `custom` member of `ClientOptions` (B271): required exactly when some
 * model declares a Custom or CustomSql column, so a missing configuration is
 * a compile error at `createClient` — it was optional, and the omission
 * threw `invalid metadata — Custom column … has no resolver configured` at
 * run time. Optional without `strictNullChecks`, where `createClient`'s one
 * error is the setting's (`RequireStrictNullChecks`, B227).
 * @internal */
export type CustomOption<M extends ModelsCombined> = undefined extends string
  ? { custom?: CustomConfig<M> }
  : [CustomModelKey<M>] extends [never] ? { custom?: CustomConfig<M> }
  : { custom: CustomConfig<M> };

/** The models with a Custom or CustomSql column: each model's value union,
 * `Extract`ed for the tags' discriminants. `keyof CustomConfig<M>` ran both
 * key selectors over every column of every model and doubled
 * `createClient`'s cost; a mapped type over the columns cost more than this
 * on every schema, though it meets an enum's labels once each here
 * (bench/types.ts, B271). */
type CustomModelKey<M extends ModelsCombined> = {
  [K in keyof M]: [
    Extract<ClientTagged<M, K>, { __custom: true } | { __customSql: true }>,
  ] extends [never] ? never
    : K;
}[keyof M];

/** The columns of model `K` whose tags shape the client itself — Custom and
 * CustomSql (`custom` required) and Tenant (the root client's members): one
 * `Extract` over the model's value union, shared by `CustomModelKey`,
 * `TenantModelKey` and `CodecModelKey` (B358), which each ask it again over
 * its few members. Two
 * passes over every column cost a schema without tenancy 8 % more at
 * `createClient` (bench/types.ts, B260). */
type ClientTagged<M extends ModelsCombined, K extends keyof M> = Extract<
  M[K]['withRelations'][keyof M[K]['withRelations']],
  { __custom: true } | { __customSql: true } | TenantTag | CodecTag
>;

// ---------------------- Class statics (specs/class-statics.md) ------------

/** The per-model slice of `CustomConfig<M>`: what one model's `custom` entry
 * — and one class's `cosmo` static — must be. A model without custom columns
 * has the empty slice (`{ resolvers?: never; expressions?: never }`). */
export type ModelCustomConfig<M extends ModelsCombined, K extends keyof M> =
  CustomEntry<
    RawModelOf<M, K>,
    ModelOf<M, K>,
    RegistryResolvers<RawModelOf<M, K>, ModelOf<M, K>>,
    keyof M & string
  >;

/** The statics `customFrom` reads off a class: the model key `generate
 * --classes` emits, and — on a subclass that configures its model — the
 * @internal
 * config block. */
export type CustomStatics<M extends ModelsCombined, K extends keyof M> = {
  readonly cosmoModel: K;
  readonly cosmo?: ModelCustomConfig<M, K>;
};

/** What `customFrom` accepts: a class carrying the statics (`cosmo` optional
 * — a bare shape class contributes nothing), or a plain object of per-model
 * slices for config that lives elsewhere. A class with `cosmo` but no
 * @internal
 * `cosmoModel` fits neither arm. */
export type CustomSource =
  | { readonly cosmoModel: string; readonly cosmo?: object }
  | {
    readonly cosmoModel?: undefined;
    readonly [model: string]: object | undefined;
  };

// One source's contribution: `{ [cosmoModel]: cosmo }` for a configuring
// class, the object itself for an object source, nothing for a bare shape
// class (an empty object type, not `unknown` — `unknown` would swallow the
// intersection below).
type SourceConfig<Src> = Src extends
  { readonly cosmoModel: infer K extends string }
  ? Src extends { readonly cosmo: infer Block } ? { [P in K]: Block }
  : Record<never, never>
  : Src;

/** `customFrom`'s return: every source's contribution, intersected — the
 * per-model slices of the models the sources cover, which `createClient`'s
 * `custom: CustomConfig<M>` then checks for completeness (a covered model
 * carries its exact slice; a model with custom columns nobody covers is the
 * @internal
 * usual "property is missing"). */
export type CustomFrom<S extends readonly CustomSource[]> = UnionToIntersection<
  { [I in keyof S]: SourceConfig<S[I]> }[number]
>;

// `defineCustom`'s deps inference. `D` is inferred `const` from the literal
// (so `true` stays `true` and nested selects keep their shape) as one slot
// per Custom column — `unknown` where an entry has no deps. The const
// inference leaves the literal `readonly`; `Writable` strips that again so
// rows come out as the plain shapes CustomResolver produces, intersected
// with the original so the Deps constraint stays provable.
type Writable<T> = T extends (...args: never[]) => unknown ? T
  : T extends object ? { -readonly [K in keyof T]: Writable<T[K]> }
  : T;
type DepsArg<X, Model> = X extends DepsSelect<Model> ? Writable<X> & X
  : undefined;

/** The deps map `defineCustom` infers: one slot per Custom column.
 * @internal */
export type CustomDeps<M extends ModelsCombined, K extends keyof M> = Record<
  CustomKey<RawModelOf<M, K>>,
  unknown
>;

// The deps-precise resolver map: homomorphic over the inferred `D` so TS
// infers each slot from its entry's `deps` (a reverse mapped type — the
// sibling `resolve` arrow is context-sensitive and would block inference
// were the whole map the type variable); keys outside the model's Custom
// columns collapse to `never`, so an unknown column is rejected where it is
// written.
type PreciseResolvers<Model, Rows, D> = {
  [Col in keyof D]: Col extends CustomKey<Model> ? CustomResolver<
      Rows,
      Unwrap<Model[Col]>,
      CustomArgsOf<Model[Col]>,
      DepsArg<D[Col], Rows>
    >
    : never;
};

/** A definer's argument: the model's slice with rows typed from each
 * resolver's own `deps`. */
export type DefineCustomConfig<
  M extends ModelsCombined,
  K extends keyof M,
  D extends CustomDeps<M, K>,
> = CustomEntry<
  RawModelOf<M, K>,
  ModelOf<M, K>,
  PreciseResolvers<RawModelOf<M, K>, ModelOf<M, K>, D>,
  keyof M & string
>;

/** What `defineCustom<M>()` returns: `define(model, config)` — the model key
 * as a value so `K` and the deps map infer together (TS infers all type
 * arguments or none, which is why `M` alone lives on the outer call). The
 * result is the registry slice `CustomConfig<M>[K]`, i.e. exactly what a
 * @internal
 * class's `cosmo` static and `customFrom` expect. */
export type CustomDefiner<M extends ModelsCombined> = <
  K extends keyof M,
  const D extends CustomDeps<M, K>,
>(
  model: K,
  config: DefineCustomConfig<M, K, D>,
) => ModelCustomConfig<M, K>;

// ---------------------- Transactions (specs/transactions.md) --------------

export type IsolationLevel =
  | 'read committed'
  | 'repeatable read'
  | 'serializable';

// Lowercase SQL spellings (BEGIN ISOLATION LEVEL REPEATABLE READ) — the
// repo's Postgres-native posture. No 'read uncommitted': Postgres accepts the
// spelling but runs it as 'read committed'; offering it would type-bless a
// lie. The union branch pins DEFERRABLE to its one meaningful combination —
// serializable + read-only — so every other spelling is unwritable.
// The three members both branches share sit in an intersection rather than
// being repeated: the union stays weak (every member of its first branch
// optional), so the batch form's array argument still cannot fall through to
// the options overload.
export type TransactionOptions =
  & (
    | {
      isolationLevel?: IsolationLevel;
      readOnly?: boolean;
      deferrable?: never;
    }
    | {
      // SET TRANSACTION … DEFERRABLE only means anything on a serializable
      // read-only transaction; every other spelling is unwritable.
      isolationLevel: 'serializable';
      readOnly: true;
      deferrable: true;
    }
  )
  & {
    /** `SET LOCAL statement_timeout` for this transaction, in milliseconds;
     * `0` is Postgres's own spelling for no limit. Omitted emits nothing
     * (specs/transactions.md). */
    statementTimeout?: number;
    /** `SET LOCAL lock_timeout`, milliseconds; `0` = no limit. */
    lockTimeout?: number;
    /** Cancels every statement this transaction dispatches, and stops the
     * retry loop (specs/cancellation.md). Control statements — BEGIN,
     * COMMIT, ROLLBACK, SAVEPOINT, the SET LOCALs — are never cancelled. */
    signal?: AbortSignal;
  };

// Retry (specs/transactions.md) is the callback form's alone: a batch's
// QueryPromises dispatch once by contract and a manual transaction has no
// callback to re-run, so the other two overloads take TransactionOptions
// itself and a fresh literal carrying `retry` fails there.
/** @internal */
export type RetryKnob = true | {
  /** Total attempts including the first; an integer ≥ 1, default 10.
   * `attempts: 1` spells "no retry". */
  attempts?: number;
  /** Milliseconds before the nth retry, 1-based (`delay(1)` runs before the
   * first one). Default a full-jitter backoff,
   * `random() · min(1000, 10 · 2^n)` (B210): losers that restart together
   * collide again. */
  delay?: number | ((attempt: number) => number);
  /** Which failures to retry; `attempt` is the 1-based number of the one
   * that just failed. Default: `error instanceof ConcurrencyError`. */
  on?: (error: unknown, attempt: number) => boolean;
};

// A handle scopes the pair of legal follow-ups; string-keyed ROLLBACK TO
// spellings on the client would allow rolling back to names never created.
export type Savepoint = {
  release(): Promise<void>; // RELEASE SAVEPOINT — folds into the transaction
  rollback(): Promise<void>; // ROLLBACK TO SAVEPOINT — discards work since
};

// Savepoints are manual-client-only: the callback form is all-or-nothing by
// design (resolve → COMMIT, throw → ROLLBACK); a workflow that needs partial
// retreat is precisely what the manual client is for.
export type TransactionClient<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
  Mode extends Tenancy = 'root',
> = TenancyClient<M, L, true, Mode> & {
  $commit: () => Promise<void>;
  $rollback: () => Promise<void>;
  $savepoint: (name?: string) => Promise<Savepoint>;
};

// ---------------------- Tenant scopes (specs/tenant-scopes.md) ----------

/** Which client a model client belongs to: the root one, which refuses the
 * tenant-scoped models; a `$scope(…)` one, which filters and stamps them;
 * or `$unscoped`, which reaches every tenant's rows. A schema without a
 * `Tenant` column has only the root client, and it is today's. */
export type Tenancy = 'root' | 'scoped' | 'unscoped';

/** The registered keys whose model carries a `Tenant` column, from the
 * columns `ClientTagged` already found — a `TenantKey` per model mapped
 * every column of every model and cost a schema without tenancy 10 % more
 * at `createClient` (bench/types.ts, B260). */
type TenantModelKey<M extends ModelsCombined> = {
  [K in keyof M]: [Extract<ClientTagged<M, K>, TenantTag>] extends [never]
    ? never
    : K;
}[keyof M];

/** The tenant column's property and value type, from the tagged models —
 * one column name per schema, so they agree (`generate` refuses a
 * disagreement). */
type TenantPropOf<M extends ModelsCombined> = {
  [K in TenantModelKey<M>]: TenantKey<M[K]['withRelations']>;
}[TenantModelKey<M>];

type TenantValueOf<M extends ModelsCombined> = {
  [K in TenantModelKey<M>]: NonNullable<
    Unwrap<
      M[K]['withRelations'][
        TenantKey<M[K]['withRelations']> & keyof M[K]['withRelations']
      ]
    >
  >;
}[TenantModelKey<M>];

/** `db.$scope`'s argument: the tenant column's one value. */
export type ScopeValue<M extends ModelsCombined> = {
  [P in TenantPropOf<M> & PropertyKey]: TenantValueOf<M>;
};

/** The models of one client flavor, with `$execute`: every model, except on
 * the root client of a schema with tenant-scoped models, which leaves them
 * out and offers `$scope` / `$unscoped` instead. Plumbing — the flavors are
 * named `ScopedClient`, `UnscopedClient`, `ScopedTransactionClient` and
 * `TransactionClient` (B324).
 * @internal */
export type TenancyClient<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
  InTx extends boolean = false,
  Mode extends Tenancy = 'root',
> = Mode extends 'root'
  ? [TenantModelKey<M>] extends [never] ? BaseClient<M, L, InTx>
  :
    & Omit<BaseClient<M, L, InTx>, TenantModelKey<M>>
    & {
      /** A client whose tenant-scoped models read and write one tenant's
       * rows: `where <tenant column> = value` on every statement that
       * reaches one, the column stamped on every create. Client-side, not
       * enforced by the database (specs/tenant-scopes.md). */
      $scope(
        value: ScopeValue<M>,
      ): InTx extends true ? TenancyClient<M, L, true, 'scoped'>
        : ScopedClient<M, L>;
      /** Every model, no tenant filter: cron jobs, admin tools, a login
       * lookup that has no tenant yet. */
      $unscoped: InTx extends true ? TenancyClient<M, L, true, 'unscoped'>
        : UnscopedClient<M, L>;
    }
  : BaseClient<M, L, InTx>;

/** What `db.$scope(value)` returns: every model, each tenant-scoped one
 * filtered and stamped by the value; its transactions are scoped too. */
export type ScopedClient<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
> = TenancyClient<M, L, false, 'scoped'> & TransactionMembers<M, L, 'scoped'>;

/** What `db.$unscoped` is: every model, no tenant filter, with the scoped
 * client's members — `$transaction` (unscoped too) and `$primary`. The
 * lifecycle members (`$disconnect`, `$metrics`, `$cache`, `$ready`,
 * `$verify`) are the root client's, reached as `db.…` (B321). */
export type UnscopedClient<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
> =
  & TenancyClient<M, L, false, 'unscoped'>
  & TransactionMembers<M, L, 'unscoped'>;

/** What `tx.$scope(value)` returns inside a root transaction: every model,
 * each tenant-scoped one filtered and stamped, on the transaction's
 * connection (B324). */
export type ScopedTransactionClient<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
> = TenancyClient<M, L, true, 'scoped'>;

// cosmo's types need `strictNullChecks` (B227). Without it `undefined` is
// assignable to everything, so the overloads keyed on `stream?: true` /
// `subscribe?: true` and the `undefined`-defaulted select/include parameters
// all match the wrong branch: `findMany` types as a RowStream and rows as `{}`,
// fifty errors pointing into cosmo. `createClient` takes its options
// intersected with the first type and returns through the second, so the
// setting produces one error naming the fix and an untyped client behind it.
// `undefined extends string` is not generic: under strictNullChecks both
// resolve on the spot, to `unknown` and to the client type itself.
/** @internal */
export type RequireStrictNullChecks = undefined extends string ? {
    'cosmo requires strictNullChecks (or strict) in tsconfig.json': never;
  }
  : unknown;
/** @internal */
// deno-lint-ignore no-explicit-any -- the error above is the one to read; a typed client would add fifty more
export type IfStrictNullChecks<T> = undefined extends string ? any : T;

// Overload order is load-bearing: function, then array, then the bare-options
// manual form as the catch-all. A plain Promise in the ops array does not
// fall through to the options overload — the weak-type rule refuses an array
// against the all-optional options object (probed; specs/transactions.md).
type TransactionMembers<
  M extends ModelsCombined,
  L extends LangConfig,
  Mode extends Tenancy,
> = {
  $transaction<R>(
    fn: (client: TenancyClient<M, L, true, Mode>) => Promise<R>,
    options?: TransactionOptions & { retry?: RetryKnob },
  ): Promise<R>;
  // The variadic [...P] keeps per-element inference: [qNumber, qString]
  // resolves Promise<[number, string]>, not Promise<(number | string)[]>.
  // Executed sequentially in one transaction, all-or-nothing. A
  // `$execute` statement is a member too (B222): lazy like a cosmo query,
  // it runs in order on the transaction's connection.
  $transaction<
    P extends readonly (QueryPromise<unknown> | PendingQuery<Row[]>)[],
  >(
    ops: [...P],
    options?: TransactionOptions,
  ): Promise<{ -readonly [K in keyof P]: Awaited<P[K]> }>;
  $transaction(
    options?: TransactionOptions,
  ): Promise<TransactionClient<M, L, Mode>>;
  /** The same models, dispatching on the primary (specs/read-replicas.md):
   * read-your-writes after a mutation. Identical to the client itself when
   * no replicas are configured. */
  $primary: Mode extends 'scoped' ? ScopedClient<M, L>
    : Mode extends 'unscoped' ? UnscopedClient<M, L>
    : TenancyClient<M, L, false, Mode>;
};

export type Client<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
  Mode extends Tenancy = 'root',
> = TenancyClient<M, L, false, Mode> & TransactionMembers<M, L, Mode> & {
  /** End what cosmo created (specs/client-lifecycle.md): every live
   * subscription (each emits `destroy`), the engine's replication consumer,
   * and — when `connection` was a URL — the pool. A caller-supplied `Sql` is
   * never ended; a durable slot is kept. `timeout` (ms) bounds the wait for
   * in-flight statements. Idempotent. */
  $disconnect(options?: { timeout?: number }): Promise<void>;
  /** A fresh snapshot of the client's counters (specs/observability.md). */
  $metrics(): Metrics;
  /** The read cache's escape hatch (specs/read-cache.md): drop every entry.
   * Marks already evict what a write touched, so this is for the cases the
   * stream cannot see — a restore from a backup, a migration run out of
   * band. A no-op when `cache.reads` was not configured. */
  $cache: { clear(): void };
  /** Compare the metadata artifact against the database's catalog once, on
   * demand (specs/metadata.md "Schema verification"): resolves when every
   * table and column the artifact declares is there and has the type and
   * nullability it records, and rejects with `SchemaMismatchError` — which
   * carries every difference — when they disagree. One statement against
   * `pg_catalog`, on the primary. Await it at boot, or from a readiness
   * probe, to learn that this build is running against the wrong schema
   * before a query does. */
  $verify(): Promise<void>;
  /** Resolves once the replication stream is live (B268,
   * specs/client-lifecycle.md "Ready"): from then on the read cache admits
   * results, and a write is seen by every live query registered after it.
   * Until then every read is a miss — the first ~0.3–0.8 s after
   * `createClient` — which a test asserting a hit, or a short-lived process,
   * would otherwise meet. Opens the stream if nothing has yet; rejects when
   * it cannot be opened (no publication, `wal_level` not `logical`), and on
   * a disconnected client. */
  $ready(): Promise<void>;
};

// ---------------------- Observability (specs/observability.md) -----------

/** One statement cosmo dispatched, reported to `createClient`'s `onQuery`
 * after it settled. Read-only: the hook cannot alter a query. */
export type QueryEvent = {
  /** Model key. */
  model: string;
  /** The model-client method the statement served (`findMany`, `create`,
   * `updateMany`, `$translations`, …). */
  verb: string;
  /** The query's `label` (B239), which the statement also carries as its
   * leading `/* label *\/` comment; `undefined` on an unlabelled query. */
  label: string | undefined;
  /** The statement ran on behalf of a live query (initial run, window
   * refresh, reload, navigation). */
  live: boolean;
  /** Statement text as dispatched, `$n` parameters. */
  sql: string;
  /** Parameter values in `$n` order. */
  params: readonly unknown[];
  /** Time on the connection: from the moment the statement became the one
   * its connection's backend works on to settle. The wait before that is
   * `queuedMs` — a statement aborted before it started reports 0 here. */
  durationMs: number;
  /** Time from dispatch to that start: waiting for a pool connection, or
   * behind another statement pipelined on the same connection. */
  queuedMs: number;
  /** Rows the statement returned; `undefined` on failure. */
  rows: number | undefined;
  /** The error the caller receives (already mapped to its cosmo class);
   * `undefined` on success. */
  error: Error | undefined;
  /** Which node served it (specs/read-replicas.md): the replica's index in
   * `connection.replicas`, or `null` for the primary — always `null` when
   * no replicas are configured. */
  replica: number | null;
  /** The client's `name` (B269), `undefined` on an unnamed client: which
   * client of several in one process sent it. */
  client: string | undefined;
};

/** Read-replica routing (specs/read-replicas.md), `null` when no replicas
 * are configured. */
export type ReplicaMetrics = {
  /** Statements served by a replica. */
  reads: number;
  /** Reads that hit a connection-level failure and were retried on the
   * primary. */
  failovers: number;
  /** Reads a standby cancelled on a conflict with recovery (replay needed
   * rows or a lock they held), each retried on the primary; the node stays
   * in service (B304). */
  conflicts: number;
  /** Live refreshes that waited for a replica to replay past their cause. */
  lsnWaits: number;
  /** Total ms spent in those waits. */
  lsnWaitMs: number;
  /** Live refreshes sent to the primary because no replica could be proven
   * caught up in time — a node reporting no replay LSN (not a standby)
   * included. */
  lsnFallbacks: number;
  /** Per replica, in `connection.replicas` order, each with its own pool. */
  nodes: readonly {
    reads: number;
    failovers: number;
    conflicts: number;
    parked: boolean;
    /** Out of recovery and not the primary — a standby promoted beside it
     * (B301): no read goes there until it is a standby again. */
    diverged: boolean;
    pool: PoolMetrics;
  }[];
};

/** A connection pool's gauges at the moment `$metrics()` was called
 * (specs/observability.md): the first numbers to read under load. */
export type PoolMetrics = {
  /** The pool's size (`max`). */
  max: number;
  /** Connections open or opening. */
  open: number;
  /** Open connections serving a statement, a transaction or a reservation. */
  busy: number;
  /** Open connections with nothing to do. */
  idle: number;
  /** Statements (and transactions) dispatched with no connection yet. */
  waiting: number;
};

/** One way the database and the metadata artifact disagree, as
 * `$verify()` / `verifySchema` found it (specs/metadata.md "Schema
 * verification"). Every difference the check found rides on
 * `SchemaMismatchError.differences`, in artifact order.
 *
 * - `relation` — the table (or i18n shadow table) is not there at all; the
 *   columns the artifact declares on it are not reported separately.
 * - `column` — the relation is there, the column is not.
 * - `type` — the column's `format_type()` spelling is not the one the
 *   artifact records.
 *
 * Nullability is deliberately not compared: `generate` records a generated
 * `TsVector` column as non-null whatever the database says (`extract.ts`),
 * so the comparison would report a difference on every schema that has one.
 */
export type SchemaDifference = {
  /** `collation`: the database compares the column under a nondeterministic
   * collation the artifact does not record, so live queries would key it as
   * plain text (specs/subscription-index.md "Canonical keys"). `setting`: a
   * server setting cosmo's readers depend on has a value they cannot read
   * (`bytea_output`, `extra_float_digits`; docs/deployment.md) — `column`
   * names the setting. `enum` (B215): the labels of an enum a column
   * decodes through differ — `expected` / `actual` list both sides, and
   * `prop` / `column` name the first column that uses it. `nullability`
   * (B215): the database allows NULL in a column the artifact says never
   * holds one (`'not null'` expected, `'nullable'` actual). `replication`
   * (B345): Postgres refuses every UPDATE and DELETE on the table — its
   * REPLICA IDENTITY FULL holds a generated column the client's publication
   * does not publish (18+; the message names `cosmo subscription-setup`). */
  kind:
    | 'relation'
    | 'column'
    | 'type'
    | 'collation'
    | 'setting'
    | 'enum'
    | 'nullability'
    | 'replication';
  /** The model key whose declaration this is; empty on a `setting`. */
  model: string;
  /** `schema.table` the artifact declares it on — the i18n shadow table for
   * a translated column; empty on a `setting`. */
  relation: string;
  /** The model property, when the column has one; absent for a missing
   * relation and for the i18n lang / parent-key columns, which no property
   * names. */
  prop?: string;
  /** The database column name, absent on a `relation` difference. */
  column?: string;
  /** What the artifact declares: the `pgType`, `'deterministic'` on a
   * `collation` difference, or `'not null'` / `'nullable'`. Absent on
   * `relation` and `column`, where the database has nothing to compare. */
  expected?: string;
  /** What the database has, same spellings. */
  actual?: string;
  /** The one-line rendering `SchemaMismatchError`'s message lists. */
  message: string;
};

/** `client.$metrics()`: cumulative counters since `createClient`, plus the
 * instantaneous `subscriptions`, `cache.size`, `lagMs` and `quietMs`. */
export type Metrics = {
  /** `totalMs` sums the statements' `durationMs` (time on the connection),
   * `queuedMs` their waits before it. */
  statements: {
    count: number;
    errors: number;
    totalMs: number;
    queuedMs: number;
  };
  /** Every `$transaction` that reached its `BEGIN` — all three forms, and
   * every attempt of a retried callback — and the attempts after the first,
   * so `retries / count` is a retrying workload's contention rate
   * (specs/transactions.md). `failed` counts those that did not commit, for
   * any reason (a body that threw, a failed statement, a cancel, a manual
   * `$rollback()`, COMMIT's own error); `commitErrors` the ones among them
   * that COMMIT itself refused — a deferred constraint, a serialization
   * failure — which no statement event reports. */
  transactions: {
    count: number;
    retries: number;
    failed: number;
    commitErrors: number;
  };
  /** The primary's pool. */
  pool: PoolMetrics;
  /** `null` when the statement cache is off. */
  cache: {
    hits: number;
    compiles: number;
    bypasses: number;
    size: number;
    /** What the kept shapes are estimated to hold — the gauge
     * `cache.maxBytes` bounds. */
    bytes: number;
    /** Distinct shapes dispatched prepared — the gauge
     * `cache.preparedShapes` bounds. */
    prepared: number;
  } | null;
  /** The read cache (specs/read-cache.md); `null` when `cache.reads` was
   * not configured. A hit costs no statement, so it appears here and
   * nowhere in `statements`. */
  readCache: {
    entries: number;
    /** What those entries are estimated to retain, in bytes — the gauge
     * `cache.reads.maxBytes` bounds (specs/read-cache.md "Bounds"). */
    bytes: number;
    hits: number;
    misses: number;
    /** Reads whose rows were stored. */
    admitted: number;
    /** Reads the admission rule turned away: a mark landed while they ran,
     * or the stream was not live enough to vouch for them. */
    refused: number;
    /** Entries a stale mark killed, plus entries a bound pushed out. */
    evicted: number;
    /** Reads whose rows alone exceeded `maxBytes` — the store's, or their
     * model's own — so no entry was kept: holding one would have emptied
     * the store (or the model's share) for a single answer. */
    oversized: number;
    /** Entries that reached their TTL. */
    expired: number;
    /** Times the store was emptied wholesale — `$cache.clear()`, or doubt
     * about the stream. */
    cleared: number;
    /** Reads that joined an identical read already in flight. */
    inflight: number;
  } | null;
  live: {
    /** Currently registered live queries. */
    subscriptions: number;
    /** Committed transactions consumed from the replication stream. */
    transactions: number;
    /** Row changes on watched tables matched against the index. */
    changes: number;
    /** Stale marks placed (wire, self-write and reconnect alike). */
    marks: number;
    /** Statements executed on behalf of live queries. */
    refreshes: number;
    refreshErrors: number;
    /** Members served by another member's shared execution. */
    rides: number;
    /** `data` emits skipped as unchanged. */
    suppressed: number;
    /** Stale marks dropped because their transaction was already visible
     * to a refresh of that subscription. */
    deduped: number;
    /** Paginated refreshes that ran the page slice alone, reusing the
     * previous total: every mark behind them was count-neutral. */
    countsReused: number;
    /** Refreshes answered by re-reading the marked rows and splicing them
     * into the rows held, instead of re-running the whole statement. */
    keyed: number;
    /** Replication stream losses. */
    outages: number;
    /** Stream setups that failed for a reason retrying cannot fix — no
     * publication, `wal_level` below `logical`, a role without REPLICATION
     * (B153). */
    setupFailures: number;
    /** `error` events a live query emitted with no listener (B153). The
     * first per live query is printed; all are counted. */
    unheardErrors: number;
    /** now − commit time of the last consumed transaction; `null` before
     * the first. It holds its value between transactions, so it cannot tell
     * a stalled stream from an idle one (that is `quietMs`), and it compares
     * the host clock with the server's, so clock skew reads as lag. */
    lagMs: number | null;
    /** Milliseconds since the stream (in relay mode, the relay connection)
     * last delivered anything, keepalives and heartbeats included; `null`
     * before one is established (B306). An idle stream's keepalives keep
     * it low; a stalled stream's grows. */
    quietMs: number | null;
    /** Relay-mode counters (specs/relay.md "The client in relay mode");
     * `null` when the client streams from its own slot. */
    relay: {
      /** Relay connections re-established after the first. */
      reconnects: number;
      /** Reconnects the relay resumed from its replay buffer. */
      resumed: number;
      /** `reset` frames: the relay lost history; everything was marked. */
      resets: number;
      /** The relay URL currently connected; `null` while disconnected.
       * With a list of URLs it says which relay is leading
       * (specs/relay-ha.md). */
      url: string | null;
      /** Connects that landed on a different URL than the one before —
       * failovers, as this client saw them. */
      failovers: number;
      /** `stalled` frames: the relay's own replication stream went down,
       * so live results lag and the read cache stops admitting until it is
       * back. */
      stalls: number;
      /** Transaction frames received. */
      framesIn: number;
      /** The stream position the client would resume from. */
      positionLsn: string | null;
      /** Mark frames received — the relay matched them for this client
       * (specs/relay-matching.md); zero throughout in `tx` mode. */
      marksIn: number;
      /** Stale marks those frames carried. */
      marked: number;
      /** Registrations the relay currently holds for this client. */
      registrations: number;
      /** Exposure marks applied (specs/relay-membership.md): a change the
       * relay's copy of one of this client's membership key sets rejected,
       * counted because that key set was in flight at the time. Zero unless
       * the relay holds membership keys. */
      exposed: number;
      /** Membership swaps sent as a delta of the keys that moved rather
       * than the whole set, and the bytes that saved against the frame it
       * replaced (specs/relay-membership.md "The delta"). */
      deltas: number;
      deltaBytes: number;
      /** Deltas the relay could not apply, each answered with the whole
       * registration. A number that climbs means the two sides disagree
       * about what is held — sound, since a resend is the fallback, but
       * worth a look. */
      resends: number;
    } | null;
  };
  /** Read-replica routing; `null` when no replicas are configured
   * (specs/read-replicas.md). */
  replicas: ReplicaMetrics | null;
};
