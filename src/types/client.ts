// The typed client surface: per-model methods and the top-level Client.
import type { Sql } from 'postgres';
import type {
  CustomKey,
  CustomSqlKey,
  CustomSqlTag,
  CustomTag,
  DeletedAtKey,
  MaterializedTag,
  PKeyPart,
  ScalarKey,
  ScalarPart,
  StripModelTags,
  Unwrap,
  UnwrapModel,
  ViewTag,
} from './core.ts';
import type {
  AggregateQuery,
  CountQuery,
  CreateManyQuery,
  CreateQuery,
  CursorFindManyQuery,
  DeleteManyQuery,
  DeleteQuery,
  FindManyQuery,
  FindOneQuery,
  GroupByQuery,
  OffsetFindManyQuery,
  RestoreManyQuery,
  RestoreQuery,
  Strict,
  SubscribeKnob,
  UpdateManyQuery,
  UpdateQuery,
  UpsertQuery,
} from './query.ts';
import type {
  Having,
  Include,
  Select,
  SelectScalarFields,
  UniqueWhere,
} from './inputs.ts';
import type {
  AggregateResult,
  CursorPaginatedResult,
  GroupByResult,
  MutationStream,
  PaginatedResult,
  QueryPromise,
  Result,
  Subscription,
} from './results.ts';

// ---------------------- Client ----------------------

export interface ModelsCombined {
  [Key: string]: {
    base: object;
    unwrapped: object;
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

// Client-level i18n configuration (specs/i18n.md): `langs` is the union of
// ISO codes every `lang` knob accepts; `defaultLang` is what an omitted lang
// resolves to (reads fall back requested → default → oldest translation).
export type LangConfig = { langs: string; defaultLang: string };

type DefaultLangConfig = { langs: string; defaultLang: string };

export type ModelClient<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> =
  & {
    // The optional-query reads are no-arg + required-arg overload pairs, not
    // a single `query?:` signature: an optional parameter's `| undefined`
    // makes inference decompose a union-typed argument and Q collapses to
    // its first constituent — and the SelectOmitInclude/DeletedFilter unions
    // make every wide, re-passed query object union-typed. A required
    // parameter keeps inference whole (and keeps rejections pinned to the
    // offending property); the no-arg overload restores the bare call.
    findOne: {
      (): QueryPromise<Result<Model> | null>;
      <
        Q extends FindOneQuery<Model, Lang, HasI18n>,
        R =
          | Result<
            Model,
            Q['select'] extends Select<Model> ? Q['select'] : undefined,
            Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
            Q['include'] extends Include<Model> ? Q['include'] : undefined
          >
          | null,
      >(
        query: Q & Strict<Q, FindOneQuery<Model, Lang, HasI18n>>,
      ): Q['subscribe'] extends SubscribeKnob
        ? Subscription<FindOneQuery<Model, Lang, HasI18n>, R>
        : QueryPromise<R>;
    };

    // `subscribe` discriminates the return type (audit 2026-07 §4 point 2):
    // `true` yields the reactive Paginated/CursorPaginated surface
    // (jump/next/prev); omitted yields a plain awaitable row array.
    findMany: {
      (): QueryPromise<Result<Model>[]>;
      <
        Q extends FindManyQuery<Model, Lang, HasI18n>,
        R = Result<
          Model,
          Q['select'] extends Select<Model> ? Q['select'] : undefined,
          Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
          Q['include'] extends Include<Model> ? Q['include'] : undefined
        >,
      >(
        query: Q & Strict<Q, FindManyQuery<Model, Lang, HasI18n>>,
      ): Q['subscribe'] extends SubscribeKnob ? (
          Q extends { cursor: UniqueWhere<Model> } ? CursorPaginatedResult<
              Model,
              CursorFindManyQuery<Model, Lang, HasI18n>,
              R
            >
            : PaginatedResult<OffsetFindManyQuery<Model, Lang, HasI18n>, R>
        )
        : QueryPromise<R[]>;
    };

    count: {
      (): QueryPromise<number>;
      <Q extends CountQuery<Model, Lang, HasI18n>>(
        query: Q & Strict<Q, CountQuery<Model, Lang, HasI18n>>,
      ): Q['subscribe'] extends SubscribeKnob
        ? Subscription<CountQuery<Model, Lang, HasI18n>, number>
        : QueryPromise<number>;
    };

    aggregate: {
      (): QueryPromise<
        AggregateResult<Model, AggregateQuery<Model, Lang, HasI18n>>
      >;
      <
        Q extends AggregateQuery<Model, Lang, HasI18n>,
        R = AggregateResult<Model, Q>,
      >(
        query: Q & Strict<Q, AggregateQuery<Model, Lang, HasI18n>>,
      ): Q['subscribe'] extends SubscribeKnob
        ? Subscription<AggregateQuery<Model, Lang, HasI18n>, R>
        : QueryPromise<R>;
    };

    // `having` is re-checked against the query's actual `by` columns via the
    // parameter intersection — plain HAVING conditions on ungrouped columns
    // fail here even though GroupByQuery's own `having` is by-wide
    // (specs/aggregates.md). `subscribe` discriminates the return type
    // (audit 2026-07 §4 point 2), same as findMany.
    groupBy: <
      Q extends GroupByQuery<Model, ScalarKey<Model>, Lang, HasI18n> =
        GroupByQuery<Model, ScalarKey<Model>, Lang, HasI18n>,
    >(
      query:
        & Q
        & { having?: Having<Model, Q['by'][number]> }
        & Strict<Q, GroupByQuery<Model, ScalarKey<Model>, Lang, HasI18n>>,
    ) => Q['subscribe'] extends SubscribeKnob ? PaginatedResult<
        GroupByQuery<Model, ScalarKey<Model>, Lang, HasI18n>,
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
      query: Q & Strict<Q, CreateQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      Result<
        Model,
        Q['select'] extends Select<Model> ? Q['select'] : undefined,
        Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
        Q['include'] extends Include<Model> ? Q['include'] : undefined
      >
    >;

    createMany: <
      Q extends CreateManyQuery<Model, Lang, HasI18n> = CreateManyQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query: Q & Strict<Q, CreateManyQuery<Model, Lang, HasI18n>>,
    ) => Q extends { stream: true } ? MutationStream<
        Result<
          Model,
          Q['select'] extends Select<Model> ? Q['select'] : undefined,
          Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
          Q['include'] extends Include<Model> ? Q['include'] : undefined
        >
      >
      : QueryPromise<number>;

    update: <
      Q extends UpdateQuery<Model, Lang, HasI18n> = UpdateQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query: Q & Strict<Q, UpdateQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      Result<
        Model,
        Q['select'] extends Select<Model> ? Q['select'] : undefined,
        Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
        Q['include'] extends Include<Model> ? Q['include'] : undefined
      >
    >;

    updateMany: <
      Q extends UpdateManyQuery<Model, Lang, HasI18n> = UpdateManyQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query: Q & Strict<Q, UpdateManyQuery<Model, Lang, HasI18n>>,
    ) => Q extends { stream: true } ? MutationStream<
        Result<
          Model,
          Q['select'] extends Select<Model> ? Q['select'] : undefined,
          Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
          Q['include'] extends Include<Model> ? Q['include'] : undefined
        >
      >
      : QueryPromise<number>;

    upsert: <
      Q extends UpsertQuery<Model, Lang, HasI18n> = UpsertQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query: Q & Strict<Q, UpsertQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      Result<
        Model,
        Q['select'] extends Select<Model> ? Q['select'] : undefined,
        Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
        Q['include'] extends Include<Model> ? Q['include'] : undefined
      >
    >;

    delete: <
      Q extends DeleteQuery<Model, Lang, HasI18n> = DeleteQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query: Q & Strict<Q, DeleteQuery<Model, Lang, HasI18n>>,
    ) => QueryPromise<
      Result<
        Model,
        Q['select'] extends Select<Model> ? Q['select'] : undefined,
        Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
        Q['include'] extends Include<Model> ? Q['include'] : undefined
      >
    >;

    deleteMany: <
      Q extends DeleteManyQuery<Model, Lang, HasI18n> = DeleteManyQuery<
        Model,
        Lang,
        HasI18n
      >,
    >(
      query: Q & Strict<Q, DeleteManyQuery<Model, Lang, HasI18n>>,
    ) => Q extends { stream: true } ? MutationStream<
        Result<
          Model,
          Q['select'] extends Select<Model> ? Q['select'] : undefined,
          Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
          Q['include'] extends Include<Model> ? Q['include'] : undefined
        >
      >
      : QueryPromise<number>;
  }
  & SoftDeleteClient<Model, Lang, HasI18n>
  & I18nClient<Model, Lang, HasI18n>;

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
        query: Q & Strict<Q, RestoreQuery<Model, Lang, HasI18n>>,
      ) => QueryPromise<
        Result<
          Model,
          Q['select'] extends Select<Model> ? Q['select'] : undefined,
          Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
          Q['include'] extends Include<Model> ? Q['include'] : undefined
        >
      >;

      restoreMany: <
        Q extends RestoreManyQuery<Model, Lang, HasI18n> = RestoreManyQuery<
          Model,
          Lang,
          HasI18n
        >,
      >(
        query: Q & Strict<Q, RestoreManyQuery<Model, Lang, HasI18n>>,
      ) => Q extends { stream: true } ? MutationStream<
          Result<
            Model,
            Q['select'] extends Select<Model> ? Q['select'] : undefined,
            Q['omit'] extends SelectScalarFields<Model> ? Q['omit'] : undefined,
            Q['include'] extends Include<Model> ? Q['include'] : undefined
          >
        >
        : QueryPromise<number>;
    };

// Translation management (specs/i18n.md), present only on translated models.
// The shadow table itself is never a client model: $translations lists a
// row's available langs; $deleteTranslation removes one (deleting the last
// remaining translation row is a runtime error — hard-delete the parent
// instead) and resolves the remaining langs.
type I18nClient<Model, Lang extends string, HasI18n extends boolean> =
  HasI18n extends true ? {
      $translations: (query: { where: UniqueWhere<Model> }) => Promise<Lang[]>;

      $deleteTranslation: (
        query: { where: UniqueWhere<Model>; lang: Lang },
      ) => Promise<Lang[]>;
    }
    : unknown;

// Views keep the full read surface — subscriptions and both pagination modes
// included — and simply have no mutation members (specs/views.md).
export type ReadonlyModelClient<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = Pick<
  ModelClient<Model, Lang, HasI18n>,
  'findOne' | 'findMany' | 'count' | 'aggregate' | 'groupBy'
>;

export type MaterializedViewClient<
  Model,
  Lang extends string = string,
  HasI18n extends boolean = false,
> = ReadonlyModelClient<Model, Lang, HasI18n> & {
  $refresh(options?: { concurrently?: boolean }): Promise<void>;
};

type HasI18nEntry<Entry> = Entry extends { i18n: object } ? true : false;

// StripModelTags removes the view brand keys before the model reaches the
// query machinery, so `__view` never surfaces in Select/Where/Result.
export type BaseClient<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
> =
  & {
    [Key in keyof M]: M[Key]['withRelations'] extends MaterializedTag
      ? MaterializedViewClient<
        StripModelTags<M[Key]['withRelations']>,
        L['langs'],
        HasI18nEntry<M[Key]>
      >
      : M[Key]['withRelations'] extends ViewTag ? ReadonlyModelClient<
          StripModelTags<M[Key]['withRelations']>,
          L['langs'],
          HasI18nEntry<M[Key]>
        >
      : ModelClient<M[Key]['withRelations'], L['langs'], HasI18nEntry<M[Key]>>;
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
  resolve(
    rows: (
      & UnwrapModel<PKeyPart<Model>>
      & Result<Model, Deps extends Select<Model> ? Deps : undefined>
    )[],
    args: Args,
  ): Promise<Value[]> | Value[];
};

// The SQL-expression flavor: the runtime interpolates the returned fragment
// into the SELECT/WHERE/ORDER BY position; `sql` is the client's postgres.js
// tag. The fragment must evaluate to the column's declared value type — a
// runtime contract, not provable in types.
export type CustomSqlResolver<Args = never> = {
  sql(sql: Sql, args: Args): unknown;
};

type CustomArgsOf<Column> = NonNullable<Column> extends CustomTag<infer A> ? A
  : never;
type CustomSqlArgsOf<Column> = NonNullable<Column> extends CustomSqlTag<infer A>
  ? A
  : never;

// Per-model registry: every declared custom column must be configured — a
// Custom column without a resolver is a runtime error waiting for its first
// select. The registry cannot quantify over each entry's deps (that
// inference belongs to a runtime createClient), so its rows are the one
// guaranteed shape — the PK row; method syntax keeps the check bivariant, so
// a deps-precise CustomResolver (whose rows extend the PK row) assigns.
// Value and Args stay exact either way.
type ModelCustomConfig<Model> =
  & ([CustomKey<Model>] extends [never] ? { resolvers?: never }
    : {
      resolvers: {
        [Col in CustomKey<Model>]: {
          deps?: DepsSelect<Model>;
          resolve(
            rows: UnwrapModel<PKeyPart<Model>>[],
            args: CustomArgsOf<Model[Col]>,
          ): Promise<Unwrap<Model[Col]>[]> | Unwrap<Model[Col]>[];
        };
      };
    })
  & ([CustomSqlKey<Model>] extends [never] ? { expressions?: never }
    : {
      expressions: {
        [Col in CustomSqlKey<Model>]: CustomSqlResolver<
          CustomSqlArgsOf<Model[Col]>
        >;
      };
    });

export type CustomConfig<M extends ModelsCombined> = {
  [
    Key in keyof M as [
      CustomKey<StripModelTags<M[Key]['withRelations']>>,
      CustomSqlKey<StripModelTags<M[Key]['withRelations']>>,
    ] extends [never, never] ? never : Key
  ]: ModelCustomConfig<
    StripModelTags<M[Key]['withRelations']>
  >;
};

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
export type TransactionOptions =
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
> = BaseClient<M, L> & {
  $commit: () => Promise<void>;
  $rollback: () => Promise<void>;
  $savepoint: (name?: string) => Promise<Savepoint>;
};

// Overload order is load-bearing: function, then array, then the bare-options
// manual form as the catch-all. A plain Promise in the ops array does not
// fall through to the options overload — the weak-type rule refuses an array
// against the all-optional options object (probed; specs/transactions.md).
export type Client<
  M extends ModelsCombined,
  L extends LangConfig = DefaultLangConfig,
> = BaseClient<M, L> & {
  $transaction<R>(
    fn: (client: BaseClient<M, L>) => Promise<R>,
    options?: TransactionOptions,
  ): Promise<R>;
  // The variadic [...P] keeps per-element inference: [qNumber, qString]
  // resolves Promise<[number, string]>, not Promise<(number | string)[]>.
  // Executed sequentially in one transaction, all-or-nothing.
  $transaction<P extends readonly QueryPromise<unknown>[]>(
    ops: [...P],
    options?: TransactionOptions,
  ): Promise<{ -readonly [K in keyof P]: Awaited<P[K]> }>;
  $transaction(options?: TransactionOptions): Promise<TransactionClient<M, L>>;
};
