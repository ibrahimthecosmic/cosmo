// Type-level regression tests for the ORM type layer.
//
// This file is never executed — it exists to be type-checked:
//
//   deno check playground/type-tests.ts   (or: deno task check)
//
// Each assertion either constructs a type that must be accepted, or pins a
// rejection with `@ts-expect-error` — an unused directive fails the check, so
// a green run proves both directions. The H1–H4 / "cleanup pass" section names
// are historical labels from the original type-system audit; each section's
// comment states what it pins.
//
// Two harness caveats learned empirically:
// - Unknown keys through the generic client methods are policed by
//   `Strict<Q, Shape>` on the parameter (audit B-9): excess-property
//   freshness through generic inference was erratic and never covered
//   non-literal arguments, so exactness is enforced structurally. Key-level
//   rejections report on the offending property; whole-object mode-mixing
//   rejections (select ⟂ include, cursor ⟂ page, pruned without its keys)
//   report at the argument. The `never`-tombstones on the query shapes stay
//   load-bearing: they keep `keyof` symmetric across union branches, which
//   Strict's key check relies on.
// - `@ts-expect-error` must sit directly above the line the error is reported
//   on (usually the offending property), so rejections are written property-
//   per-line to stay stable under `deno fmt`.

import type { Fragment } from 'postgres';
import type { Models } from './models.ts';
import type {
  BrandedSameTableModels,
  BrandedTieModels,
  Left,
  LinkFixed,
  LinksBase,
  PostsBase,
  ProfilesBase,
  Right,
  SplitModels,
  StiModels,
  StiPost,
  StiPostsBase,
  TieFixedModels,
  TieModels,
} from './models.split.ts';
import {
  createValidators,
  customFrom,
  defineCustom,
  defineSeed,
} from '../src/mod.ts';
import type { SeedModule } from '../src/mod.ts';
import type {
  AggregateQuery,
  AggregateResult,
  ArmValues,
  Auto,
  AutoKey,
  AutoTag,
  BelongsTo,
  BoundArgs,
  Bytes,
  BytesHandle,
  Client,
  ClientModel,
  CosmoMetadata,
  CreatePayload,
  Custom,
  CustomConfig,
  CustomFrom,
  CustomResolver,
  CustomSql,
  CustomSqlResolver,
  CustomStatics,
  DbNow,
  Decimal,
  DeletedAt,
  Delta,
  DeltaEvents,
  Enum,
  Exact,
  FindManyQuery,
  FindManyRow,
  FindOneQuery,
  FindOneRow,
  FKey,
  FKeyKey,
  GeneratedKey,
  Geography,
  Geometry,
  GeoShape,
  GroupByKey,
  GroupByQuery,
  HasMany,
  HasOneThrough,
  Hidden,
  HiddenKey,
  I18nTable,
  Include,
  Int4Range,
  Int8Range,
  Interval,
  Json,
  JsonOperators,
  JsonPure,
  JsonShape,
  LazyBytes,
  LazyBytesKey,
  ModelCustomConfig,
  ModelEntry,
  Nullable,
  NullableKey,
  Numeric,
  OffsetFindManyQuery,
  Opaque,
  OrderBy,
  OrderByScalar,
  PartitionKey,
  PartitionKeyKey,
  PKey,
  PKeyKey,
  PrimaryKeyWhere,
  QueryPromise,
  RangeValue,
  RefClass,
  RefPath,
  RelationKey,
  RestoreManyQuery,
  RestoreQuery,
  Result,
  RowStream,
  ScalarKey,
  ScalarList,
  ScalarPart,
  ScalarsConfig,
  Select,
  SingleUniqueKey,
  StandardSchemaV1,
  StripModelTags,
  Subscription,
  SubscriptionData,
  SubscriptionQuery,
  TransactionClient,
  TranslatableKey,
  TstzRange,
  TsVector,
  Unique,
  UniqueGroup,
  UniqueGroupKeys,
  UniqueKey,
  UniqueWhere,
  Unwrap,
  UnwrapModel,
  UpdatedAtKey,
  UpdatePayload,
  UUID,
  ValidationCode,
  ValidationIssue,
  Validators,
  Vector,
  VersionKey,
  Where,
  WhereCondition,
} from '../src/types/mod.ts';

type Eq<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false;
type Expect<T extends true> = T;
type Has<K extends PropertyKey, T> = K extends keyof T ? true : false;
// A payload names the columns it refuses, with why (B174): present, but only
// as the refusal.
type Writable<K extends PropertyKey, T> = K extends keyof T
  ? NonNullable<T[K]> extends `not writable: ${string}` ? false : true
  : false;
type WritableKeys<T> = {
  [K in keyof T]-?: Writable<K, T> extends true ? K : never;
}[keyof T];

type User = Models['user']['withRelations'];
type Article = Models['article']['withRelations'];

declare const client: Client<Models>;

// ---------------- H1 — Unwrap keeps ScalarList element precision ----------

void client.user.findMany({ where: { tags: { eq: ['a'] } } });
void client.user.findMany({
  where: {
    // @ts-expect-error H1: ScalarList<string> rejects number elements
    tags: { eq: [1, 2, 3] },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error H1: ScalarList<string> rejects boolean elements
    tags: { eq: [true] },
  },
});

// ---------------- H2 — Custom<T> is read-only --------------------------

type _h2a = Expect<Eq<Writable<'totalFBFriends', CreatePayload<User>>, false>>;
type _h2b = Expect<Eq<Writable<'totalFBFriends', UpdatePayload<User>>, false>>;

const _h2c: CreatePayload<User> = {
  name: 'a',
  email: 'a@b.c',
  tags: [],
  settings: { theme: 'dark', notifications: true },
  // @ts-expect-error H2: Custom columns are rejected on create
  totalFBFriends: 5,
};

// ---------------- H3 — $execute is a postgres.js tagged template --------

void client.$execute`SELECT * FROM users WHERE id = ${1}`;

// Housekeeping (2026-07-18): $execute lives on BaseClient, so both
// transaction clients carry it too — raw SQL can ride a typed transaction.
declare const tx: TransactionClient<Models>;
void tx.$execute`SELECT * FROM users WHERE id = ${1}`;

// ---------------- H4 — select ⟂ include / omit --------------------------

void client.user.findOne({ select: { email: true } });
void client.user.findOne({
  include: { Profile: true },
  omit: { email: true },
});
// Mode-mixing rejections report at the argument since the Strict overload
// rework (audit B-9): the object matches no SelectOmitInclude constituent, so
// the whole call fails rather than one property.
// @ts-expect-error H4: select is exclusive with include
void client.user.findOne({
  select: { email: true },
  include: { Profile: true },
});
// @ts-expect-error H4: select is exclusive with omit
void client.user.findOne({
  select: { email: true },
  omit: { email: true },
});

// ---------------- JSON operators — shape-driven ------------------------

type Settings = { theme: string; notifications: boolean };

void client.user.findMany({
  where: {
    settings: {
      as: 'object',
      where: { filter: { key: 'theme', condition: { eq: 'dark' } } },
    },
  },
});
void client.user.findMany({
  where: {
    settings: {
      // @ts-expect-error JSON: `as` must match the column shape
      as: 'string',
    },
  },
});
void client.user.findMany({
  where: {
    settings: {
      as: 'object',
      // @ts-expect-error JSON: eq must match the column shape
      where: { eq: { theme: 123, notifications: true } },
    },
  },
});

// ---------------- JSON operators — key/condition correlated -------------

const _j1: JsonOperators<Settings> = {
  as: 'object',
  where: { filter: { key: 'theme', condition: { contains: 'dark' } } },
};
const _j2: JsonOperators<Settings> = {
  as: 'object',
  where: { filter: { key: 'notifications', condition: true } },
};
const _j3: JsonOperators<Settings> = {
  as: 'object',
  // @ts-expect-error JSON: string key cannot take a boolean condition
  where: { filter: { key: 'theme', condition: true } },
};
const _j4: JsonOperators<Settings> = {
  as: 'object',
  // @ts-expect-error JSON: boolean key cannot take string operators
  where: { filter: { key: 'notifications', condition: { contains: 'x' } } },
};

// End-to-end through Where<Model>.
const _j5: Where<User> = {
  settings: {
    as: 'object',
    where: { filter: { key: 'theme', condition: { eq: 'dark' } } },
  },
};
const _j6: Where<User> = {
  settings: {
    as: 'object',
    // @ts-expect-error JSON: key/condition mismatch through Where<Model>
    where: { filter: { key: 'notifications', condition: { eq: 'dark' } } },
  },
};

// The null tests need no `as` (B222): SQL NULL, and the JSON value null.
const _jn1: Where<User> = { settings: { isNull: true } };
const _jn2: Where<User> = { settings: { isJsonNull: true } };
const _jn3: Where<User> = { settings: { isNull: false, isJsonNull: false } };
const _jn4: Where<User> = {
  settings: { as: 'object', isJsonNull: false, NOT: { isNull: true } },
};
const _jn5: Where<User> = {
  // @ts-expect-error a value test still needs `as`
  settings: { where: { filter: { key: 'theme', condition: { eq: 'x' } } } },
};
const _jn6: Where<User> = {
  // @ts-expect-error isJsonNull is a boolean
  settings: { isJsonNull: 'yes' },
};

// ---------------- Cleanup pass — Custom<T> opt-in on reads --------------

type DefaultUser = Result<User>;
type _r1 = Expect<Eq<Has<'totalFBFriends', DefaultUser>, false>>;
type _r2 = Expect<Eq<DefaultUser['email'], string>>;

// Opt-in via explicit select.
type SelectedUser = Result<User, { totalFBFriends: true; email: true }>;
type _r3 = Expect<Eq<SelectedUser['totalFBFriends'], number>>;

// A relation pulled in with `include: { User: true }` gets the default
// (Custom-free) shape too.
type ArticleWithUser = Result<Article, undefined, undefined, { User: true }>;
type _r4 = Expect<Eq<Has<'totalFBFriends', ArticleWithUser['User']>, false>>;
type _r5 = Expect<Eq<ArticleWithUser['User']['email'], string>>;

// Nested select on an array relation resolves precisely.
type UserWithTitles = Result<User, { Articles: { select: { title: true } } }>;
type _r6 = Expect<Eq<UserWithTitles['Articles'], { title: string }[]>>;

// ---------------- Cleanup pass — pagination lives on findMany -----------

void client.user.findMany({ page: 1, pageSize: 10 });
void client.user.findOne({
  // @ts-expect-error page belongs to findMany only
  page: 1,
});
void client.user.findOne({
  // @ts-expect-error pageSize belongs to findMany only
  pageSize: 10,
});

// ---------------- Cleanup pass — create / createMany split --------------

const userPayload = {
  name: 'a',
  email: 'a@b.c',
  tags: ['x'],
  settings: { theme: 'dark', notifications: true },
};

void client.user.create({ data: userPayload });
void client.user.createMany({ data: [userPayload], skipDuplicates: true });

void client.user.create({
  // @ts-expect-error create no longer accepts an array
  data: [userPayload],
});
void client.user.create({
  data: userPayload,
  // @ts-expect-error skipDuplicates lives on createMany
  skipDuplicates: true,
});
// @ts-expect-error createMany requires an array
void client.user.createMany({ data: userPayload });

// ---------------- Cleanup pass — orderBy JSON path needs a leading dot --

void client.article.findMany({
  orderBy: { meta: { path: '.description', dir: 'asc' } },
});
void client.article.findMany({
  // @ts-expect-error path must start with '.'
  orderBy: { meta: { path: 'description', dir: 'asc' } },
});

// ---------------- Relation payload branches (tag-based matching) --------

// BelongsTo: create/connect and update branches.
void client.article.create({
  data: {
    userId: 1,
    title: 't',
    slug: 's',
    content: 'c',
    tags: [],
    meta: { description: 'd', keywords: [] },
    User: { connect: { where: { email: 'a@b.c' } } },
  },
});
void client.article.update({
  where: { id: 1 },
  data: { User: { name: 'renamed' } },
});
void client.article.create({
  data: {
    userId: 1,
    title: 't',
    slug: 's',
    content: 'c',
    tags: [],
    meta: { description: 'd', keywords: [] },
    // @ts-expect-error unknown column in connect.where
    User: { connect: { where: { bogus: 1 } } },
  },
});

// HasManyThrough: create branch (User.Friends through FriendShip).
void client.user.create({
  data: {
    ...userPayload,
    Friends: { create: { data: [{ relation: userPayload }] } },
  },
});

// HasMany: nested create off a HasMany relation.
void client.user.create({
  data: {
    ...userPayload,
    Articles: {
      create: {
        data: [{
          title: 't',
          slug: 's',
          content: 'c',
          tags: [],
          meta: { description: 'd', keywords: [] },
        }],
      },
    },
  },
});

// ---------------- Where / update still functional ----------------------

void client.user.update({
  where: { id: 1 },
  data: { name: 'x', Articles: { set: [{ id: 1 }] } },
});
void client.user.findMany({
  where: { Articles: { some: { title: { contains: 'a' } } } },
});
void client.user.findMany({
  where: { OR: [{ name: 'a' }, { name: { startsWith: 'b' } }] },
});
// Prisma's `take` without a `cursor` (B223): the error is on `take`, and
// the message says what to write — not on the query's first key.
void client.user.findMany({
  where: { name: 'x' },
  // @ts-expect-error take needs a cursor; offset pages are page / pageSize
  take: 10,
});
void client.user.findMany({
  select: { id: true },
  // @ts-expect-error skip needs a cursor; offset pages are page / pageSize
  skip: 5,
});
void client.user.findMany({
  // @ts-expect-error inside an include, the same
  include: { Articles: { take: 3 } },
});
void client.user.findMany({
  cursor: { id: 1 },
  orderBy: { id: 'asc' },
  take: 10,
  skip: 1,
});
// B386: a cursor that may be undefined (the first page has none) is refused
// on `take`, not on the query's first key; the two-call spelling passes. The
// arm that takes it keeps the cursor mode's rules.
declare const after: number | undefined;
void client.user.findMany({
  where: { name: 'x' },
  orderBy: { id: 'asc' },
  // @ts-expect-error take needs a cursor; offset pages are page / pageSize
  take: 10,
  cursor: after === undefined ? undefined : { id: after },
});
void client.user.findMany({
  where: { name: 'x' },
  orderBy: { id: 'asc' },
  // @ts-expect-error take needs a cursor, spread in or not
  take: 10,
  ...(after === undefined ? {} : { cursor: { id: after }, skip: 1 }),
});
void (after === undefined
  ? client.user.findMany({ orderBy: { id: 'asc' }, pageSize: 10 })
  : client.user.findMany({
    orderBy: { id: 'asc' },
    cursor: { id: after },
    skip: 1,
    take: 10,
  }));
// @ts-expect-error a cursor query still needs its orderBy
void client.user.findMany({ cursor: { id: 1 }, take: 10 });
// @ts-expect-error and no page beside it
void client.user.findMany({
  cursor: { id: 1 },
  page: 2,
  orderBy: { id: 'asc' },
  take: 10,
});
// An arbitrary offset (B254): `offset` beside `pageSize`, alone, in an
// include and live; refused beside `page`, a cursor or a stream.
void client.article.findMany({ offset: 37, pageSize: 5 });
void client.article.findMany({ offset: 37 });
void client.user.findMany({
  include: { Articles: { offset: 2, pageSize: 3 } },
});
client.article.findMany({ offset: 10, pageSize: 5, subscribe: true }).next();
void client.article.findMany({
  // @ts-expect-error offset and page are alternatives
  offset: 37,
  page: 2,
  pageSize: 5,
});
// @ts-expect-error offset beside a cursor (reported at the argument)
void client.article.findMany({
  cursor: { id: 1 },
  take: 5,
  offset: 3,
  orderBy: { id: 'asc' },
});
// @ts-expect-error offset beside a stream (reported at the argument)
void client.article.findMany({ stream: true, offset: 3 });

// Case-insensitive equality (B217): text, or a column reference.
void client.user.findMany({ where: { name: { iEq: 'ALICE' } } });
void client.user.findMany({
  // @ts-expect-error iEq takes text
  where: { name: { iEq: 5 } },
});

// ---------------- §4 — count takes no pagination -----------------------

void client.user.count({ where: { name: 'a' } });
void client.user.count({
  // @ts-expect-error count has no page (pagination is meaningless for a count)
  page: 1,
});
void client.user.count({
  // @ts-expect-error count has no pageSize
  pageSize: 10,
});

// ---------------- Scalar keeps `null` — nullable scalar selection ------

// Regression guard for the `null`-in-`Scalar` invariant (analysis §4): a
// nullable scalar column must select as `T | null`, NOT recurse as a model.
// Dropping `null` from `Scalar` regressed exactly this.
type ProfileM = Models['profile']['withRelations'];
type SelectedProfile = Result<ProfileM, { age: true }>;
type _s1 = Expect<Eq<SelectedProfile['age'], number | null>>;

// Housekeeping (2026-07-18): UpdatePayload accepts `null` on a plain nullable
// scalar — the ScalarList/Json branches already re-added it via Extract, the
// plain branch dropped it during the `infer X | undefined | null` match.
void client.profile.update({ where: { id: 1 }, data: { bio: null } });
void client.profile.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error id is not nullable, and not a scalar list/json either
    id: null,
  },
});

// ---------------- §4 — FKeys optional on create ------------------------

// FK omitted, relation wired through `connect`.
void client.article.create({
  data: {
    title: 't',
    slug: 's',
    content: 'c',
    tags: [],
    meta: { description: 'd', keywords: [] },
    User: { connect: { where: { email: 'a@b.c' } } },
  },
});
// FK supplied directly is still accepted (see the BelongsTo section above).
// Non-FK required scalars stay required.
void client.article.create({
  // @ts-expect-error title is a required non-FK scalar
  data: {
    userId: 1,
    slug: 's',
    content: 'c',
    tags: [],
    meta: { description: 'd', keywords: [] },
  },
});
// FK type is still enforced when supplied.
void client.article.create({
  data: {
    // @ts-expect-error userId must be numeric
    userId: 'x',
    title: 't',
    slug: 's',
    content: 'c',
    tags: [],
    meta: { description: 'd', keywords: [] },
  },
});

// ---------------- Cursor pagination (specs/pagination.md) ----------------

type FriendShip = Models['friendShip']['withRelations'];

// UniqueWhere's PK branch is the plain, fully-required PK (composite PKs
// need every column); other keys are never-blocked so extras fail even
// through the generic-inference freshness gap. (Since specs/unique.md it is
// a union of selector branches — Extract pins the PK branch.)
type _cp1 = Expect<
  Eq<Extract<UniqueWhere<User>, { id: number }>['id'], number>
>;
type _cp2 = Expect<
  Eq<
    Pick<UniqueWhere<FriendShip>, 'userId' | 'friendId'>,
    { userId: number; friendId: number }
  >
>;

// Cursor mode: accepted shape, and the result is the cursor surface (no
// offset members), carrying the select through to the rows.
const cursorPage = client.user.findMany({
  cursor: { id: 42 },
  take: 20,
  skip: 1,
  orderBy: { id: 'asc' },
  where: { name: { contains: 'a' } },
  subscribe: true,
});
type _cp3 = Expect<Has<'endCursor', typeof cursorPage>>;
type _cp4 = Expect<Eq<Has<'pages', typeof cursorPage>, false>>;
type _cp5 = Expect<
  Eq<typeof cursorPage['endCursor'], UniqueWhere<User> | null>
>;

// Negative take walks backward; composite-PK cursors work.
void client.user.findMany({
  cursor: { id: 42 },
  take: -20,
  orderBy: { id: 'asc' },
});
void client.friendShip.findMany({
  cursor: { userId: 1, friendId: 2 },
  take: 10,
  orderBy: { userId: 'asc' },
});
void client.friendShip.findMany({
  // @ts-expect-error composite PK cursor must supply every PK column
  cursor: { userId: 1 },
  take: 10,
  orderBy: { userId: 'asc' },
});

// Offset mode is unchanged and keeps the offset surface.
const offsetPage = client.user.findMany({
  page: 1,
  pageSize: 10,
  subscribe: true,
});
type _cp6 = Expect<Has<'pages', typeof offsetPage>>;
type _cp7 = Expect<Eq<Has<'endCursor', typeof offsetPage>, false>>;

// `subscribe: { count: false }` (B233): the offset surface without its
// total — `count`, `pages` and `last()` typed away, `data` without `count`.
const uncountedPage = client.user.findMany({
  orderBy: { id: 'desc' },
  pageSize: 10,
  subscribe: { count: false, throttle: 50 },
});
type _uc1 = Expect<Has<'hasNext', typeof uncountedPage>>;
type _uc2 = Expect<Eq<Has<'count', typeof uncountedPage>, false>>;
type _uc3 = Expect<Eq<Has<'pages', typeof uncountedPage>, false>>;
type _uc4 = Expect<Eq<Has<'last', typeof uncountedPage>, false>>;
type _uc5 = Expect<
  Eq<
    keyof SubscriptionData<typeof uncountedPage>,
    'data'
  >
>;
type _uc6 = Expect<
  Eq<keyof SubscriptionData<typeof offsetPage>, 'data' | 'count'>
>;
// The knob alone: `{ count: false }` shares no key with the plain knob's
// weak `{ throttle? }` type, which once sent it to the awaitable branch.
const bareUncounted = client.user.findMany({
  pageSize: 10,
  subscribe: { count: false },
});
type _uc8 = Expect<Eq<Has<'pages', typeof bareUncounted>, false>>;
type _uc9 = Expect<Has<'jump', typeof bareUncounted>>;
// The counted spelling keeps the counted surface.
type _uc7 = Expect<
  Has<
    'pages',
    ReturnType<
      typeof client.user.findMany<
        { pageSize: 10; subscribe: { throttle: 50 } }
      >
    >
  >
>;
// Reported at the argument: the query matches neither mode.
// @ts-expect-error a cursor surface has no total to leave out
void client.user.findMany({
  cursor: { id: 1 },
  take: 10,
  orderBy: { id: 'asc' },
  subscribe: { count: false },
});
void client.user.findOne({
  where: { id: 1 },
  // @ts-expect-error nor does findOne
  subscribe: { count: false },
});
void client.user.findMany({
  pageSize: 10,
  // @ts-expect-error only the literal `false`: the result type follows it
  subscribe: { count: true },
});

// `label` (B239): every verb takes the call site's name for its statement.
void client.user.findMany({ label: 'users.list' });
void client.user.findOne({ where: { id: 1 }, label: 'users.byId' });
void client.user.count({ label: 'users.count' });
void client.user.aggregate({ _count: true, label: 'users.agg' });
void client.user.create({ data: { name: 'n' } as never, label: 'users.new' });
void client.user.updateMany({ where: {}, data: {}, label: 'users.touch' });
void client.user.deleteMany({ where: { id: 1 }, label: 'users.purge' });
// @ts-expect-error a label is a string
void client.user.findMany({ label: 1 });

// The two modes are mutually exclusive. Reported at the argument since the
// Strict overload rework (audit B-9): the mix matches neither pagination
// branch, so the whole call fails rather than the `page` property.
// @ts-expect-error page cannot combine with cursor
void client.user.findMany({
  cursor: { id: 1 },
  take: 10,
  orderBy: { id: 'asc' },
  page: 1,
});
// @ts-expect-error take is cursor-mode only
void client.user.findMany({ take: 10 });
// @ts-expect-error skip is cursor-mode only
void client.user.findMany({ skip: 5 });

// Cursor mode requires orderBy and take.
// @ts-expect-error orderBy is required with cursor
void client.user.findMany({ cursor: { id: 1 }, take: 10 });
// @ts-expect-error take is required with cursor
void client.user.findMany({ cursor: { id: 1 }, orderBy: { id: 'asc' } });

// The cursor is a plain, complete PK — no operators, no extra fields.
void client.user.findMany({
  // @ts-expect-error cursor must contain the PK
  cursor: {},
  take: 10,
  orderBy: { id: 'asc' },
});
void client.user.findMany({
  // @ts-expect-error cursor takes a plain value, not operators
  cursor: { id: { gt: 1 } },
  take: 10,
  orderBy: { id: 'asc' },
});
void client.user.findMany({
  // @ts-expect-error non-PK fields don't belong in cursor
  cursor: { id: 1, name: 'x' },
  take: 10,
  orderBy: { id: 'asc' },
});

// Cursor-mode subscription payload has data but no count.
const cursorSelected = client.user.findMany({
  cursor: { id: 1 },
  take: 5,
  orderBy: { id: 'asc' },
  select: { id: true },
  subscribe: true,
});
cursorSelected.on('data', (d) => {
  type _row = Expect<Eq<typeof d['data'][number], { id: number }>>;
  // @ts-expect-error no count in cursor-mode subscription payload
  d.count;
});

// Nested relation reads stay offset-only.
void client.user.findMany({
  include: { Articles: { page: 1, pageSize: 5 } },
});
void client.user.findMany({
  include: {
    Articles: {
      // @ts-expect-error cursor is top-level findMany only
      cursor: { id: 1 },
    },
  },
});

// UniqueWhere (upsert, né updateOrCreate) requires the full PK.
const createUser = {
  name: 'x',
  email: 'y',
  tags: ['t'],
  settings: { theme: 'dark', notifications: true },
};
void client.user.upsert({
  where: { id: 1 },
  update: {},
  create: createUser,
});
void client.user.upsert({
  // @ts-expect-error empty unique where no longer compiles
  where: {},
  update: {},
  create: createUser,
});

// ---------------- Views & materialized views (specs/views.md) -----------

type ArticleStatsView = Models['articleStats']['withRelations'];

// Full read surface present on a view.
void client.articleStats.findOne({ where: { commentCount: { gt: 10 } } });
void client.articleStats.findMany({ page: 1, pageSize: 10 });
void client.articleStats.count();
void client.articleStats.aggregate({ _max: { commentCount: true } });
void client.articleStats.groupBy({ by: ['title'] });

// Mutations are absent, not never-typed.
type _vw1 = Expect<Eq<Has<'create', typeof client.articleStats>, false>>;
type _vw2 = Expect<Eq<Has<'createMany', typeof client.articleStats>, false>>;
type _vw3 = Expect<Eq<Has<'update', typeof client.articleStats>, false>>;
type _vw4 = Expect<Eq<Has<'upsert', typeof client.articleStats>, false>>;
type _vw5 = Expect<Eq<Has<'delete', typeof client.articleStats>, false>>;
type _vw5a = Expect<
  Eq<Has<'updateMany', typeof client.articleStats>, false>
>;
type _vw5b = Expect<
  Eq<Has<'deleteMany', typeof client.articleStats>, false>
>;

// $refresh exists on materialized views only.
void client.trendingArticle.$refresh();
void client.trendingArticle.$refresh({ concurrently: true });
type _vw6 = Expect<Eq<Has<'$refresh', typeof client.articleStats>, false>>;
type _vw7 = Expect<Eq<Has<'create', typeof client.trendingArticle>, false>>;

// Brand keys never surface as columns. (Selection pinned via direct
// annotation — generic inference skips excess-property freshness.)
const _vwSel: Select<StripModelTags<ArticleStatsView>> = {
  articleId: true,
  // @ts-expect-error __view is a brand, not a column
  __view: true,
};
const statsPromise = client.articleStats.findOne();
type StatsRow = NonNullable<Awaited<typeof statsPromise>>;
type _vw8 = Expect<
  Eq<keyof StatsRow, 'articleId' | 'title' | 'commentCount'>
>;

// Cursor pagination works on a view with a tagged PKey…
void client.articleStats.findMany({
  cursor: { articleId: 10 },
  take: 20,
  orderBy: { articleId: 'asc' },
});
// …and a PK-less model has no unique where at all.
type _vw9 = Expect<Eq<UniqueWhere<{ name: string }>, never>>;

// ---------------- Partitions (specs/partitions.md) ----------------------

// Unannotated cross-partition scans stay legal; tables keep mutations.
void client.pageView.findMany({ where: { path: '/home' } });
void client.pageView.findMany({ pruned: false, where: { path: '/home' } });
void client.pageView.create({
  data: { occurredAt: new Date(), path: '/home', userId: null },
});

// pruned: true requires the partition key in where, on every where-bearing op.
void client.pageView.findMany({
  pruned: true,
  where: {
    occurredAt: { gte: new Date('2026-01-01'), lt: new Date('2026-02-01') },
    path: '/home',
  },
  page: 1,
  pageSize: 50,
});
void client.pageView.deleteMany({
  pruned: true,
  where: { occurredAt: { lt: new Date('2025-01-01') } },
});
void client.pageView.updateMany({
  pruned: true,
  where: { occurredAt: { gte: new Date('2026-01-01') }, path: '/x' },
  data: { path: '/y' },
});
void client.pageView.count({
  pruned: true,
  where: { occurredAt: { gte: new Date('2026-01-01') } },
});
void client.pageView.aggregate({
  pruned: true,
  where: { occurredAt: { gte: new Date('2026-01-01') } },
  _count: true,
});

// Reported at the argument since the Strict overload rework (audit B-9): the
// incomplete where matches neither PartitionPruning branch as a whole.
// @ts-expect-error partition key occurredAt missing from where
void client.pageView.findMany({
  pruned: true,
  where: { path: '/home' },
});
// @ts-expect-error pruned: true requires where
void client.pageView.findMany({ pruned: true });

// Non-partitioned models reject the flag entirely — even pruned: false.
void client.user.findMany({
  // @ts-expect-error user is not partitioned
  pruned: true,
  where: { id: 1 },
});
void client.user.findMany({
  // @ts-expect-error pruned is never-blocked on non-partitioned models
  pruned: false,
});

// PKey<PartitionKey<Date>> composition: the cursor needs the composite PK,
// and pruning composes with cursor pagination.
void client.pageView.findMany({
  cursor: { id: 1, occurredAt: new Date() },
  take: 10,
  orderBy: { occurredAt: 'asc' },
});
void client.pageView.findMany({
  // @ts-expect-error occurredAt is part of the composite PK
  cursor: { id: 1 },
  take: 10,
  orderBy: { occurredAt: 'asc' },
});
void client.pageView.findMany({
  pruned: true,
  where: { occurredAt: { gte: new Date('2026-01-01') } },
  cursor: { id: 1, occurredAt: new Date() },
  take: 10,
  orderBy: { occurredAt: 'asc' },
});

// Unwrap strips PartitionKeyTag: occurredAt reads as a plain Date.
const pageViewPromise = client.pageView.findOne();
type PageViewRow = NonNullable<Awaited<typeof pageViewPromise>>;
type _pt1 = Expect<Eq<PageViewRow['occurredAt'], Date>>;

// ---------------- Mutations — singular/bulk split (specs/mutations.md) ---

// Singular forms resolve the projected row directly.
const createdPromise = client.user.create({
  data: userPayload,
  select: { id: true, name: true },
});
type CreatedRow = Awaited<typeof createdPromise>;
type _mu1 = Expect<Eq<keyof CreatedRow, 'id' | 'name'>>;

const updatedPromise = client.user.update({ where: { id: 1 }, data: {} });
type _mu2 = Expect<Eq<Awaited<typeof updatedPromise>['email'], string>>;

const deletedPromise = client.user.delete({ where: { id: 1 } });
type _mu3 = Expect<Eq<Awaited<typeof deletedPromise>['id'], number>>;

const upsertPromise = client.user.upsert({
  where: { id: 1 },
  update: {},
  create: createUser,
});
type _mu4 = Expect<Eq<Awaited<typeof upsertPromise>['name'], string>>;

// Singular update/delete take one unique selector, plain-valued.
void client.user.update({
  // @ts-expect-error non-unique columns are never-blocked in UniqueWhere
  where: { name: 'x' },
  data: {},
});
// @ts-expect-error delete requires the full PK
void client.user.delete({ where: {} });

// Bulk forms default to the affected-row count.
const insertedPromise = client.user.createMany({ data: [userPayload] });
type _mu5 = Expect<Eq<Awaited<typeof insertedPromise>, number>>;

const touchedPromise = client.user.updateMany({
  where: { email: { endsWith: '@b.c' } },
  data: { name: 'x' },
});
type _mu6 = Expect<Eq<Awaited<typeof touchedPromise>, number>>;

const removedPromise = client.user.deleteMany({ where: {} });
type _mu7 = Expect<Eq<Awaited<typeof removedPromise>, number>>;

// `where` is required on bulk update/delete — all-rows must be explicit.
// @ts-expect-error updateMany requires where
void client.user.updateMany({ data: { name: 'x' } });
// @ts-expect-error deleteMany requires where
void client.user.deleteMany({});

// stream: true flips the return to MutationStream and unlocks projections.
const createStream = client.user.createMany({
  data: [userPayload],
  stream: true,
  skipDuplicates: true,
  select: { id: true },
});
createStream.on('data', (row, index) => {
  type _mu8 = Expect<Eq<keyof typeof row, 'id'>>;
  type _mu9 = Expect<Eq<typeof index, number>>;
});
createStream.on('finish', (count, committed) => {
  type _mu10 = Expect<Eq<typeof count, number>>;
  type _mu11 = Expect<Eq<typeof committed, boolean>>;
});
// @ts-expect-error loading was dropped from the mutation stream
createStream.on('loading', () => {});

const updateStream = client.user.updateMany({
  where: {},
  data: { name: 'x' },
  stream: true,
  continueOnError: true,
});
// B274: awaitable (the rows it applied) and async-iterable, beside the events.
type _mu12 = Expect<Eq<Has<'then', typeof updateStream>, true>>;
type _mu13 = Expect<Eq<Has<'on', typeof updateStream>, true>>;
const _muRows = await updateStream;
type _mu12b = Expect<Eq<typeof _muRows[number]['name'], string>>;
for await (const row of deleteStreamIterable()) {
  type _mu12c = Expect<Eq<typeof row.id, number>>;
}
function deleteStreamIterable() {
  return client.user.deleteMany({ where: {}, stream: true });
}

const deleteStream = client.user.deleteMany({ where: {}, stream: true });
type _mu14 = Expect<Eq<Has<'on', typeof deleteStream>, true>>;

// Projections and stream flags stay in their lane.
// @ts-expect-error projections require stream: true
void client.user.createMany({
  data: [userPayload],
  select: { id: true },
});
// @ts-expect-error continueOnError requires stream: true
void client.user.createMany({
  data: [userPayload],
  continueOnError: true,
});
void client.user.create({
  data: userPayload,
  // @ts-expect-error stream is bulk-only
  stream: true,
});

// ---------------- Unique columns (specs/unique.md) ------------------------

const articlePayload = {
  userId: 1,
  title: 't',
  slug: 's',
  content: 'c',
  tags: ['x'],
  meta: { description: 'd', keywords: ['k'] },
};

// Singular mutations accept any unique selector: a single-column unique, a
// compound group (flat, every column required), or the PK as before. The
// compound example lives on Video since Article.title became translated
// (specs/i18n.md forbids Unique on translated columns).
type Video = Models['video']['withRelations'];
const videoPayload = {
  authorId: 1,
  title: 't',
  url: 'https://v',
  meta: { description: 'd', keywords: ['k'] },
};

void client.user.update({ where: { email: 'a@b.c' }, data: { name: 'x' } });
void client.article.delete({ where: { slug: 'hello-world' } });
void client.video.upsert({
  where: { authorId: 1, title: 't' },
  update: { url: 'https://v2' },
  create: videoPayload,
});

// Cursor pagination anchors on any unique selector too.
void client.article.findMany({
  cursor: { slug: 'hello-world' },
  take: 10,
  orderBy: { slug: 'asc' },
});

// Exactly one selector — pinned via direct annotation (generic inference
// skips excess-property freshness; the never-blocks do the work).
const _uq1: UniqueWhere<Article> = { slug: 's' };
const _uq2: UniqueWhere<Video> = { authorId: 1, title: 't' };
// @ts-expect-error two selectors cannot mix
const _uq3: UniqueWhere<Article> = { id: 1, slug: 's' };
// @ts-expect-error partial compound — every group column is required
const _uq4: UniqueWhere<Video> = { authorId: 1 };
// @ts-expect-error empty object is not a unique selector
const _uq5: UniqueWhere<Article> = {};

// connect is unique-keyed everywhere; to-many connect takes one selector
// per row.
void client.article.create({
  data: {
    ...articlePayload,
    User: {
      connect: {
        // @ts-expect-error connect requires a unique selector, name is not one
        where: { name: 'x' },
      },
    },
  },
});
void client.user.update({
  where: { id: 1 },
  data: {
    Articles: {
      set: [],
      connect: { where: [{ slug: 's' }, { id: 2 }] },
    },
  },
});
// …and the compound selector works in to-many connect too (via Video).
void client.user.update({
  where: { id: 1 },
  data: {
    Videos: {
      set: [],
      connect: { where: [{ authorId: 1, title: 't' }] },
    },
  },
});

// Nullable unique columns select with the null stripped: a NULL never
// identifies one row.
interface HandleModel {
  id: PKey<Numeric<number>>;
  handle: Nullable<Unique<string>>;
}
const _uq6: UniqueWhere<HandleModel> = { handle: 'h' };
const _uq7: UniqueWhere<HandleModel> = {
  // @ts-expect-error null never identifies a row
  handle: null,
};

// A PK-less model with a unique column regains singular addressing (a model
// with neither stays never — pinned as _vw9 above).
type _uq8 = Expect<
  Eq<UniqueWhere<{ code: Unique<string>; label: string }>['code'], string>
>;

// A column can be in more than one unique constraint — a business key beside
// the replica-identity index `subscription-setup --tenant-key` creates — so
// the tag carries a union of labels and every group it names still addresses
// a row (B49). Ticket: (workspaceId, number), (workspaceId, slug), and slug
// alone; workspaceId is in two groups, slug carries '' beside one.
type Ticket = Models['ticket']['withRelations'];
type _uq11 = Expect<
  Eq<UniqueGroup<Ticket>, 'ticketWorkspaceNumber' | 'ticketWorkspaceSlug'>
>;
type _uq12 = Expect<
  Eq<
    UniqueGroupKeys<Ticket, 'ticketWorkspaceNumber'>,
    'workspaceId' | 'number'
  >
>;
type _uq13 = Expect<
  Eq<UniqueGroupKeys<Ticket, 'ticketWorkspaceSlug'>, 'workspaceId' | 'slug'>
>;
type _uq14 = Expect<Eq<SingleUniqueKey<Ticket>, 'slug'>>;
const _uq15: UniqueWhere<Ticket> = { workspaceId: 1, number: 3 };
const _uq16: UniqueWhere<Ticket> = { workspaceId: 1, slug: 's' };
const _uq17: UniqueWhere<Ticket> = { slug: 's' };
const _uq18: UniqueWhere<Ticket> = { id: 1 };
// @ts-expect-error the shared column alone is half of either group
const _uq19: UniqueWhere<Ticket> = { workspaceId: 1 };
// @ts-expect-error a group's other member alone is not a selector
const _uq20: UniqueWhere<Ticket> = { number: 3 };
// A complete group plus another complete selector is still two selectors.
// @ts-expect-error exactly one (reported at the object, like every mix)
const _uq21: UniqueWhere<Ticket> = { workspaceId: 1, number: 3, slug: 's' };
void client.ticket.update({
  where: { workspaceId: 1, number: 3 },
  data: { title: 'renamed' },
});

// Unwrap strips UniqueTag end-to-end: reads, payloads, and general where
// filters see the plain type (operators stay available on unique columns).
type _uq9 = Expect<Eq<Result<Article>['slug'], string>>;
type _uq10 = Expect<Eq<CreatePayload<Article>['slug'], string>>;
void client.user.findMany({ where: { email: { contains: '@' } } });

// ---------------- Aggregates (specs/aggregates.md) ------------------------

// Relation _count in include: plain, filtered, and alongside real relations.
const countedPromise = client.article.findOne({
  where: { id: 1 },
  include: {
    Comments: true,
    _count: {
      select: {
        Comments: { where: { parentId: { isNull: true } } },
        Revisions: true,
      },
    },
  },
});
type CountedArticle = NonNullable<Awaited<typeof countedPromise>>;
type _ag1 = Expect<
  Eq<CountedArticle['_count'], { Comments: number; Revisions: number }>
>;
type _ag2 = Expect<Has<'Comments', CountedArticle>>;

// _count: true shorthand counts every list relation.
const allCountsPromise = client.user.findOne({ include: { _count: true } });
type AllCounts = NonNullable<Awaited<typeof allCountsPromise>>['_count'];
type _ag3 = Expect<Eq<AllCounts['Articles'], number>>;
type _ag4 = Expect<Eq<AllCounts['Comments'], number>>;

// _count works in select too, and to-one relations are not countable.
const selCountPromise = client.article.findOne({
  select: { id: true, _count: { select: { Comments: true } } },
});
type _ag5 = Expect<
  Eq<
    NonNullable<Awaited<typeof selCountPromise>>,
    { id: number; _count: { Comments: number } }
  >
>;
void client.article.findOne({
  include: {
    _count: {
      select: {
        // @ts-expect-error to-one relation (BelongsTo) is not countable
        User: true,
      },
    },
  },
});

// aggregate(): Date in _min/_max, column-typed values, nullable results
// (the set can be empty), and no query-member leakage.
const aggPromise = client.article.aggregate({
  _avg: { userId: true },
  _sum: { userId: true },
  _max: { createdAt: true },
  _min: { title: true },
  _count: true,
});
type Agg = Awaited<typeof aggPromise>;
type _ag6 = Expect<Eq<Agg['_avg']['userId'], number | null>>;
type _ag7 = Expect<Eq<Agg['_sum']['userId'], number | null>>;
type _ag8 = Expect<Eq<Agg['_max']['createdAt'], Date | null>>;
type _ag9 = Expect<Eq<Agg['_min']['title'], string | null>>;
type _ag10 = Expect<Eq<Agg['_count'], number>>;
type _ag11 = Expect<Eq<Has<'where', Agg>, false>>;
void client.article.aggregate({
  _avg: {
    // @ts-expect-error _avg needs a Numeric column
    title: true,
  },
});

// Housekeeping (2026-07-18): orderBy/page/pageSize are meaningless on
// aggregate()'s single-row result — rejected, unlike groupBy() below where
// pagination is over groups. Direct annotation, not the generic client
// method: excess-property freshness doesn't apply through inferred `Q`.
const _ag12: AggregateQuery<Article> = {
  _count: true,
  // @ts-expect-error orderBy is meaningless on aggregate()'s one-row result
  orderBy: { id: 'asc' },
};
const _ag13: AggregateQuery<Article> = {
  _count: true,
  // @ts-expect-error page is meaningless on aggregate()'s one-row result
  page: 1,
};
const _ag14: AggregateQuery<Article> = {
  _count: true,
  // @ts-expect-error pageSize is meaningless on aggregate()'s one-row result
  pageSize: 10,
};

// B338: an aggregate() names at least one block — one with none has no
// result, and the runtime always refused it.
// @ts-expect-error no aggregate block
void client.article.aggregate({});
// @ts-expect-error no aggregate block, a filter alone
void client.article.aggregate({ where: { id: 1 } });
// @ts-expect-error no argument at all
void client.article.aggregate();
void client.article.aggregate({ where: { id: 1 }, _min: { id: true } });
void client.article.aggregate({ _count: { _all: true } });

// groupBy(): by-columns land in the row, aggregates are non-null (a group
// always has ≥1 row) unless the column itself is Nullable.
const commentGroups = client.comment.groupBy({
  by: ['articleId'],
  _count: true,
  _max: { createdAt: true },
  // Unlike aggregate(), pagination over groups stays legal on groupBy().
  page: 1,
  pageSize: 10,
  subscribe: true,
});
// An argless CustomSql groups (B253), its key typed from the carrier.
void client.place.groupBy({ by: ['nameLength'], _count: true }).then(
  (rows) => {
    type _g = Expect<Eq<typeof rows[number]['nameLength'], number>>;
  },
);
commentGroups.on('data', (d) => {
  type Row = typeof d['data'][number];
  type _r1 = Expect<Eq<Row['articleId'], number>>;
  type _r2 = Expect<Eq<Row['_max']['createdAt'], Date>>;
  type _r3 = Expect<Eq<Row['_count'], number>>;
});
const ageGroups = client.profile.groupBy({
  by: ['age'],
  _max: { age: true },
  subscribe: true,
});
ageGroups.on('data', (d) => {
  type Row = typeof d['data'][number];
  type _r4 = Expect<Eq<Row['age'], number | null>>;
  type _r5 = Expect<Eq<Row['_max']['age'], number | null>>;
});

// having: aggregate blocks (column-typed _min/_max) plus by-columns only;
// logical closers compose; `by` must be non-empty.
void client.comment.groupBy({
  by: ['articleId'],
  _count: true,
  having: {
    articleId: { gt: 10 },
    _count: { _all: { gt: 5 } },
    _avg: { userId: { gt: 2 } },
    _max: { createdAt: { gt: new Date('2026-01-01') } },
    AND: [{ _count: { _all: { lte: 100 } } }],
  },
});
void client.comment.groupBy({
  by: ['articleId'],
  having: {
    // @ts-expect-error content is not in `by` — HAVING allows grouped columns only
    content: { contains: 'x' },
  },
});
// B393: a count is never null — `isNull` on `_count` could only compile a
// constant, and is gone from its operators (a column aggregate keeps it).
void client.comment.groupBy({
  by: ['articleId'],
  having: {
    // @ts-expect-error isNull is not a count operator
    _count: { _all: { isNull: true } },
  },
});
void client.comment.groupBy({
  by: ['articleId'],
  having: {
    // @ts-expect-error isNull is not a count operator, per column either
    _count: { content: { NOT: { isNull: false } } },
  },
});
void client.comment.groupBy({
  by: ['articleId'],
  having: {
    _count: { _all: { NOT: { eq: 0 } }, content: { OR: [{ gt: 1 }] } },
    _max: { createdAt: { isNull: false } },
  },
});
// orderBy (B80): a plain column only where it is grouped, like having — the
// runtime refuses the rest (agg.ts#groupedOnly) — while the aggregate blocks
// order by any column their aggregate takes. The never-block is a marker
// type, not `never`: under `never` the `'asc'` literal widened during
// inference, Q fell back to its constraint, and every column passed.
void client.comment.groupBy({
  by: ['articleId'],
  _count: true,
  orderBy: { articleId: 'desc', _count: { content: 'asc' } },
});
void client.comment.groupBy({
  by: ['articleId', 'userId'],
  orderBy: { userId: { dir: 'asc', nulls: 'first' } },
});
void client.comment.groupBy({
  by: ['articleId'],
  orderBy: {
    // @ts-expect-error content is not in `by` — ORDER BY takes grouped columns and aggregates only
    content: 'asc',
  },
});
void client.comment.groupBy({
  by: ['articleId', 'userId'],
  orderBy: {
    userId: 'asc',
    // @ts-expect-error one ungrouped key among grouped ones is caught at that key
    content: 'desc',
  },
});
const _b80: GroupByQuery<CommentM, 'articleId'> = {
  by: ['articleId'],
  orderBy: {
    // @ts-expect-error the query type narrows orderBy to `by` on its own
    content: 'asc',
  },
};
void client.comment.groupBy({
  // @ts-expect-error empty `by` is rejected — GROUP BY () is aggregate()'s job
  by: [],
});
// `$sql` in having and orderBy (B94, specs/raw-sql.md): the aggregates the
// blocks cannot spell. `col` offers every real column — inside an aggregate
// any column is legal, outside one Postgres holds the `by` rule.
void client.comment.groupBy({
  by: ['articleId'],
  having: {
    _count: { _all: { gt: 1 } },
    $sql: [
      (col, sql) => sql`count(distinct ${col('userId')}) > 1`,
      {
        expr: (col, sql) =>
          sql`max(${
            col('createdAt')
          }) > (select min(created_at) from articles)`,
        reads: ['article'],
      },
    ],
    OR: [{ $sql: (_col, sql) => sql`true` }],
  },
  orderBy: {
    $sql: {
      expr: (col, sql) => sql`count(distinct ${col('userId')})`,
      dir: 'desc',
      nulls: 'last',
    },
    articleId: 'asc',
  },
});
void client.comment.groupBy({
  by: ['articleId'],
  // @ts-expect-error col() takes the model's own columns
  having: { $sql: (col, sql) => sql`max(${col('nope')}) > 1` },
});
void client.comment.groupBy({
  by: ['articleId'],
  // @ts-expect-error an order expression carries a direction
  orderBy: { $sql: { expr: (_col, sql) => sql`count(*)` } },
});

// ---------------- Soft delete (specs/soft-delete.md) ----------------------

// Unwrap strips DeletedAtTag with nullability built in; payloads exclude the
// column while where/orderBy/select keep it (the auto-filter is a default,
// not a wall).
type _sd1 = Expect<Eq<Result<Article>['deletedAt'], Date | null>>;
type _sd2 = Expect<Eq<Writable<'deletedAt', CreatePayload<Article>>, false>>;
type _sd3 = Expect<Eq<Writable<'deletedAt', UpdatePayload<Article>>, false>>;
void client.article.findMany({
  where: { deletedAt: { lt: new Date() } },
  orderBy: { deletedAt: 'desc' },
  select: { deletedAt: true },
  onlyDeleted: true,
});

// Flags exist on every read op of a tagged model, are mutually exclusive,
// and are never-blocked on untagged models.
void client.article.findMany({ withDeleted: true });
void client.article.count({ withDeleted: true });
void client.article.aggregate({ withDeleted: true, _count: true });
void client.article.groupBy({ by: ['userId'], onlyDeleted: true });
// One line, so the directive covers the whole call: TypeScript 5.9 reports
// the refusal on the argument, 6.0 and 7 on the property (B229).
// @ts-expect-error withDeleted and onlyDeleted are mutually exclusive
void client.article.findMany({ withDeleted: true, onlyDeleted: true });
void client.user.findMany({
  // @ts-expect-error user is not soft-deletable
  withDeleted: true,
});
void client.user.findOne({
  // @ts-expect-error onlyDeleted is never-blocked on untagged models
  onlyDeleted: true,
});

// Nested relation reads carry the flags too — to-many via the embedded
// OffsetFindManyQuery, to-one via a direct DeletedFilter intersection.
void client.user.findOne({ include: { Articles: { onlyDeleted: true } } });
void client.comment.findOne({ include: { Article: { withDeleted: true } } });
void client.article.findOne({
  include: {
    // @ts-expect-error User (untagged) rejects the flag in nested reads
    User: { withDeleted: true },
  },
});

// delete is soft by default on tagged models; force hard-deletes; force +
// onlyDeleted spells purge. Untagged models reject force, and the retired
// `soft` placeholder is tombstoned.
void client.article.delete({ where: { id: 1 } });
void client.article.delete({ where: { id: 1 }, force: true });
void client.article.deleteMany({
  where: { deletedAt: { lt: new Date('2025-01-01') } },
  onlyDeleted: true,
  force: true,
});
void client.user.delete({
  where: { id: 1 },
  // @ts-expect-error force is never-blocked on untagged models
  force: true,
});
void client.user.delete({
  where: { id: 1 },
  // @ts-expect-error soft was replaced by the DeletedAt surface
  soft: true,
});

// Updates skip deleted rows by default; withDeleted opts in (upsert too).
void client.article.updateMany({
  where: { userId: 7 },
  withDeleted: true,
  data: { tags: [] },
});
void client.article.upsert({
  where: { id: 1 },
  withDeleted: true,
  update: {},
  create: articlePayload,
});

// restore/restoreMany mirror the singular/bulk split and exist only on
// tagged models (absent, not never-typed, elsewhere — like $refresh).
const restoredPromise = client.article.restore({
  where: { slug: 'hello' },
  select: { id: true, title: true },
});
type _sd4 = Expect<Eq<keyof Awaited<typeof restoredPromise>, 'id' | 'title'>>;
const restoredCount = client.article.restoreMany({ where: { userId: 7 } });
type _sd5 = Expect<Eq<Awaited<typeof restoredCount>, number>>;
const restoreStream = client.article.restoreMany({
  where: {},
  stream: true,
  select: { id: true },
});
restoreStream.on('data', (row) => {
  type _sd6 = Expect<Eq<keyof typeof row, 'id'>>;
});
type _sd7 = Expect<Eq<Has<'restore', typeof client.user>, false>>;
type _sd8 = Expect<Eq<Has<'restoreMany', typeof client.user>, false>>;
type _sd9 = Expect<Eq<Has<'restore', typeof client.articleStats>, false>>;

// ---------------- i18n (specs/i18n.md) ------------------------------------

// A lang-configured client: `lang` is the configured union, compile-checked;
// the default config leaves it a plain string (see `client` above, whose
// article queries accept any string lang).
declare const i18nClient: Client<
  Models,
  { langs: 'en' | 'bn' | 'es'; defaultLang: 'en' }
>;

// Reads: translated columns behave as native columns (select/where/orderBy/
// aggregate all work), values stay non-null via the fallback chain.
const bnArticlePromise = i18nClient.article.findOne({
  where: { id: 1 },
  lang: 'bn',
});
type _i1 = Expect<
  Eq<NonNullable<Awaited<typeof bnArticlePromise>>['title'], string>
>;
void i18nClient.article.findMany({
  lang: 'bn',
  where: { title: { startsWith: 'A' } },
  orderBy: { title: 'asc' },
});
void i18nClient.article.count({ lang: 'es' });
void i18nClient.article.aggregate({ lang: 'es', _min: { title: true } });
void i18nClient.article.groupBy({ by: ['title'], lang: 'es' });
void i18nClient.article.findOne({
  where: { id: 1 },
  // @ts-expect-error fr is not in the configured lang union
  lang: 'fr',
});
// B9 (specs/i18n.md "lang reach"): `lang` is live wherever it does work — on
// a translated model and on every model that reaches one through relations,
// because nested reads inherit the top-level lang. User is untranslated but
// its Articles are, so reading articles through a user in Bengali compiles;
// the knob carries into the nested read (which still blocks its own `lang`).
void i18nClient.user.findMany({
  lang: 'bn',
  include: { Articles: { select: { title: true } } },
});
void i18nClient.user.findOne({
  include: {
    Articles: {
      // @ts-expect-error lang is top-level only; nested reads inherit it
      lang: 'bn',
    },
  },
});
void i18nClient.user.findOne({
  where: { id: 1 },
  // @ts-expect-error the union still applies on a reaching model
  lang: 'fr',
});
// Reach is transitive (Revision → Article via the polymorphic Record) and
// includes to-many-through targets (FriendShip → User → Article).
void i18nClient.revision.findMany({ lang: 'es' });
void i18nClient.friendShip.count({ lang: 'es' });
// Payment reaches no translated model — the knob is dead there and stays
// never-blocked; same for the views (relation-less by construction).
void i18nClient.payment.findMany({
  // @ts-expect-error payment reaches no i18n table — lang is never-blocked
  lang: 'en',
});
void i18nClient.articleStats.findMany({
  // @ts-expect-error a relation-less view reaches nothing
  lang: 'en',
});
// A client with no translated model at all keeps `lang` dead everywhere.
declare const noI18nClient: Client<
  Pick<Models, 'user' | 'profile' | 'friendShip'>,
  { langs: 'en' | 'bn'; defaultLang: 'en' }
>;
void noI18nClient.user.findMany({
  // @ts-expect-error nothing in this registry is translated
  lang: 'en',
});
// Reach opens `lang`, not the translation-management surface: $translations
// / $deleteTranslation stay bound to the model's own i18n entry.
type _i0a = Expect<Eq<Has<'$translations', typeof i18nClient.user>, false>>;
type _i0b = Expect<
  Eq<Has<'$deleteTranslation', typeof i18nClient.user>, false>
>;
type _i0c = Expect<Eq<Has<'$translations', typeof i18nClient.article>, true>>;

// Writes are lang-scoped: create writes one translation row, update upserts
// the lang's row — translated fields ride the normal payload, still required
// on create.
void i18nClient.article.create({
  lang: 'en',
  data: articlePayload,
});
void i18nClient.article.update({
  where: { id: 1 },
  lang: 'bn',
  data: { title: 'হালো' },
});
void i18nClient.article.delete({ where: { id: 1 }, lang: 'en' });
void i18nClient.article.createMany({ data: [], lang: 'es' });
// Mutations follow the same reach rule: a create through user can carry the
// lang its nested Articles write in; payment's mutations stay blocked.
void i18nClient.user.create({ data: userPayload, lang: 'bn' });
void i18nClient.payment.deleteMany({
  where: {},
  // @ts-expect-error payment reaches no i18n table — lang is never-blocked
  lang: 'en',
});
type _i2 = Expect<Eq<CreatePayload<Article>['title'], string>>;
type _i3 = Expect<Eq<Result<Article>['content'], string>>;

// $translations / $deleteTranslation exist only on translated models and
// speak the configured lang union.
const articleLangs = await i18nClient.article.$translations({
  where: { id: 1 },
});
type _i4 = Expect<Eq<typeof articleLangs, ('en' | 'bn' | 'es')[]>>;
const remainingLangs = await i18nClient.article.$deleteTranslation({
  where: { id: 1 },
  lang: 'bn',
});
type _i5 = Expect<Eq<typeof remainingLangs, ('en' | 'bn' | 'es')[]>>;
void i18nClient.article.$deleteTranslation({
  where: { id: 1 },
  // @ts-expect-error lang must come from the configured union
  lang: 'de',
});
type _i6 = Expect<Eq<Has<'$translations', typeof client.user>, false>>;
type _i7 = Expect<Eq<Has<'$deleteTranslation', typeof client.user>, false>>;

// I18nTable derives { lang, FK, ...picked columns } with the parent's exact
// column types — a single source of truth that cannot drift.
type ArticleI18n = Models['article']['i18n'];
type _i8 = Expect<
  Eq<keyof ArticleI18n, 'lang' | 'articleId' | 'title' | 'meta' | 'content'>
>;
type UnwrappedI18n = UnwrapModel<ArticleI18n>;
type _i9 = Expect<Eq<UnwrappedI18n['articleId'], number>>;
type _i10 = Expect<Eq<UnwrappedI18n['lang'], string>>;
type _i11 = Expect<Eq<UnwrappedI18n['title'], string>>;

// Table-semantic tags don't transfer — non-translatable columns are rejected.
// @ts-expect-error slug is Unique — not translatable
type _BadUnique = I18nTable<Article, 'slug'>;
// @ts-expect-error id is PKey — not translatable
type _BadPKey = I18nTable<Article, 'id'>;
// @ts-expect-error createdAt is Auto — not translatable
type _BadAuto = I18nTable<Article, 'createdAt'>;
// @ts-expect-error deletedAt is DeletedAt — not translatable
type _BadDeleted = I18nTable<Article, 'deletedAt'>;

// Compound-PK parents collapse to never — no FK convention to derive.
type _i12 = Expect<Eq<I18nTable<FriendShip, never>, never>>;

// ---------------- Scalar families (specs/scalars.md) -----------------------

type Payment = Models['payment']['withRelations'];

// Reads recover the carriers; Unwrap strips the family tags (Auto/Nullable
// stacking included).
type PaymentRow = Result<Payment>;
type _sc1 = Expect<Eq<PaymentRow['id'], string>>;
type _sc2 = Expect<Eq<PaymentRow['amount'], string>>;
type _sc3 = Expect<Eq<PaymentRow['fee'], bigint>>;
type _sc4 = Expect<Eq<PaymentRow['receipt'], Uint8Array | null>>;
type _sc5 = Expect<Eq<PaymentRow['processingTime'], string>>;
type _sc6 = Expect<Eq<PaymentRow['settlesAt'], string>>;

// Auto<UUID> on a PKey: omittable on create, plain string in UniqueWhere —
// and Nullable<Bytes> classifies as a scalar (the Scalar-membership rule),
// so it lands in payloads, not the relation half. `receipt` is also optional
// on create (audit 2026-07 §4 point 5) — the `| undefined` is that.
type _sc7 = Expect<Eq<CreatePayload<Payment>['amount'], string>>;
type _sc8 = Expect<
  Eq<CreatePayload<Payment>['receipt'], Uint8Array | null | undefined>
>;
type _sc9 = Expect<Eq<UniqueWhere<Payment>['id'], string>>;

const paymentPayload = {
  amount: '19.99',
  fee: 25n,
  receipt: null,
  processingTime: '2h',
  settlesAt: '14:30',
  status: 'pending' as const,
};
void client.payment.create({ data: paymentPayload });

// Filters: identity set on UUID/Bytes, comparisons on Decimal (string or
// number), Interval/Time, bigint via Numeric<bigint>; orderBy stays plain.
declare const uuidA: string;
void client.payment.findOne({ where: { id: uuidA } });
void client.payment.findMany({
  where: {
    id: { in: [uuidA] },
    amount: { gte: 100, lt: '10000.00' },
    fee: { gt: 10n },
    receipt: { isNull: false },
    processingTime: { gt: '1 hour' },
    settlesAt: { lt: '17:00:00' },
  },
  orderBy: { amount: 'desc' },
});
void client.payment.update({
  where: { id: uuidA },
  data: { receipt: new Uint8Array([0x25]), fee: { increment: 10n } },
});

void client.payment.findMany({
  where: {
    // @ts-expect-error a uuid is a name — no string ops
    id: { contains: '4f' },
  },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error a uuid is a name — no comparisons
    id: { gt: '4f' },
  },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error no string ops on Decimal
    amount: { contains: '9' },
  },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error bytes are not strings
    receipt: { eq: 'abc' },
  },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error Bytes has no plain-value shorthand — operators only
    receipt: new Uint8Array(),
  },
});
void client.payment.create({
  data: {
    ...paymentPayload,
    // @ts-expect-error Decimal writes are string-only
    amount: 19.99,
  },
});

// Decimal update ops (B91): the arithmetic op object, operands as decimal
// strings like the value itself — the tag decides, since the carrier is the
// same string a text column has.
void client.payment.update({
  where: { id: uuidA },
  data: { amount: { increment: '1.25', multiply: '1.1' } },
});
void client.payment.update({
  where: { id: uuidA },
  data: {
    // @ts-expect-error Decimal operands are string-only, like its writes
    amount: { decrement: 0.5 },
  },
});
void client.user.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error a text column has no arithmetic
    name: { increment: '1' },
  },
});
interface DecimalUpdateProbe {
  id: PKey<Numeric<number>>;
  balance: Nullable<Decimal>;
}
const _dup1: UpdatePayload<DecimalUpdateProbe> = { balance: null };
const _dup2: UpdatePayload<DecimalUpdateProbe> = {
  balance: { divide: '4' },
};
const _dup3: UpdatePayload<DecimalUpdateProbe> = {
  // @ts-expect-error no op outside the four
  balance: { power: '2' },
};

// bigint (specs/scalars.md): Numeric<bigint> is the spelling — bigint-typed
// end-to-end, number rejected, _sum keeps the column's width.
void client.payment.findMany({
  where: {
    // @ts-expect-error bigint column rejects number filter values
    fee: { gt: 10 },
  },
});
void client.payment.update({
  where: { id: uuidA },
  data: {
    // @ts-expect-error increment takes bigint, not number
    fee: { increment: 10 },
  },
});
const feeSumPromise = client.payment.aggregate({ _sum: { fee: true } });
type _sc10 = Expect<
  Eq<Awaited<typeof feeSumPromise>['_sum']['fee'], bigint | null>
>;

// FKey<UUID> stacking + uuid-keyed relations (specs/scalars.md edge cases):
// the relation machinery is generic over the tag stack — no fixture model
// keys a relation by uuid, so a synthetic pair pins the claim.
interface UuidNode {
  id: PKey<Auto<UUID>>;
  label: string;
  Entries: HasMany<UuidEntry, 'Node'>;
}
interface UuidEntry {
  id: PKey<Auto<Numeric<number>>>;
  nodeId: FKey<UUID>;
  Node: BelongsTo<UuidNode, 'id', 'Entries', UuidEntry, 'nodeId'>;
}
type _uk1 = Expect<Eq<Unwrap<UuidEntry['nodeId']>, string>>;
type _uk2 = Expect<Eq<UniqueWhere<UuidNode>['id'], string>>;
const _uk3: Where<UuidEntry> = {
  nodeId: uuidA,
  Node: { label: { startsWith: 'x' } },
};
const _uk4: CreatePayload<UuidEntry> = {
  Node: { connect: { where: { id: uuidA } } },
};
const _uk5: Where<UuidEntry> = {
  // @ts-expect-error uuid FKs keep the identity-only roster — no string ops
  nodeId: { contains: '4f' },
};
type UuidEntryRow = Result<UuidEntry, { Node: true }>;
type _uk6 = Expect<Eq<UuidEntryRow['Node']['id'], string>>;

// ---------------- Enums (specs/enums.md) -----------------------------------

type Revision = Models['revision']['withRelations'];
type RevisionEntity = Models['revision']['unwrapped']['entity'];

// Results and payloads keep the precise member type, never `string`.
type PaymentStatus = 'pending' | 'settled' | 'failed';
type _en1 = Expect<Eq<PaymentRow['status'], PaymentStatus>>;
type _en2 = Expect<Eq<CreatePayload<Payment>['status'], PaymentStatus>>;

// Member shorthand and identity operators — both enum spellings (TS string
// enum on Revision.entity, literal union on Payment.status).
declare const revEntity: RevisionEntity;
void client.revision.findMany({ where: { entity: revEntity } });
void client.revision.findMany({ where: { entity: { neq: revEntity } } });
void client.payment.findMany({ where: { status: 'settled' } });
void client.payment.findMany({
  // The bracketed non-distributive branch check is what keeps a two-member
  // `in:` callable on a literal-union enum.
  where: { status: { in: ['pending', 'failed'] } },
  orderBy: { status: 'asc' }, // declaration order in Postgres
});

// The StringOperators leak is closed, and every value position is
// member-typed.
void client.revision.findOne({
  where: {
    // @ts-expect-error leak closed: no substring ops on enum columns
    entity: { contains: 'Art' },
  },
});
void client.revision.findOne({
  where: {
    // @ts-expect-error leak closed: no pattern ops on enum columns
    entity: { like: '%ticle' },
  },
});
void client.revision.findOne({
  where: {
    // @ts-expect-error members only — plain strings don't reach a TS enum
    entity: 'Article',
  },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error members only, in operators too
    status: { eq: 'paid' },
  },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error wrong enum — RevisionTable members are not statuses
    status: { eq: revEntity },
  },
});

// ---------------- Mutation payloads (specs/mutation-payloads.md) -----------

// ScalarList: atomic push/remove/set beside the untouched whole-array
// replacement; ops are element-typed.
void client.user.update({
  where: { id: 1 },
  data: { tags: { push: 'typescript' } },
});
void client.user.update({
  where: { id: 1 },
  data: { tags: { remove: ['spam', 'test'], push: 'clean' } }, // remove first
});
void client.user.update({
  where: { id: 1 },
  data: { tags: { set: [] } },
});
void client.user.update({ where: { id: 1 }, data: { tags: ['a'] } });

// Json: shape-derived jsonb_set patches — ordered multi-patch, array-index
// paths — beside the untouched whole-shape replacement.
void client.user.update({
  where: { id: 1 },
  data: {
    settings: {
      patch: [
        { path: '.theme', value: 'dark' },
        { path: '.notifications', value: false },
      ],
    },
  },
});
void client.article.update({
  where: { slug: 'hello-world' },
  data: { meta: { patch: [{ path: '.keywords.0', value: 'orm' }] } },
});
void client.user.update({
  where: { id: 1 },
  data: { settings: { theme: 'light', notifications: true } },
});

// updateMany carries the same payload — ops apply per matched row.
void client.article.updateMany({
  where: { userId: 7 },
  data: { tags: { push: 'bulk' } },
});

// Housekeeping (2026-07-18): ScalarList element operators unwrap fully, so a
// branded element (UUID/Enum) takes the plain carrier, not the branded type.
interface ScalarListBrandProbe {
  id: number;
  tags: ScalarList<UUID>;
  statuses: ScalarList<Enum<'a' | 'b'>>;
}
const _slb1: Where<ScalarListBrandProbe> = {
  tags: { contains: ['11111111-1111-1111-1111-111111111111'] },
  statuses: { contains: ['a', 'b'] },
};
const _slb2: UpdatePayload<ScalarListBrandProbe> = {
  tags: { push: '11111111-1111-1111-1111-111111111111' },
  statuses: { set: ['a', 'b'] },
};

void client.user.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error push is element-typed
    tags: { push: 1 },
  },
});
void client.user.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error unknown list op
    tags: { append: 'x' },
  },
});
void client.user.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error patch value is typed against exactly what lives at the path
    settings: { patch: [{ path: '.theme', value: 1 }] },
  },
});
void client.user.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error unknown paths don't exist as a type at all
    settings: { patch: [{ path: '.nope', value: 'x' }] },
  },
});
void client.user.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error partial whole-shape replacement stays rejected — patch is the partial spelling
    settings: { theme: 'dark' },
  },
});
void client.user.create({
  data: {
    ...userPayload,
    // @ts-expect-error ops are update-only — a create has no existing value to delta
    tags: { push: 'a' },
  },
});

// The Shape that drives Json typing is the document, not the column
// (specs/mutation-payloads.md "The Shape is the document"): a Json column is
// an intersection and may carry other tags, which core.ts#JsonShape strips
// before the shape reaches the operators. Untagged columns are pinned above;
// `Auto<Json<…>>` is the combination that shipped broken — `__auto` was a
// patch path and a document key, and the whole-replacement arm was
// unsatisfiable, so a tagged Json column could only ever be patched.
interface TaggedJson {
  id: PKey<Auto<Numeric<number>>>;
  meta: Auto<Json<{ readingMinutes?: number; cover?: string }>>;
}
const _tj1: UpdatePayload<TaggedJson> = { meta: { cover: 'x.png' } };
const _tj2: UpdatePayload<TaggedJson> = {
  meta: { patch: [{ path: '.cover', value: 'x.png' }] },
};
const _tj3: UpdatePayload<TaggedJson> = {
  // @ts-expect-error `__auto` is a column fact, not a key of the document
  meta: { patch: [{ path: '.__auto', value: true }] },
};
const _tj4: Where<TaggedJson> = {
  meta: { as: 'object', where: { eq: { cover: 'x.png' } } },
};
const _tj5: Where<TaggedJson> = {
  meta: {
    as: 'object',
    where: {
      filter: {
        // @ts-expect-error same on the filter side: no such document key
        key: '__auto',
        condition: { eq: true },
      },
    },
  },
};
type _tj6 = Expect<
  Eq<
    JsonShape<{ readingMinutes?: number } & AutoTag>,
    { readingMinutes?: number }
  >
>;

// ---------------- Transactions (specs/transactions.md) ---------------------

// Query methods return the QueryPromise brand (awaiting reads as before);
// commands like $refresh stay plain.
const brandedCount: QueryPromise<number> = client.user.count();
void brandedCount;

// Callback form with options; the deferrable spelling is pinned to
// serializable + read-only.
void client.$transaction(async (tx) => {
  const from = await tx.user.findOne({ where: { id: 1 } });
  await tx.user.update({ where: { id: 2 }, data: { name: from!.name } });
}, { isolationLevel: 'serializable' });
void client.$transaction((tx) => tx.user.count(), {
  isolationLevel: 'repeatable read',
  readOnly: true,
});
void client.$transaction((tx) => tx.user.count(), {
  isolationLevel: 'serializable',
  readOnly: true,
  deferrable: true,
});

// Batch form: tuple-typed element-wise via the variadic capture; empty batch
// tolerated; options ride along.
const txBatch = client.$transaction([
  client.user.count(),
  client.article.findOne({ select: { slug: true } }),
]);
type _tx1 = Expect<
  Eq<Awaited<typeof txBatch>, [number, { slug: string } | null]>
>;
const txEmpty = client.$transaction([]);
type _tx2 = Expect<Eq<Awaited<typeof txEmpty>, []>>;
void client.$transaction([client.user.count()], {
  isolationLevel: 'serializable',
});
// A `$execute` statement joins a batch (B222), its rows typed as the
// driver types them.
const txExec = client.$transaction([
  client.user.count(),
  client.$execute`UPDATE users SET name = name WHERE id = ${1}`,
]);
type _tx2b = Expect<Eq<Awaited<typeof txExec>[0], number>>;

// M12 (specs/client-lifecycle.md): $disconnect on the client — not on a
// transaction client, whose connection belongs to the transaction.
const disconnected: Promise<void> = client.$disconnect();
void disconnected;
void client.$disconnect({ timeout: 500 });
// @ts-expect-error — TransactionClient has no $disconnect
void tx.$disconnect();

// Manual form: options at BEGIN, savepoint handles, commit/rollback.
const manualTx = await client.$transaction({
  isolationLevel: 'repeatable read',
});
const savepoint = await manualTx.$savepoint('before_import');
await savepoint.release();
await savepoint.rollback();
await manualTx.$commit();
type _tx3 = Expect<
  Eq<
    Awaited<ReturnType<typeof manualTx['$savepoint']>>['release'],
    () => Promise<void>
  >
>;

// Rejections. (Overload-resolution errors report on the call line — the
// established harness caveat — so the directives sit on the calls.)
// @ts-expect-error deferrable needs serializable + readOnly
void client.$transaction((t) => t.user.count(), { deferrable: true });
// @ts-expect-error deferrable rejects non-serializable levels
void client.$transaction((t) => t.user.count(), {
  isolationLevel: 'read committed',
  readOnly: true,
  deferrable: true,
});
// @ts-expect-error read uncommitted is not a real Postgres level
void client.$transaction((t) => t.user.count(), {
  isolationLevel: 'read uncommitted',
});
declare const plainPromise: Promise<number>;
// @ts-expect-error only undispatched QueryPromises are batchable
void client.$transaction([plainPromise]);
// @ts-expect-error streams can't be batched — a MutationStream is not a QueryPromise
void client.$transaction([
  client.user.createMany({ data: [userPayload], stream: true }),
]);

// No nested $transaction on the transaction clients; savepoints are
// manual-client-only.
type _tx4 = Expect<Eq<Has<'$transaction', typeof manualTx>, false>>;
type _tx5 = Expect<Eq<Has<'$savepoint', typeof client.user>, false>>;
void client.$transaction(async (tx) => {
  // @ts-expect-error the callback client has no $savepoint — its contract is throw-to-rollback
  await tx.$savepoint();
});

// B19 (specs/transactions.md): `retry` rides the callback overload alone;
// the timeouts and `signal` ride all three.
declare const abortSignal: AbortSignal;
void client.$transaction((t) => t.user.count(), { retry: true });
void client.$transaction((t) => t.user.count(), {
  retry: {
    attempts: 5,
    delay: (attempt) => 2 ** attempt * 25,
    on: (error, attempt) => error instanceof Error && attempt < 3,
  },
  statementTimeout: 5000,
  lockTimeout: 1000,
  signal: abortSignal,
});
void client.$transaction((t) => t.user.count(), { retry: { delay: 50 } });
// Both option branches carry the shared members (the intersection, not a
// repeat in each branch).
void client.$transaction((t) => t.user.count(), {
  isolationLevel: 'serializable',
  readOnly: true,
  deferrable: true,
  statementTimeout: 0,
});
void client.$transaction([client.user.count()], { statementTimeout: 250 });
void client.$transaction({ lockTimeout: 250, signal: abortSignal });
// @ts-expect-error retry is the callback form's alone — a batch dispatches once
void client.$transaction([client.user.count()], { retry: true });
// @ts-expect-error … and the manual form has no callback to re-run
void client.$transaction({ retry: true });
// @ts-expect-error attempts is a count, not a string
void client.$transaction((t) => t.user.count(), { retry: { attempts: '5' } });
// @ts-expect-error milliseconds, not a Postgres duration string
void client.$transaction((t) => t.user.count(), { statementTimeout: '5s' });
// @ts-expect-error no whole-transaction timeout knob (Non-goals)
void client.$transaction((t) => t.user.count(), { timeout: 5000 });
// @ts-expect-error no maxWait either — that is the driver's pool
void client.$transaction((t) => t.user.count(), { maxWait: 5000 });

// ---------------- Cancellation (specs/cancellation.md) ---------------------

// `signal` on every query shape: reads, both findMany modes, the stream
// forms, count/aggregate/groupBy, singular and bulk mutations, restore, $raw
// — and beside `subscribe`, where it ends the subscription.
void client.user.findOne({ where: { id: 1 }, signal: abortSignal });
void client.user.findMany({ where: {}, signal: abortSignal });
void client.user.findMany({
  cursor: { id: 1 },
  take: 5,
  orderBy: { id: 'asc' },
  signal: abortSignal,
});
void client.user.findMany({ stream: true, signal: abortSignal });
void client.user.findOne({
  where: { id: 1 },
  subscribe: true,
  signal: abortSignal,
});
void client.user.count({ signal: abortSignal });
void client.user.aggregate({ _count: true, signal: abortSignal });
void client.user.groupBy({ by: ['name'], signal: abortSignal });
void client.user.$raw((sql) => sql`select * from users`, {
  signal: abortSignal,
});
void client.user.create({ data: userPayload, signal: abortSignal });
void client.user.update({ where: { id: 1 }, data: {}, signal: abortSignal });
void client.user.upsert({
  where: { id: 1 },
  create: userPayload,
  update: {},
  signal: abortSignal,
});
void client.user.delete({ where: { id: 1 }, signal: abortSignal });
void client.user.createMany({ data: [userPayload], signal: abortSignal });
void client.user.updateMany({ where: {}, data: {}, signal: abortSignal });
void client.user.deleteMany({ where: {}, signal: abortSignal });
void client.user.deleteMany({ where: {}, stream: true, signal: abortSignal });
void client.article.restore({ where: { id: 1 }, signal: abortSignal });
void client.article.restoreMany({ where: {}, signal: abortSignal });
void client.user.count({
  // @ts-expect-error a signal is an AbortSignal, nothing else
  signal: true,
});

// ---------------- Extensible scalars (specs/extensible-scalars.md) --------

type Document = Models['document']['withRelations'];

// Both families classify as scalars (object/array carriers join Scalar via
// their bare tags — the Bytes rule) and Unwrap strips the parameterized tags
// down to the declared carrier, Nullable stacking included.
type _xs1 = Expect<
  Eq<
    ScalarKey<Document>,
    'id' | 'handle' | 'path' | 'blob' | 'embedding' | 'anyVec' | 'createdAt'
  >
>;
type _xs2 = Expect<Eq<Unwrap<Document['handle']>, string>>;
type _xs3 = Expect<Eq<Unwrap<Document['path']>, string>>;
type _xs4 = Expect<Eq<Unwrap<Document['embedding']>, number[] | null>>;
type _xs5 = Expect<Eq<Unwrap<Document['anyVec']>, number[]>>;
type DocumentRow = Result<Document>;
type _xs6 = Expect<Eq<DocumentRow['path'], string>>;
type _xs7 = Expect<Eq<DocumentRow['embedding'], number[] | null>>;
type _xs8 = Expect<Eq<DocumentRow['blob'], string | null>>;

// Payloads take the carrier — the text form by default, the narrowed
// carrier once the entry declares one (XsNarrow below).
const _xsCreate: CreatePayload<Document> = {
  handle: 'Readme',
  path: 'docs.guide',
  anyVec: [1],
  embedding: [0.1, 0.2, 0.3],
};
const _xsCreateBad: CreatePayload<Document> = {
  handle: 'Readme',
  // @ts-expect-error the default carrier is the text form
  path: ['docs', 'guide'],
  anyVec: [1],
};
const _xsUpdate: UpdatePayload<Document> = { embedding: null, path: 'x' };

// An entry narrowing the carrier: payloads, filters and the codec registry
// all follow it, and the object carrier loses the plain-value shorthand.
// Explicit `unknown` is the default: text.
type _xs10 = Expect<Eq<Unwrap<Opaque<'x', unknown>>, string>>;
type _xs11 = Expect<
  Eq<Unwrap<Nullable<Opaque<'x', { a: 1 }>>>, { a: 1 } | null>
>;
interface XsNarrowBase {
  id: PKey<Auto<Numeric<number>>>;
  handle: Opaque<'citext'>;
  path: Opaque<'ltree'>;
}
// The entry-file move the phantom carrier exists for: a pulled Opaque column
// re-declared with a carrier through plain `extends`.
interface XsNarrow extends XsNarrowBase {
  path: Opaque<'ltree', string[]>;
}
type XsNarrowModels = { narrow: ModelEntry<XsNarrow> };
type _xs9 = Expect<Eq<Result<XsNarrow>['path'], string[]>>;
const _xsNarrowCreate: CreatePayload<XsNarrow> = {
  handle: 'Readme',
  path: ['docs', 'guide'],
};
const _xsNarrowCreateBad: CreatePayload<XsNarrow> = {
  handle: 'Readme',
  // @ts-expect-error the ltree carrier is string[], not its text form
  path: 'docs.guide',
};

// Opaque filters by identity over the carrier; the plain-value shorthand
// exists for primitive carriers only.
const _xsWhere1: Where<Document> = {
  handle: 'Readme',
  path: { in: ['docs', 'api'] },
  blob: { isNull: true },
};
const _xsWhere2: Where<Document> = {
  handle: { eq: 'a', neq: 'b', NOT: { in: ['c'] } },
};
const _xsWhere3: Where<Document> = {
  // @ts-expect-error identity operators only on Opaque
  handle: { contains: 'Read' },
};
const _xsNarrowWhere1: Where<XsNarrow> = { path: { in: [['docs'], ['api']] } };
const _xsWhere4: Where<XsNarrow> = {
  // @ts-expect-error an object carrier has no shorthand
  path: ['docs'],
};
// Vector filters by distance only.
const _xsWhere5: Where<Document> = {
  embedding: { dWithin: { from: [1, 2, 3], distance: 0.5, metric: 'cosine' } },
  anyVec: { dWithin: { from: [1], distance: 1 } },
};
const _xsWhere6: Where<Document> = {
  // @ts-expect-error no equality on vectors
  embedding: { eq: [1, 2, 3] },
};
const _xsWhere7: Where<Document> = {
  // @ts-expect-error no shorthand on vectors
  embedding: [1, 2, 3],
};
const _xsWhere8: Where<Document> = {
  // @ts-expect-error unknown metric
  embedding: { dWithin: { from: [1], distance: 1, metric: 'dot' } },
};

// Vector orders by distance only (the geo stance); Opaque sorts plainly.
const _xsOrder1: OrderBy<Document> = {
  embedding: { distanceFrom: [1, 2, 3], dir: 'asc' },
  handle: 'asc',
};
const _xsOrder2: OrderBy<Document> = {
  anyVec: { distanceFrom: [1], dir: 'desc', metric: 'l1' },
};
const _xsOrder3: OrderBy<Document> = {
  // @ts-expect-error plain sort on a vector
  embedding: 'asc',
};
const _xsOrder4: OrderBy<Document> = {
  // @ts-expect-error a Nullable vector: the null member must not reopen it
  embedding: { dir: 'asc' },
};

// B135: an Opaque type Postgres cannot order or compare (xml here) has no
// sort and cannot group; one it can (citext, ltree) keeps both.
const _xsOrder5: OrderBy<Document> = {
  // @ts-expect-error no ordering operator for xml (42883)
  blob: 'asc',
};
void client.document.groupBy({ by: ['handle', 'path'] });
void client.document.groupBy({
  // @ts-expect-error no equality operator for xml (42883)
  by: ['blob'],
});
// Json has no min/max. A union-valued Json (pull's `Json<JsonPure>`) used
// to get in through `KeyOfType`'s rescue, which distributes over the union
// and matched its `string` member.
interface B135Raw {
  id: PKey<Auto<Numeric<number>>>;
  raw: Json<string | number | { a: number }>;
  maybe: Nullable<Json<string | number>>;
  at: Date;
}
const _b135Min1: AggregateQuery<B135Raw> = {
  // @ts-expect-error no min(jsonb)
  _min: { raw: true },
};
const _b135Min2: AggregateQuery<B135Raw> = {
  // @ts-expect-error nor over a nullable one
  _max: { maybe: true },
};
const _b135Min3: AggregateQuery<B135Raw> = { _min: { at: true, id: true } };
// `by` takes neither a Custom column (it resolves in the application) nor
// a CustomSql column with arguments (nowhere to pass them); an argless
// CustomSql column groups like any column.
void client.user.groupBy({
  // @ts-expect-error a Custom column resolves in the application
  by: ['totalFBFriends'],
});
void client.place.groupBy({
  // @ts-expect-error `distance` needs args `by` cannot pass
  by: ['distance'],
});
void client.place.groupBy({ by: ['nameLength'] });

// The scalars registry: ltree is required (a non-string carrier), citext
// optional; codecs are typed on the declared carrier; unknown keys are
// rejected.
type NarrowScalars = ScalarsConfig<XsNarrowModels>;
const ltreeCodec = {
  parse: (text: string) => text.split('.'),
  serialize: (path: string[]) => path.join('.'),
};
const _xsScalars1: NarrowScalars = { ltree: ltreeCodec };
const _xsScalars2: NarrowScalars = {
  ltree: ltreeCodec,
  citext: { parse: (text) => text.toLowerCase(), serialize: (value) => value },
};
// @ts-expect-error ltree is required
const _xsScalars3: NarrowScalars = {};
const _xsScalars4: NarrowScalars = {
  // @ts-expect-error parse must return the string[] carrier
  ltree: { parse: (text) => text, serialize: (value) => value.join('.') },
};
const _xsScalars5: NarrowScalars = {
  ltree: ltreeCodec,
  // @ts-expect-error no model declares an hstore column
  hstore: { parse: (text: string) => text, serialize: (v: string) => v },
};
// The option is required on ClientOptions exactly when a codec is required.
declare const xsMetadata: CosmoMetadata;
// @ts-expect-error scalars is required: ltree carries string[]
const _xsOptions1: ClientOptions<XsNarrowModels> = {
  connection: '',
  metadata: xsMetadata,
};
const _xsOptions2: ClientOptions<XsNarrowModels> = {
  connection: '',
  metadata: xsMetadata,
  scalars: { ltree: ltreeCodec },
};
// A registry whose Opaque columns are all text-carried needs no registry
// (the shared Models: citext, ltree and xml all as text); one without Opaque
// columns accepts only the empty object.
interface XsNone {
  id: PKey<Auto<Numeric<number>>>;
  v: Vector<2>;
}
type XsNoneModels = { none: ModelEntry<XsNone> };
declare const xsCustom: CustomConfig<Models>;
const _xsOptions3: ClientOptions<Models> = {
  connection: '',
  metadata: xsMetadata,
  custom: xsCustom,
};
const _xsScalars6: ScalarsConfig<Models> = {};
const _xsScalars6b: ScalarsConfig<Models> = {
  xml: { parse: (text) => text, serialize: (value) => value },
};
const _xsScalars7: ScalarsConfig<XsNoneModels> = {};
const _xsScalars8: ScalarsConfig<XsNoneModels> = {
  // @ts-expect-error no Opaque column at all
  citext: { parse: (text: string) => text, serialize: (v: string) => v },
};

// Enum columns are skipped before the Opaque unwrap (B155) — beside an
// Opaque column, in every wrapper, the registry reads the same.
interface XsEnums {
  id: PKey<Auto<Numeric<number>>>;
  mood: Enum<'calm' | 'loud'>;
  maybe: Nullable<Enum<'a' | 'b'>>;
  keyed: PKey<Enum<'k1' | 'k2'>>;
  path: Opaque<'ltree', string[]>;
}
type XsEnumModels = { enums: ModelEntry<XsEnums> };
type _xsEnums1 = Expect<
  Eq<keyof ScalarsConfig<XsEnumModels>, 'ltree'>
>;
// @ts-expect-error ltree is still required
const _xsEnums2: ClientOptions<XsEnumModels> = {
  connection: '',
  metadata: xsMetadata,
};

// End to end through the client: nearest-first with a radius.
declare const xsClient: Client<Models>;
const _xsQuery = xsClient.document.findMany({
  where: { embedding: { dWithin: { from: [1, 2, 3], distance: 1 } } },
  orderBy: { embedding: { distanceFrom: [1, 2, 3], dir: 'asc' } },
  pageSize: 5,
});

// ---------------- PostGIS (specs/postgis.md) -------------------------------

type Place = Models['place']['withRelations'];

// Geo columns classify as scalars (the Scalar-membership rule for object
// carriers), and Unwrap strips the parameterized tags — Nullable stacking
// included — down to the GeoJSON shape plus the optional srid.
type _gp1 = Expect<
  Eq<
    ScalarKey<Place>,
    | 'id'
    | 'name'
    | 'location'
    | 'footprint'
    | 'distance'
    | 'nameLength'
    | 'createdAt'
  >
>;
type _gp2 = Expect<
  Eq<Unwrap<Place['location']>, GeoShape<'Point'> & { srid?: 4326 }>
>;
type _gp3 = Expect<
  Eq<
    Unwrap<Place['footprint']>,
    (GeoShape<'Polygon'> & { srid?: 3857 }) | null
  >
>;

// Reads recover the subtype-narrowed carrier; coordinates are typed.
type PlaceRow = Result<Place>;
type _gp4 = Expect<
  Eq<PlaceRow['location'], GeoShape<'Point'> & { srid?: 4326 }>
>;
type _gp5 = Expect<
  Eq<PlaceRow['footprint'], (GeoShape<'Polygon'> & { srid?: 3857 }) | null>
>;
declare const placeRow: PlaceRow;
const _gpCoords: [number, number] | [number, number, number] =
  placeRow.location.coordinates;

// Writes take plain GeoJSON literals of the column's subtype; the optional
// srid is literal-checked against the column when spelled (2D and Z both
// accepted).
void client.place.create({
  data: {
    name: 'Berlin HQ',
    location: { type: 'Point', coordinates: [13.4, 52.5, 34.1] },
    footprint: {
      type: 'Polygon',
      coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]],
      srid: 3857,
    },
  },
});
void client.place.create({
  data: {
    name: 'x',
    // @ts-expect-error wrong subtype: location is a Point column
    location: { type: 'Polygon', coordinates: [[[0, 0]]] },
    footprint: null,
  },
});
void client.place.create({
  data: {
    name: 'x',
    location: {
      type: 'Point',
      coordinates: [1, 2],
      // @ts-expect-error SRID mismatch: the column is 4326
      srid: 3857,
    },
    footprint: null,
  },
});

// Geography speaks its native operator set; arguments are cross-subtype.
declare const here: GeoShape<'Point'>;
void client.place.findMany({
  where: {
    location: {
      dWithin: { from: here, distance: 500 }, // meters
      intersects: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [0, 0]]] },
      covers: here,
      coveredBy: here,
      bboxIntersects: here,
      NOT: { dWithin: { from: here, distance: 10 } },
      OR: [{ intersects: here }],
    },
  },
});
void client.place.findMany({
  where: {
    location: {
      // @ts-expect-error contains is geometry-only — geography's native set excludes it
      contains: here,
    },
  },
});
void client.place.findMany({
  where: {
    location: {
      // @ts-expect-error touches is geometry-only
      touches: here,
    },
  },
});

// Geometry gets the full roster (cross-subtype: point-in-polygon works), and
// filter arguments SRID-check against the column.
void client.place.findMany({
  where: {
    footprint: {
      contains: { type: 'Point', coordinates: [1, 2] },
      within: here,
      touches: here,
      crosses: { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
      equals: here,
      dWithin: { from: { ...here, srid: 3857 }, distance: 100 }, // SRID units
    },
  },
});
void client.place.findMany({
  where: {
    footprint: {
      dWithin: {
        // @ts-expect-error SRID mismatch: footprint is 3857
        from: { type: 'Point', coordinates: [1, 2], srid: 4326 },
        distance: 100,
      },
    },
  },
});
void client.place.findMany({
  where: {
    // @ts-expect-error no plain-value shorthand on geo columns (the Bytes stance)
    location: here,
  },
});
void client.place.findMany({
  where: {
    location: {
      // @ts-expect-error no eq — `=` on geometry compares serialized forms; ST_Equals is `equals`
      eq: here,
    },
  },
});

// orderBy is distance-only on geo columns; plain sorts stay everywhere else.
void client.place.findMany({
  where: { location: { dWithin: { from: here, distance: 5000 } } },
  orderBy: { location: { distanceFrom: here, dir: 'asc' } },
});
void client.place.findMany({
  orderBy: { footprint: { distanceFrom: here, dir: 'desc' } },
});
void client.place.findMany({
  // @ts-expect-error plain asc/desc is a bbox-comparison trap on geo columns
  orderBy: { location: 'asc' },
});
void client.place.findMany({ orderBy: { name: 'asc' } });

// Geo columns are excluded from min/max (no min(geometry) in Postgres).
void client.place.aggregate({
  _min: {
    // @ts-expect-error geometry has no min
    location: true,
  },
});

// Bare `Geometry` (mixed subtypes) + GeometryCollection (specs/postgis.md):
// runtime-covered by the fixture's route/any_geom columns; pinned here since
// no tests/models.ts column spells them. Predicates stay cross-subtype; the
// write carrier keeps the declared subtype.
interface GeoBag {
  id: PKey<Auto<Numeric<number>>>;
  anyGeom: Geometry;
  shapes: Geometry<'GeometryCollection'>;
}
declare const lineArg: GeoShape<'LineString'>;
declare const collectionValue: GeoShape<'GeometryCollection'>;
const _gb1: Where<GeoBag> = {
  anyGeom: { intersects: here, contains: lineArg },
  shapes: { intersects: here },
};
type _gb2 = Expect<Eq<Unwrap<GeoBag['anyGeom']>, GeoShape & { srid?: 4326 }>>;
const _gb3: CreatePayload<GeoBag> = {
  anyGeom: lineArg,
  shapes: collectionValue,
};
const _gb4: CreatePayload<GeoBag> = {
  anyGeom: here,
  // @ts-expect-error a GeometryCollection column writes only collections
  shapes: here,
};

// ---------------- Ranges (specs/ranges.md) ----------------------------------

type Booking = Models['booking']['withRelations'];

// Range columns classify as scalars (object carrier ⇒ explicit Scalar
// membership via the bare tag), and Unwrap strips the parameterized tag down
// to the RangeValue carrier — the flavor pins the element.
type _rg1 = Expect<
  Eq<
    ScalarKey<Booking>,
    | 'id'
    | 'period'
    | 'seats'
    | 'price'
    | 'stay'
    | 'ticketBlock'
    | 'localWindow'
    | 'createdAt'
  >
>;
type _rg2 = Expect<Eq<Unwrap<Booking['period']>, RangeValue<Date>>>;
type _rg3 = Expect<Eq<Unwrap<Booking['price']>, RangeValue<string> | null>>;

// Reads recover the carrier.
type BookingRow = Result<Booking>;
type _rg4 = Expect<Eq<BookingRow['seats'], RangeValue<number>>>;
type _rg5 = Expect<Eq<BookingRow['price'], RangeValue<string> | null>>;

// Writes are plain bounds objects: null bound = unbounded, omitted bounds =
// '[)', `{ empty: true }` is the empty range.
void client.booking.create({
  data: {
    period: { lower: new Date(), upper: null },
    seats: { lower: 1, upper: 5, bounds: '[]' },
    price: { empty: true },
    stay: { lower: new Date(), upper: new Date() },
    ticketBlock: { lower: 1000n, upper: 2000n },
    localWindow: { lower: new Date(), upper: new Date() },
  },
});
const _rgBadBounds: CreatePayload<Booking> = {
  period: { lower: new Date(), upper: null },
  // @ts-expect-error '[[' is not a bounds spelling
  seats: { lower: 1, upper: 2, bounds: '[[' },
  stay: { empty: true },
  ticketBlock: { lower: 1000n, upper: 2000n },
  localWindow: { empty: true },
};
// The carrier stays exact on writes: date-ish bounds are Date, not string.
const _rgBadWrite: UpdatePayload<Booking> = {
  // @ts-expect-error carrier bounds are Date — the Date | string widening is filter-only
  period: { lower: '2026-01-01', upper: null },
};

// Filters: the native roster with per-family filter-element conventions
// (Date | string on date-ish flavors, string | number on numrange).
void client.booking.findMany({
  where: {
    period: {
      overlaps: { lower: new Date(), upper: '2026-08-01' },
      containsElement: new Date(),
    },
    seats: {
      contains: { lower: 1, upper: 10, bounds: '[]' },
      strictlyLeft: { lower: 100, upper: null },
      notExtendsRight: { lower: null, upper: 50 },
      containsElement: 5,
    },
    price: { containedBy: { lower: '1.50', upper: 200 }, isNull: true },
    stay: { adjacent: { empty: true } },
  },
});
// Equality is honest on ranges (canonicalized comparison) — the identity
// quartet and the closers are all present.
void client.booking.findMany({
  where: {
    seats: {
      eq: { lower: 1, upper: 4 },
      in: [{ lower: 1, upper: 4 }, { empty: true }],
      NOT: { overlaps: { lower: 0, upper: 2 } },
      OR: [{ isNull: true }, { containsElement: 3 }],
    },
  },
});
void client.booking.findMany({
  where: {
    seats: {
      // @ts-expect-error int4range bounds are numbers
      contains: { lower: 'a', upper: 'b' },
    },
  },
});
void client.booking.findMany({
  where: {
    seats: {
      // @ts-expect-error containsElement takes an element, not a bounds object
      containsElement: { lower: 1, upper: 2 },
    },
  },
});
void client.booking.findMany({
  where: {
    // @ts-expect-error the empty variant never-blocks the bounds fields
    period: { eq: { empty: true, lower: new Date() } },
  },
});
void client.booking.findMany({
  where: {
    // @ts-expect-error no plain-value shorthand (the Bytes/geo stance)
    period: { lower: new Date(), upper: null },
  },
});

// Plain sorts stay legal: Postgres btree-orders ranges (lower, then upper).
void client.booking.findMany({ orderBy: { period: 'asc' } });

// Object carrier ⇒ excluded from min/max automatically.
void client.booking.aggregate({
  _min: {
    // @ts-expect-error no min over a range column
    period: true,
  },
});

// ---------------- UpdatedAt / Version (specs/timestamps-versions.md) --------

// Both taggers unwrap to their carriers; the columns read, filter and sort
// like any other but vanish from both payloads — cosmo writes them.
type _tv1 = Expect<Eq<Result<Article>['updatedAt'], Date>>;
type _tv2 = Expect<Eq<Result<Article>['version'], number>>;
type _tv3 = Expect<Eq<Writable<'updatedAt', CreatePayload<Article>>, false>>;
type _tv4 = Expect<Eq<Writable<'version', CreatePayload<Article>>, false>>;
type _tv5 = Expect<Eq<Writable<'updatedAt', UpdatePayload<Article>>, false>>;
type _tv6 = Expect<Eq<Writable<'version', UpdatePayload<Article>>, false>>;
type _tv7 = Expect<Eq<UpdatedAtKey<Article>, 'updatedAt'>>;
type _tv8 = Expect<Eq<VersionKey<Article>, 'version'>>;
type _tv9 = Expect<Eq<VersionKey<User>, never>>;
void client.article.findMany({
  where: { version: { gt: 1 }, updatedAt: { lt: new Date() } },
  orderBy: { updatedAt: 'desc', version: 'asc' },
  select: { version: true, updatedAt: true },
});
void client.article.create({
  data: {
    userId: 1,
    slug: 'a',
    tags: [],
    title: 't',
    meta: { description: '', keywords: [] },
    content: '',
    // @ts-expect-error cosmo owns version
    version: 5,
  },
});
void client.article.update({
  where: { id: 1 },
  // @ts-expect-error cosmo owns updatedAt
  data: { updatedAt: new Date() },
});

// `ifVersion` guards the singular verbs on a Version-tagged model; the bulk
// verbs and untagged models never-block it.
void client.article.update({
  where: { id: 1 },
  ifVersion: 3,
  data: { slug: 'b' },
});
void client.article.upsert({
  where: { slug: 'a' },
  ifVersion: 1,
  update: { slug: 'b' },
  create: {
    userId: 1,
    slug: 'a',
    tags: [],
    title: 't',
    meta: { description: '', keywords: [] },
    content: '',
  },
});
void client.article.delete({ where: { id: 1 }, ifVersion: 2 });
void client.article.restore({ where: { id: 1 }, ifVersion: 4 });
void client.user.update({
  where: { id: 1 },
  // @ts-expect-error User has no Version column
  ifVersion: 1,
  data: { name: 'x' },
});
void client.article.updateMany({
  where: {},
  // @ts-expect-error singular verbs only
  ifVersion: 1,
  data: { slug: 'x' },
});
void client.article.deleteMany({
  where: {},
  // @ts-expect-error singular verbs only
  ifVersion: 1,
});
void client.article.restoreMany({
  where: {},
  // @ts-expect-error singular verbs only
  ifVersion: 1,
});

// ---------------- Raw SQL (specs/raw-sql.md) --------------------------------

// `$sql` is a logical key: a builder or an array of them, receiving the
// model's real columns and the driver's tag.
void client.user.findMany({
  where: {
    name: { startsWith: 'a' },
    $sql: (col, sql) => sql`${col('name')} % ${'ada'}`,
  },
});
void client.user.findMany({
  where: {
    OR: [
      { $sql: [(col, sql) => sql`${col('createdAt')} > now()`] },
      { Articles: { some: { $sql: (col, sql) => sql`${col('id')} > 1` } } },
    ],
  },
});
void client.user.updateMany({
  where: { $sql: (col, sql) => sql`${col('email')} ~* ${'^a'}` },
  data: { name: 'x' },
});
// A builder returns a fragment (B161): without the tag, the template was a
// plain string bound as one value — `false` in a where, every row under NOT.
void client.user.deleteMany({
  where: {
    // @ts-expect-error a plain template string is not a fragment
    NOT: { $sql: (col) => `${col('name')} = ${'alpha'}` },
  },
});
void client.user.findMany({
  // @ts-expect-error an order expression is a fragment too
  orderBy: { $sql: { expr: () => 'name', dir: 'asc' } },
});
// @ts-expect-error a raw source is a fragment
void client.user.$raw(() => 'select * from users');
// Custom props are not columns; CustomSql needs args — both are off col().
void client.user.findMany({
  // @ts-expect-error an app resolver has no SQL to reference
  where: { $sql: (col, sql) => sql`${col('totalFBFriends')} > 1` },
});
void client.place.findMany({
  // @ts-expect-error a CustomSql expression needs its args — use the typed key
  where: { $sql: (col, sql) => sql`${col('distance')} < 1` },
});
// A predicate that reads other tables names them (B90): `{ expr, reads }`,
// mixed freely with bare builders. The keys are checked at compile time by
// the runtime — `Where<Model>` does not see the registry — but the shape is
// typed: an object entry must carry both.
void client.user.findMany({
  where: {
    $sql: [
      (col, sql) => sql`${col('id')} > 1`,
      {
        expr: (col, sql) =>
          sql`exists (select 1 from comments where user_id = ${col('id')})`,
        reads: ['comment'],
      },
    ],
  },
});
void client.user.findMany({
  // @ts-expect-error an object entry without reads is not a predicate
  where: { $sql: { expr: (_col, sql) => sql`true` } },
});
void client.user.findMany({
  orderBy: {
    $sql: {
      expr: (col, sql) =>
        sql`(select count(*) from comments c where c.user_id = ${col('id')})`,
      dir: 'desc',
      reads: ['comment'],
    },
  },
});
// Not in select: a computed field is a declared CustomSql column.
void client.user.findMany({
  // @ts-expect-error no raw select
  select: { $sql: { total: (_col: unknown, sql: unknown) => sql } },
});

// Order expressions carry a direction; cursor mode has no `$sql` key.
void client.user.findMany({
  orderBy: {
    $sql: { expr: (col, sql) => sql`char_length(${col('name')})`, dir: 'desc' },
    id: 'asc',
  },
  pageSize: 10,
});
void client.user.findMany({
  orderBy: {
    $sql: [{ expr: (_col, sql) => sql`random()`, dir: 'asc', nulls: 'last' }],
  },
});
// Reported at the argument since B223 let the offset arm admit `take`.
// @ts-expect-error the keyset needs real columns
void client.user.findMany({
  cursor: { id: 1 },
  take: 10,
  orderBy: { $sql: { expr: (_col, sql) => sql`random()`, dir: 'asc' } },
});

// $raw: a source plus the findMany-shaped options; typed like findMany.
const _rawAll = client.user.$raw((sql) => sql`select * from users`);
type _raw1 = Expect<Eq<Awaited<typeof _rawAll>, Result<User>[]>>;
const _rawSel = client.user.$raw((sql) => sql`select * from users`, {
  select: { id: true, Articles: { select: { id: true } } },
  where: { $sql: (col, sql) => sql`${col('name')} is not null` },
  orderBy: { id: 'asc' },
  pageSize: 5,
});
type _raw2 = Expect<
  Eq<
    Awaited<typeof _rawSel>[number],
    { id: number; Articles: { id: number }[] }
  >
>;
void client.user.$raw((sql) => sql`select * from users`, {
  // @ts-expect-error raw sources do not subscribe
  subscribe: true,
});
void client.user.$raw((sql) => sql`select * from users`, {
  // @ts-expect-error no cursor mode on a raw source
  cursor: { id: 1 },
});
// Readonly clients (views) carry $raw as well.
void client.articleStats.$raw((sql) => sql`select * from article_stats`);

// ---------------- Streaming reads (specs/streaming-reads.md) ----------------

// `stream` discriminates findMany's return type first: an async iterable of
// the array form's rows, with toSQL(). The knobs that bound a result and
// `subscribe` are never-blocked beside it.
const _st1 = client.user.findMany({ stream: true });
type _st1 = Expect<Eq<typeof _st1, RowStream<Result<User>>>>;
const _st2 = client.user.findMany({
  stream: { chunk: 50 },
  select: { id: true, Articles: { select: { slug: true } } },
  where: { name: { startsWith: 'a' } },
  orderBy: { id: 'asc' },
});
type _st2 = Expect<
  Eq<typeof _st2, RowStream<{ id: number; Articles: { slug: string }[] }>>
>;
type _st3 = Expect<
  Eq<
    ReturnType<typeof _st2.toSQL>,
    { text: string; params: readonly unknown[] }
  >
>;
// The soft-delete flags and pruning ride along as in the array form.
void client.article.findMany({ stream: true, withDeleted: true });
async function _streamConsumer() {
  for await (const row of _st2) row.Articles[0].slug;
}
void _streamConsumer;
// @ts-expect-error a stream is not live (one line: see B229 above)
void client.user.findMany({ stream: true, subscribe: true });
// @ts-expect-error a stream is not a page
void client.user.findMany({ stream: true, page: 2, pageSize: 10 });
// @ts-expect-error no keyset on a stream
void client.user.findMany({
  stream: true,
  cursor: { id: 1 },
  take: 10,
  orderBy: { id: 'asc' },
});
// @ts-expect-error findMany only
void client.user.findOne({ where: { id: 1 }, stream: true });
// A raw source streams too (B95): the same rows as its array form, and the
// same never-blocks — no page beside a stream, no live form at all.
const _st5 = client.user.$raw((sql) => sql`select * from users`, {
  stream: { chunk: 500 },
  select: { id: true },
  orderBy: { id: 'asc' },
});
type _st5 = Expect<Eq<typeof _st5, RowStream<{ id: number }>>>;
type _st6 = Expect<
  Eq<
    ReturnType<
      typeof client.user.$raw<{ pageSize: 5 }>
    >,
    QueryPromise<Result<User>[]>
  >
>;
// @ts-expect-error a stream is not a page
void client.user.$raw((sql) => sql`select * from users`, {
  stream: true,
  pageSize: 10,
});
void client.user.$raw((sql) => sql`select * from users`, {
  stream: true,
  // @ts-expect-error raw sources do not subscribe
  subscribe: true,
});
void client.articleStats.$raw((sql) => sql`select * from article_stats`, {
  stream: true,
});
// Readonly clients (views) stream too; the array and live forms are unchanged.
void client.articleStats.findMany({ stream: true });
type _st4 = Expect<
  Eq<
    ReturnType<typeof client.user.findMany<{ page: 1 }>>,
    QueryPromise<Result<User>[]>
  >
>;

// ---------------- Full-text search (specs/full-text-search.md) --------------
// (`Video` is aliased in the unique-columns section above.)

// A search column classifies as a scalar key (so it never enters the relation
// machinery)…
type _ft1 = Expect<Eq<Has<'search', Pick<Video, ScalarKey<Video>>>, true>>;
// …but is filter/order-only: absent from default reads and payloads.
type _ft2 = Expect<Eq<Has<'search', Result<Article>>, false>>;
type _ft3 = Expect<Eq<Writable<'search', CreatePayload<Article>>, false>>;
type _ft4 = Expect<Eq<Writable<'search', UpdatePayload<Video>>, false>>;

// The one query flavor: websearch semantics, with the house closers.
void client.video.findMany({
  where: { search: { query: 'sailing -boats' } },
});
void client.video.findMany({
  where: {
    search: {
      query: '"exact phrase"',
      NOT: { query: 'spam' },
      OR: [{ query: 'a' }, { isNull: true }],
    },
  },
});

// i18n interaction: on a translated model the search is lang-scoped — the
// tsvector rides the shadow table per translation row.
void client.article.findMany({
  lang: 'bn',
  where: { search: { query: 'নৌকা' } },
});

// Rank ordering repeats its query at the column key (the distanceFrom
// template); plain asc/desc is a serialization-order trap, typed away.
void client.video.findMany({
  where: { search: { query: 'sailing' } },
  orderBy: { search: { rank: 'sailing', dir: 'desc' } },
});
void client.video.findMany({
  // @ts-expect-error tsvector orders by rank only
  orderBy: { search: 'asc' },
});

// Never selected, never omitted, never written, never aggregated.
void client.video.findOne({
  select: {
    title: true,
    // @ts-expect-error search columns are filter/order-only
    search: true,
  },
});
void client.video.findOne({
  omit: {
    // @ts-expect-error search is never in a result — a dead knob, rejected
    search: true,
  },
});
const _ftBadCreate: CreatePayload<Video> = {
  authorId: 1,
  title: 't',
  url: 'u',
  meta: { description: '', keywords: [] },
  // @ts-expect-error search columns are DB-generated
  search: 'x',
};
void client.video.aggregate({
  _min: {
    // @ts-expect-error no min over a search column
    search: true,
  },
});

// No string-operator leak; query is text.
void client.video.findMany({
  where: {
    search: {
      // @ts-expect-error tsvector speaks query, not contains
      contains: 'sail',
    },
  },
});
void client.video.findMany({
  where: {
    search: {
      // @ts-expect-error query is text
      query: 5,
    },
  },
});

// Declaration site: source keys are compile-checked against the model —
// string/Json-valued columns only — and weights are A–D.
interface TsProbeModel {
  id: number;
  title: string;
}
// @ts-expect-error 'nope' is not a source key
type _ftBadSource = TsVector<TsProbeModel, { nope: 'A' }>;
// @ts-expect-error id is numeric — not a text/jsonb source
type _ftBadSourceType = TsVector<TsProbeModel, { id: 'A' }>;
// @ts-expect-error 'Z' is not a weight
type _ftBadWeight = TsVector<TsProbeModel, { title: 'Z' }>;

// ---------------- Custom columns (specs/custom-columns.md) ------------------

declare const gHere: GeoShape<'Point'>;

// Argless Custom keeps its `true` spelling; args-bearing flavors take their
// args at the select site — `true` alone can't skip a required parameter.
void client.user.findOne({ select: { totalFBFriends: true } });
void client.user.findOne({
  select: { id: true, mutualFriends: { args: { withUserId: 7 } } },
});
void client.place.findOne({
  select: { id: true, distance: { args: { from: gHere } } },
});
void client.user.findOne({
  select: {
    // @ts-expect-error mutualFriends requires args
    mutualFriends: true,
  },
});
void client.user.findOne({
  select: {
    // @ts-expect-error totalFBFriends is argless
    totalFBFriends: { args: { withUserId: 1 } },
  },
});
void client.place.findOne({
  select: {
    // @ts-expect-error args shape mismatch
    distance: { args: { from: 5 } },
  },
});

// Selected custom columns type as their carrier; both flavors stay out of
// default reads, payloads, omit, and the aggregate pickers.
type _cc1 = Expect<
  Eq<
    Result<
      User,
      { mutualFriends: { args: { withUserId: number } }; email: true }
    >['mutualFriends'],
    number
  >
>;
type _cc2 = Expect<Eq<Has<'mutualFriends', Result<User>>, false>>;
type _cc3 = Expect<Eq<Has<'distance', Result<Place>>, false>>;
type _cc4 = Expect<Eq<Writable<'distance', CreatePayload<Place>>, false>>;
type _cc5 = Expect<Eq<Writable<'mutualFriends', UpdatePayload<User>>, false>>;
void client.user.findOne({
  omit: {
    // @ts-expect-error dead knob — custom columns aren't in default reads
    totalFBFriends: true,
  },
});
void client.place.aggregate({
  _min: {
    // @ts-expect-error an args-bearing expression has nowhere to take its args
    distance: true,
  },
});

// App-resolver columns never reach SQL: no where, no orderBy.
void client.user.findMany({
  where: {
    // @ts-expect-error resolver output does not exist in SQL
    totalFBFriends: { gt: 5 },
  },
});
void client.user.findMany({
  // @ts-expect-error app-resolver columns don't exist in SQL — no ordering
  orderBy: { totalFBFriends: 'desc' },
});

// CustomSql expressions get the full surface: filter through the value
// type's operator set and order at the column key — args required at every
// site.
void client.place.findMany({
  where: { distance: { args: { from: gHere }, lt: 5000, gte: 100 } },
  orderBy: { distance: { args: { from: gHere }, dir: 'asc' } },
});
void client.place.findMany({
  where: {
    // @ts-expect-error args are required on an args-bearing CustomSql
    distance: { lt: 5000 },
  },
});
void client.place.findMany({
  // @ts-expect-error args are required at the orderBy site too
  orderBy: { distance: 'asc' },
});
const _ccBadOp: Where<Place> = {
  distance: {
    args: { from: gHere },
    // @ts-expect-error number operators only — the value type is number
    contains: 'x',
  },
};

// The batched resolver contract: rows in / values out, positionally aligned.
// deps are Select-shaped (relations included); rows are typed from deps and
// always carry the PK row (the runtime fetches it for row identity).
const ccMutualFriends: CustomResolver<
  User,
  number,
  { withUserId: number },
  { Friends: { select: { id: true } } }
> = {
  deps: { Friends: { select: { id: true } } },
  resolve: (rows, args) => {
    const _uid: number = args.withUserId;
    return rows.map((r) => {
      const _pk: number = r.id; // PK row always present
      const friendIds: number[] = r.Friends.map((f) => f.id);
      // @ts-expect-error deps didn't select email
      r.email;
      return friendIds.length;
    });
  },
};
const ccTotalFBFriends: CustomResolver<User, number> = {
  // argless: the args parameter is simply omitted; no deps ⇒ default rows
  resolve: (rows) => rows.map((r) => r.email.length),
};
const _ccBadValue: CustomResolver<User, number> = {
  // @ts-expect-error resolver must return the column's value type
  resolve: (rows) => rows.map(() => 'nope'),
};

// SQL expressions are client config: an args-typed fragment builder.
const ccDistance: CustomSqlResolver<{ from: GeoShape }> = {
  sql: (sql, args) => sql`ST_Distance(location, ${JSON.stringify(args.from)})`,
};
// Argless CustomSql: the args parameter is simply omitted, like the argless
// CustomResolver above.
const ccNameLength: CustomSqlResolver = {
  sql: (sql) => sql`char_length(name)`,
};
const _ccPlainString: CustomSqlResolver = {
  // @ts-expect-error the expression is a fragment, not a string (B161)
  sql: () => 'char_length(name)',
};

// The registry: only models with custom columns appear, every declared
// column must be configured, and deps-precise resolvers assign (the PK-row
// bivariance seam).
const ccConfig: CustomConfig<Models> = {
  user: {
    resolvers: {
      totalFBFriends: ccTotalFBFriends,
      mutualFriends: ccMutualFriends,
    },
  },
  place: { expressions: { distance: ccDistance, nameLength: ccNameLength } },
};
void ccConfig;
const _ccMissing: CustomConfig<Models> = {
  // @ts-expect-error mutualFriends resolver is missing
  user: { resolvers: { totalFBFriends: ccTotalFBFriends } },
  place: { expressions: { distance: ccDistance, nameLength: ccNameLength } },
};
// A CustomSql expression that reads other tables names them by model key
// (B90), typed against the registry: a table name is not a model key.
const _ccReads: CustomConfig<Models>['place']['expressions']['nameLength'] = {
  sql: (sql) => sql`(select count(*)::int from comments)`,
  reads: ['comment', 'user'],
};
const _ccReadsBad: CustomConfig<Models>['place']['expressions']['nameLength'] =
  {
    sql: (sql) => sql`(select count(*)::int from comments)`,
    // @ts-expect-error `comments` is the table; reads takes the model key
    reads: ['comments'],
  };
// A resolver annotated without the registry's keys cannot name reads — its
// `Keys` is `never` — which is what keeps it assignable to every registry.
const _ccReadsUnkeyed: CustomSqlResolver = {
  sql: (sql) => sql`0`,
  // @ts-expect-error no keys to name without the registry
  reads: ['comment'],
};
// `col` (B93): the registry types it to the model's SQL columns — the same
// props `$sql`'s helper offers — so an expression can qualify its own row
// inside a subquery. Custom and CustomSql props are not columns.
const _ccCol: CustomConfig<Models>['place']['expressions']['distance'] = {
  sql: (sql, args, col) =>
    sql`ST_Distance(${col('location')}, ${JSON.stringify(args.from)})`,
};
const _ccColArgless: CustomConfig<
  Models
>['place']['expressions']['nameLength'] = {
  sql: (sql, _args, col) =>
    sql`(select count(*)::int from comments c where c.id = ${col('id')})`,
  reads: ['comment'],
};
const _ccColUnknown: CustomConfig<
  Models
>['place']['expressions']['nameLength'] = {
  // @ts-expect-error not a column of place
  sql: (sql, _args, col) => sql`${col('title')}`,
};
const _ccColCustomSql: CustomConfig<
  Models
>['place']['expressions']['nameLength'] = {
  // @ts-expect-error a CustomSql prop needs its args: not a col() prop
  sql: (sql, _args, col) => sql`${col('distance')}`,
};
// Unannotated, `col` has no props (its `Props` defaults to `never`, like
// `Keys`) — and the resolver still assigns to the registry (ccConfig above).
const _ccColUnkeyed: CustomSqlResolver = {
  // @ts-expect-error no props to name without the registry
  sql: (sql, _args, col) => sql`${col('name')}`,
};
const _ccColProps: CustomSqlResolver<never, never, 'name'> = {
  sql: (sql, _args, col) => sql`char_length(${col('name')})`,
};
const _ccColAssigns: CustomConfig<Models>['place']['expressions'][
  'nameLength'
] = _ccColProps;
// `pure: true` (B96): the args arrive as bound parameters — interpolated,
// never computed from — and the compile is cached. The default spelling
// (above) keeps the raw values.
const _ccPure: CustomConfig<Models>['place']['expressions']['distance'] = {
  pure: true,
  sql: (sql, args, col) =>
    sql`ST_Distance(${col('location')}, ST_GeomFromGeoJSON(${args.from}))`,
};
type _ccPureArgs = Expect<
  Eq<
    Parameters<
      Extract<CustomSqlResolver<{ from: GeoShape }>, { pure: true }>['sql']
    >[1],
    BoundArgs<{ from: GeoShape }>
  >
>;
type _ccBound = Expect<
  Eq<BoundArgs<{ from: GeoShape; at?: Date }>['from'], Fragment>
>;
const _ccPureArg: CustomSqlResolver<{ from: GeoShape }> = {
  pure: true,
  // @ts-expect-error a bound arg is a parameter, not the value
  sql: (sql, args) => sql`${JSON.stringify(args.from.coordinates)}`,
};
const _ccPureConfig: CustomConfig<Models> = {
  user: {
    resolvers: {
      totalFBFriends: ccTotalFBFriends,
      mutualFriends: ccMutualFriends,
    },
  },
  place: {
    expressions: {
      distance: { pure: true, sql: (sql, args) => sql`${args.from}::text` },
      nameLength: { pure: true, sql: (sql) => sql`char_length(name)` },
    },
  },
};
const _ccPureBad: CustomSqlResolver = {
  // @ts-expect-error pure takes a boolean
  pure: 'yes',
  sql: (sql) => sql`0`,
};
const _ccNoCustoms: CustomConfig<Models> = {
  user: {
    resolvers: {
      totalFBFriends: ccTotalFBFriends,
      mutualFriends: ccMutualFriends,
    },
  },
  place: { expressions: { distance: ccDistance, nameLength: ccNameLength } },
  // @ts-expect-error booking has no custom columns
  booking: {},
};

// deps are Select-shaped minus the model's own app-resolver columns —
// resolver-on-resolver is not a dependency a runtime can order. (Literal
// freshness applies here: deps is written inline in config.)
const _ccBadDeps: CustomConfig<Models>['user']['resolvers']['totalFBFriends'] =
  {
    // @ts-expect-error deps cannot select another app-resolver column
    deps: { mutualFriends: { args: { withUserId: 1 } } },
    resolve: (rows) => rows.map(() => 0),
  };

// Computed/derived columns are untranslatable (the i18n derivation skips
// them): neither a search column nor a custom column can be picked as a
// translated key.
type _ccUntrans1 = Expect<
  Eq<Has<'search', Pick<Article, TranslatableKey<Article>>>, false>
>;
type _ccUntrans2 = Expect<
  Eq<Has<'distance', Pick<Place, TranslatableKey<Place>>>, false>
>;
type _ccUntrans3 = Expect<
  Eq<Has<'totalFBFriends', Pick<User, TranslatableKey<User>>>, false>
>;

// ---------------- Audit 2026-07 — B-1: nullable to-one keeps `| null` ------

// A nullable to-one relation (`HasOne<Nullable<Ref>>`) must resolve to
// `Ref | null` in results — the row can be absent at runtime. ResolveRelation
// used to strip the null via NonNullable and never re-add it, on both the
// include and select paths.
type _b1IncProfile = Result<
  User,
  undefined,
  undefined,
  { Profile: true }
>['Profile'];
type _b1a = Expect<Eq<null extends _b1IncProfile ? true : false, true>>;

type _b1SelProfile = Result<User, { Profile: true }>['Profile'];
type _b1b = Expect<Eq<null extends _b1SelProfile ? true : false, true>>;

// The nested-query recursion (SubResult) keeps it too.
type _b1Nested = Result<
  User,
  undefined,
  undefined,
  { Profile: { select: { bio: true } } }
>['Profile'];
type _b1c = Expect<Eq<_b1Nested, { bio: string | null } | null>>;

// Non-nullable to-one (BelongsTo<User>) gains no spurious null, and list
// relations stay plain arrays.
type _b1IncUser = Result<
  ProfileM,
  undefined,
  undefined,
  { User: true }
>['User'];
type _b1d = Expect<Eq<null extends _b1IncUser ? true : false, false>>;

type _b1Articles = Result<
  User,
  undefined,
  undefined,
  { Articles: true }
>['Articles'];
type _b1e = Expect<Eq<null extends _b1Articles ? true : false, false>>;
type _b1f = Expect<Eq<_b1Articles extends unknown[] ? true : false, true>>;

// ---------------- Audit 2026-07 — B-2: length/JSON-number take plain number

// StringOperators.length, ScalarListOperators.length, and JsonFilter's
// 'number' branch used to demand the branded `Numeric<number>` (only ever
// produced by the `Numeric<>` tagger) in value position, so every natural
// spelling failed. WhereCondition's own numeric branch (inputs.ts) has always
// used plain `number` — these three now match it.
void client.user.findMany({ where: { name: { length: { gt: 3 } } } });
void client.user.findMany({ where: { tags: { length: { gt: 3 } } } });

type CountedSettings = { count: number };
const _b2j1: JsonOperators<CountedSettings> = {
  as: 'object',
  where: { filter: { key: 'count', condition: { gt: 3 } } },
};
const _b2j2: JsonOperators<number[]> = {
  as: 'array',
  where: { length: { gt: 3 } },
};

// Neighboring case unaffected: length still rejects non-numeric values.
void client.user.findMany({
  where: {
    name: {
      length: {
        // @ts-expect-error B-2: length.gt stays numeric-only
        gt: 'x',
      },
    },
  },
});

// ---------------- Audit 2026-07 — B-3: nested to-many `set` is optional and UniqueWhere-shaped

// HasMany.set / HasManyThrough.set used to be *required*
// `UpdatePayload<PKeyPart<Ref>>[]` — admitting `{}` and numeric-op objects
// like `{ id: { increment: 5 } }` as "identifiers", and forcing every nested
// to-many update to spell `set` even for a pure disconnect/update/connect.
// Both branches now take `set?: UniqueWhere<Ref>[]`, matching the existing
// `connect.where` shape on the same relations — through relations carry no
// per-row `join` data in `set` either, consistent with `connect.where`.

// set is optional: a pure nested update/disconnect needs no `set`.
const _b3a: UpdatePayload<User> = {
  Articles: { update: { where: { id: 1 }, data: { title: 'x' } } },
};
const _b3b: UpdatePayload<User> = {
  Friends: { disconnect: { id: 5 } },
};

// set takes a real identity list, including the empty (disconnect-all) case.
const _b3c: UpdatePayload<User> = {
  Articles: { set: [{ id: 1 }, { id: 2 }] },
};
const _b3d: UpdatePayload<User> = {
  Articles: { set: [] },
};
const _b3e: UpdatePayload<User> = {
  Friends: { set: [{ id: 1 }, { id: 2 }] },
};

// Neighboring case unaffected: set entries reject non-identity shapes.
const _b3f: UpdatePayload<User> = {
  Articles: {
    set: [
      // @ts-expect-error B-3: set entries are UniqueWhere<Ref>, not {}
      {},
    ],
  },
};
const _b3g: UpdatePayload<User> = {
  Articles: {
    set: [
      {
        // @ts-expect-error B-3: id is a plain unique value, not a numeric-op object
        id: { increment: 5 },
      },
    ],
  },
};

// ---------------- Audit 2026-07 — B-4: HasManyThrough nested `create` (in update) takes CreatePayload

// The `create` op under a HasManyThrough relation's UpdatePayload branch
// used to type `data[].relation`/`data[].join` as UpdatePayload, so required
// non-auto columns (User.name/email) were optional — a "create" missing NOT
// NULL columns compiled. Both now take CreatePayload, matching the sibling
// `connect.create` branch on the same relation.

// accepted: a full CreatePayload (name/email present) compiles.
const _b4a: UpdatePayload<User> = {
  Friends: { create: { data: [{ relation: userPayload }] } },
};

// rejected: name/email omitted must fail under create semantics.
const _b4b: UpdatePayload<User> = {
  Friends: {
    create: {
      data: [{
        // @ts-expect-error B-4: relation is CreatePayload — name/email are required
        relation: { tags: [], settings: { theme: 't', notifications: true } },
      }],
    },
  },
};

// neighboring case unaffected: the sibling `update` op's data.relation stays
// UpdatePayload (partial), and its own nested `create` stays CreatePayload.
const _b4c: UpdatePayload<User> = {
  Friends: {
    update: {
      where: { id: 1 },
      data: { relation: { name: 'renamed' } },
      create: [userPayload],
    },
  },
};

// ---------------- Audit 2026-07 — B-5: nullable Json/ScalarList orderBy

// No model has a nullable Json/ScalarList column, so the bug needs a
// synthetic probe shape to exercise `OrderByScalar` directly.
interface B5Probe {
  id: number;
  jsonCol: Json<{ a: string }>;
  jsonColNullable: Nullable<Json<{ a: string }>>;
  listCol: ScalarList<string>;
  listColNullable: Nullable<ScalarList<string>>;
}
type B5Order = OrderByScalar<B5Probe>;

// non-nullable Json: path ordering compiles, plain asc is rejected (unaffected sibling).
const _b5a: B5Order = { jsonCol: { path: '.a', dir: 'asc' } };
const _b5b: B5Order = {
  // @ts-expect-error B-5: non-nullable Json column orders by path, not plain asc
  jsonCol: 'asc',
};

// nullable Json: was inverted (path rejected, plain asc accepted) — now fixed.
const _b5c: B5Order = { jsonColNullable: { path: '.a', dir: 'asc' } };
const _b5d: B5Order = {
  // @ts-expect-error B-5: nullable Json column must order by path too, not plain asc
  jsonColNullable: 'asc',
};

// ScalarList: non-nullable and nullable both order by plain asc (latent gap,
// previously masked because the buggy branch and the default fallback both
// resolved to `SortDir | SortInput`; now resolved for the right reason).
const _b5e: B5Order = { listCol: 'asc' };
const _b5f: B5Order = { listColNullable: 'asc' };
const _b5g: B5Order = {
  // @ts-expect-error B-5: a ScalarList column is not a Json column — no path shape
  listColNullable: { path: '.a', dir: 'asc' },
};

// ---------------- Audit 2026-07 — B-6: dead knobs rejected, not ignored ----

// (a) pruning is bulk-only (specs/mutations.md): the singular mutation forms
// tombstone `pruned`, and the never-block fires even through generic
// inference (no freshness needed).
void client.user.update({
  where: { id: 1 },
  data: { name: 'x' },
  // @ts-expect-error B-6: pruned is bulk-only — tombstoned on singular update
  pruned: true,
});
void client.user.delete({
  where: { id: 1 },
  // @ts-expect-error B-6: pruned is bulk-only — tombstoned on singular delete
  pruned: true,
});
void client.user.upsert({
  where: { id: 1 },
  update: {},
  create: userPayload,
  // @ts-expect-error B-6: pruned is bulk-only — tombstoned on singular upsert
  pruned: true,
});
// the bulk forms on the partitioned model keep the flag (with the pruned
// where shape).
void client.pageView.updateMany({
  where: { occurredAt: { gt: new Date() } },
  data: { path: '/x' },
  pruned: true,
});
void client.pageView.deleteMany({
  where: { occurredAt: { gt: new Date() } },
  pruned: true,
});

// (b) restore addresses soft-deleted rows only — the visibility flags are
// meaningless there and tombstoned on both verbs; singular restore
// tombstones `pruned` like the other singular forms (restoreMany keeps
// PartitionPruning, being a bulk form).
void client.article.restore({
  where: { id: 1 },
  // @ts-expect-error B-6: restore sees deleted rows only — withDeleted tombstoned
  withDeleted: true,
});
void client.article.restore({
  where: { id: 1 },
  // @ts-expect-error B-6: onlyDeleted tombstoned on restore
  onlyDeleted: true,
});
void client.article.restore({
  where: { id: 1 },
  // @ts-expect-error B-6: pruned tombstoned on singular restore
  pruned: true,
});
void client.article.restoreMany({
  where: {},
  // @ts-expect-error B-6: withDeleted tombstoned on restoreMany too
  withDeleted: true,
});

// (c) restore gained the real i18n surface (was a silent dead knob): lang is
// the configured union on translated models, never-blocked otherwise.
void i18nClient.article.restore({
  where: { id: 1 },
  lang: 'bn',
  select: { id: true, title: true },
});
void i18nClient.article.restoreMany({ where: {}, lang: 'es' });
void i18nClient.article.restore({
  where: { id: 1 },
  // @ts-expect-error B-6: fr is not in the configured lang union
  lang: 'fr',
});
const _b6a: RestoreQuery<Article> = {
  where: { id: 1 },
  // @ts-expect-error B-6: lang is never-blocked without an i18n registration
  lang: 'en',
};
const _b6b: RestoreManyQuery<Article> = {
  where: {},
  // @ts-expect-error B-6: same never-block on restoreMany
  lang: 'en',
};

// (d) subscribe is top-level only: the nested to-many embed tombstones the
// knob it used to inherit from FindOneQuery.
void client.user.findOne({
  where: { id: 1 },
  include: {
    Articles: {
      // @ts-expect-error B-6: subscribe is top-level only — tombstoned on nested reads
      subscribe: true,
    },
  },
});
void client.user.findOne({
  where: { id: 1 },
  select: {
    Articles: {
      // @ts-expect-error B-6: same tombstone through the select path
      subscribe: true,
    },
  },
});
// top-level subscribe and the rest of the nested read surface are unaffected.
void client.user.findOne({ where: { id: 1 }, subscribe: true });
void client.user.findOne({
  where: { id: 1 },
  include: { Articles: { page: 1, pageSize: 10, withDeleted: true } },
});

// (e) distinct takes real SQL columns only — filter-only (TsVector) and
// app/expression-resolved (Custom/CustomSql) keys are excluded.
void client.user.findMany({ distinct: ['name', 'email'] });
void client.article.findMany({
  // @ts-expect-error B-6: TsVector keys can't be DISTINCT'd
  distinct: ['search'],
});
void client.place.findMany({
  // @ts-expect-error B-6: CustomSql keys can't be DISTINCT'd
  distinct: ['distance'],
});
void client.user.findMany({
  // @ts-expect-error B-6: Custom (app-resolved) keys can't be DISTINCT'd
  distinct: ['totalFBFriends'],
});

// ---------------- Audit 2026-07 — B-7: smaller verified bugs ---------------

// (a) bare `Numeric` (the number | bigint default) used to fall through to
// the relation branch in WhereCondition; it now filters as a number.
interface B7Bare {
  id: PKey<Auto<Numeric<number>>>;
  n: Numeric;
}
const _b7a1: Where<B7Bare> = { n: { gt: 5 } };
const _b7a2: Where<B7Bare> = { n: 5n }; // shorthand, both widths
const _b7a3: Where<B7Bare> = {
  n: {
    // @ts-expect-error B-7: numeric operators take numbers, not strings
    gt: 'x',
  },
};

// (b) boolean columns get operators (identity + isNull — nullable booleans
// could not express IS NULL at all); the plain shorthand survives.
interface B7Flag {
  id: PKey<Auto<Numeric<number>>>;
  flag: Nullable<boolean>;
}
const _b7b1: Where<B7Flag> = { flag: { isNull: true } };
const _b7b2: Where<B7Flag> = { flag: { neq: true, OR: { eq: false } } };
const _b7b3: Where<B7Flag> = { flag: true };
const _b7b4: Where<B7Flag> = {
  flag: {
    // @ts-expect-error B-7: no string ops on a boolean column
    contains: 'x',
  },
};

// (c) the filtered relation `_count` entry carries the counted relation's
// DeletedFilter (specs/soft-delete.md); untagged relations tombstone it.
const _b7c1: Select<User> = {
  _count: { select: { Articles: { where: { slug: 's' }, onlyDeleted: true } } },
};
const _b7c2: Select<User> = {
  _count: {
    select: {
      Comments: {
        where: { content: 'x' },
        // @ts-expect-error B-7: Comment is not soft-deletable — flag tombstoned
        withDeleted: true,
      },
    },
  },
};

// (d) aggregate key selection: Decimal joined _avg/_sum (results keep the
// exact string carrier); UUID left _min/_max (Postgres has no min(uuid) —
// interval/time stay, Postgres defines min/max for both).
void client.payment.aggregate({
  _avg: { amount: true },
  _sum: { amount: true, fee: true },
  _min: { processingTime: true, settlesAt: true },
});
const _b7d1: AggregateQuery<Payment> = {
  _min: {
    // @ts-expect-error B-7: Postgres has no min(uuid)
    id: true,
  },
};
const _b7d2: AggregateQuery<Payment> = {
  _max: {
    // @ts-expect-error B-7: no max(uuid) either
    id: true,
  },
};
type B7Agg = AggregateResult<
  Payment,
  { _avg: { amount: true }; _sum: { amount: true; fee: true } }
>;
type _b7d3 = Expect<Eq<B7Agg['_avg']['amount'], string | null>>;
type _b7d4 = Expect<Eq<B7Agg['_sum']['amount'], string | null>>;
type _b7d5 = Expect<Eq<B7Agg['_sum']['fee'], bigint | null>>;
// having follows: Decimal avg/sum compare Decimal-style; uuid keys are out.
void client.payment.groupBy({
  by: ['status'],
  having: { _avg: { amount: { gt: '100.5' } }, _sum: { amount: { lt: 10 } } },
});
const _b7d6: GroupByQuery<Payment> = {
  by: ['status'],
  having: {
    _min: {
      // @ts-expect-error B-7: uuid keys are out of having _min/_max too
      id: { eq: 'x' },
    },
  },
};

// (e) BelongsTo nested update gained `connect` (with optional connect-or-
// create), mirroring CreatePayload; the direct field-update spelling stays.
void client.comment.update({
  where: { id: 1 },
  data: { Article: { connect: { where: { slug: 's' } } } },
});
void client.comment.update({
  where: { id: 1 },
  data: {
    Article: {
      connect: {
        where: { slug: 's' },
        create: {
          userId: 1,
          title: 't',
          slug: 's',
          content: 'c',
          tags: [],
          meta: { description: 'd', keywords: [] },
        },
      },
    },
  },
});
void client.article.update({
  where: { id: 1 },
  data: { User: { name: 'renamed' } }, // direct spelling unchanged
});
type CommentM = Models['comment']['withRelations'];
const _b7e1: UpdatePayload<CommentM> = {
  // @ts-expect-error B-7: connect.where must be a unique selector
  Article: { connect: { where: { title: 'x' } } },
};

// (f) groupBy aggregate orderBy pickers align with the aggregate field
// pickers: _min/_max order by any comparable (non-uuid) column, _count
// gains _all, _avg/_sum cover Decimal.
void client.article.groupBy({
  by: ['userId'],
  _max: { createdAt: true },
  orderBy: { _max: { createdAt: 'desc' } },
});
void client.article.groupBy({
  by: ['userId'],
  _count: true,
  orderBy: { _count: { _all: 'desc' } },
});
void client.payment.groupBy({
  by: ['status'],
  _avg: { amount: true },
  orderBy: { _avg: { amount: 'asc' } },
});
const _b7f1: GroupByQuery<Payment> = {
  by: ['status'],
  orderBy: {
    _min: {
      // @ts-expect-error B-7: uuid is not min/max-orderable either
      id: 'asc',
    },
  },
};

// (g) aggregate/groupBy `subscribe` is `?: true` like every other subscribe
// knob — `subscribe: false` was legal-but-dead.
void client.payment.aggregate({ _count: true, subscribe: true });
const _b7g1: AggregateQuery<Payment> = {
  _count: true,
  // @ts-expect-error B-7: subscribe is true-only — false was legal-but-dead
  subscribe: false,
};

// (h) top-level AND/OR (and JsonOperators' and having's) accept
// single-or-array, matching the field-level operator closers.
void client.user.findMany({
  where: { AND: { name: 'x' }, OR: [{ name: 'y' }] },
});
void client.user.findMany({
  where: {
    settings: { as: 'object', OR: { as: 'object' }, AND: [{ as: 'object' }] },
  },
});
void client.payment.groupBy({
  by: ['status'],
  having: { AND: { _count: { _all: { gt: 1 } } } },
});

// (i) HasOneThrough update connect.create is optional like every other
// connect's create. No model exercises the tag (§3 gap) — synthetic trio.
interface B7Acct {
  id: PKey<Numeric<number>>;
  iban: string;
  Owner: HasOneThrough<B7Owner, 'id', 'Acct', B7Link, 'ownerId'>;
}
interface B7Link {
  ownerId: PKey<FKey<Numeric<number>>>;
  acctId: PKey<FKey<Numeric<number>>>;
}
interface B7Owner {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  Acct: HasOneThrough<B7Acct, 'id', 'Owner', B7Link, 'acctId'>;
}
const _b7i1: UpdatePayload<B7Owner> = {
  Acct: { connect: { where: { id: 1 } } }, // create now optional
};
const _b7i2: UpdatePayload<B7Owner> = {
  Acct: {
    connect: { where: { id: 1 }, create: { relation: { id: 2, iban: 'x' } } },
  },
};
const _b7i3: UpdatePayload<B7Owner> = {
  // @ts-expect-error B-7: connect still requires `where`
  Acct: { connect: {} },
};

// ---------------- Audit 2026-07 — B-8: HasOneThrough plain `create` had no join slot

// Closing the §3 coverage gap (HasOneThrough had no real model anywhere)
// surfaced a new bug: unlike HasManyThrough's top-level `create` (data[].join)
// and HasOneThrough's own `connect.create` (join, fixed by B-7), HasOneThrough's
// plain top-level `create` had no `join` field at all — through-table data was
// simply unspellable outside connect.create. Fixed in both CreatePayload and
// UpdatePayload's HasOneThroughTag branches (inputs.ts): the flat
// `create?: Ref-shaped` became `create?: { relation; join? }`, matching both
// sibling shapes. Article.Editor/Assignment (models.ts) is the first model to
// exercise HasOneThrough at all.

const editorRelation = {
  name: 'e',
  email: 'e@b.c',
  tags: [] as string[],
  settings: { theme: 'dark', notifications: true },
};
const articleBase = {
  userId: 1,
  title: 't',
  slug: 's',
  content: 'c',
  tags: [] as string[],
  meta: { description: 'd', keywords: [] as string[] },
};

// Plain create now takes the relation/join wrapper; join stays optional.
void client.article.create({
  data: {
    ...articleBase,
    Editor: { create: { relation: editorRelation, join: { note: 'x' } } },
  },
});
void client.article.create({
  data: { ...articleBase, Editor: { create: { relation: editorRelation } } },
});
const _b8BadShape: CreatePayload<Article> = {
  ...articleBase,
  Editor: {
    // @ts-expect-error B-8: the old flat Ref-shaped create is gone
    create: editorRelation,
  },
};

// Same fix on the update side.
void client.article.update({
  where: { id: 1 },
  data: {
    Editor: { create: { relation: editorRelation, join: { note: 'y' } } },
  },
});
const _b8BadJoinKey: UpdatePayload<Article> = {
  Editor: {
    create: {
      relation: editorRelation,
      // @ts-expect-error B-8: editorId is the omitted FK, not a spellable join field
      join: { editorId: 5 },
    },
  },
};

// connect.create (already fixed by B-7) and the HasManyThrough sibling
// (Friends) are unaffected by this fix.
void client.article.create({
  data: {
    ...articleBase,
    Editor: {
      connect: {
        where: { id: 1 },
        create: { relation: editorRelation, join: { note: 'z' } },
      },
    },
  },
});
void client.user.create({
  data: {
    ...userPayload,
    Friends: { create: { data: [{ relation: userPayload }] } },
  },
});

// ---------------- Audit 2026-07 — Coverage: HasOneThrough read paths (§3) --

// Unwrap collapses HasOneThroughTag to Ref like any to-one relation (core.ts)
// — read paths need no special-casing; the write-side gap this pass surfaced
// is B-8 above.

// Nullable Ref (Nullable<User>, like User.Profile's HasOne) generalizes B-1's
// fix: include/select keep `| null` on a relation reached through a join
// table, not just through a direct FK.
type ArticleWithEditor = Result<
  Article,
  undefined,
  undefined,
  { Editor: true }
>['Editor'];
type _cvHot1 = Expect<Eq<null extends ArticleWithEditor ? true : false, true>>;
type _cvHot2 = Expect<
  Eq<Has<'totalFBFriends', NonNullable<ArticleWithEditor>>, false>
>;

type ArticleSelectEditor = Result<
  Article,
  { Editor: { select: { name: true } } }
>['Editor'];
type _cvHot3 = Expect<
  Eq<ArticleSelectEditor, { name: string } | null>
>;

// Ordinary to-one read surface: select/include/where/orderBy all just work.
void client.article.findOne({ include: { Editor: true } });
void client.article.findOne({
  select: { id: true, Editor: { select: { name: true } } },
});
void client.article.findMany({ where: { Editor: { name: 'e' } } });
void client.article.findMany({ where: { Editor: null } }); // no assignment yet
void client.article.findMany({ orderBy: { Editor: { name: 'asc' } } });

// ---------------- Audit 2026-07 — Coverage: Int8Range / TsRange (§3) -------

// 2 of 6 range flavors with no model or test before this pass —
// Booking.ticketBlock/localWindow (models.ts) closes it. Int8Range is the
// only bigint-element range; TsRange shares Date's element/filter convention
// with TstzRange/DateRange but hadn't itself gone through the RangeTag/
// WhereCondition match.
type _cvRg1 = Expect<Eq<Unwrap<Booking['ticketBlock']>, RangeValue<bigint>>>;
type _cvRg2 = Expect<Eq<Unwrap<Booking['localWindow']>, RangeValue<Date>>>;

void client.booking.findMany({
  where: {
    ticketBlock: {
      overlaps: { lower: 1000n, upper: 2000n },
      containsElement: 1500n,
    },
    localWindow: { contains: { lower: new Date(), upper: new Date() } },
  },
});
void client.booking.findMany({
  where: {
    ticketBlock: {
      // @ts-expect-error int8range bounds are bigint, not number
      containsElement: 5,
    },
  },
});
void client.booking.aggregate({
  _min: {
    // @ts-expect-error no min over a range column (object carrier, excluded automatically)
    ticketBlock: true,
  },
});

// ---------------- Audit 2026-07 — Coverage: args-less CustomSql (§3) -------

// The only CustomSql column (Place.distance) was args-bearing —
// Place.nameLength (models.ts) is the first argless instance.

void client.place.findOne({ select: { id: true, nameLength: true } });
void client.place.findOne({
  select: {
    // @ts-expect-error argless CustomSql rejects an args object, like Custom
    nameLength: { args: {} },
  },
});
void client.place.findMany({ where: { nameLength: { gt: 3 } } });
// B341: an argless CustomSql takes the plain-value shorthand, like a column.
void client.place.findMany({ where: { nameLength: 3 } });
void client.place.findMany({
  where: {
    // @ts-expect-error the shorthand is the carrier's value — number here
    nameLength: 'x',
  },
});
void client.place.findMany({
  where: {
    // @ts-expect-error an args-bearing expression keeps the operator object
    distance: 5000,
  },
});
const _cvCsBadArgs: Where<Place> = {
  // @ts-expect-error argless CustomSql's filter has no args key either
  nameLength: { args: {}, gt: 3 },
};
// Plain SortDir, unlike args-bearing distance's `{ args, dir }`.
void client.place.findMany({ orderBy: { nameLength: 'asc' } });
type _cvCs1 = Expect<Eq<Has<'nameLength', Result<Place>>, false>>;
type _cvCs2 = Expect<Eq<Writable<'nameLength', CreatePayload<Place>>, false>>;
// B349: an argless numeric CustomSql aggregates like a column of its carrier.
void client.place.aggregate({ _min: { nameLength: true } });

// ---------------- Audit 2026-07 — §4 point 3: polymorphic BelongsTo --------
// discriminator (fixed). `Revision.Record` (models.ts) now carries a
// DiscKey/DiscMap pair ('entity' / {Article,Video,Comment}); `Result`
// (results.ts) rebuilds a *fetched* row as a genuine discriminated union, so
// narrowing on `entity` narrows `Record` the ordinary TypeScript way —
// closing "no discriminator contract" for reads (specs/polymorphic-relations.md). Query-authoring (select/include/where/
// create) still only reaches the common Article∩Video∩Comment keys through
// Record — there's no row yet to narrow against when a query is authored,
// so that collapse is unchanged and intentional, not a regression.

type RevisionRecordRow = Result<
  Revision,
  undefined,
  undefined,
  { Record: true }
>;
declare const revRow: RevisionRecordRow;

if (revRow.entity === 'Article') {
  // @ts-expect-error B332: Article is soft-deletable — a deleted one is null
  revRow.Record.slug;
  if (revRow.Record !== null) {
    revRow.Record.slug;
    revRow.Record.id;
    // Article also declares `content` (its i18n-virtual column) — not a
    // cross-variant leak, so no @ts-expect-error belongs here.
    revRow.Record.content;
    // @ts-expect-error narrowed to Article — Video's field isn't visible
    revRow.Record.url;
  }
}
if (revRow.entity === 'Video') {
  revRow.Record.url;
  // @ts-expect-error narrowed to Video — Article's field isn't visible
  revRow.Record.slug;
}
if (revRow.entity === 'Comment') {
  revRow.Record.content;
  // @ts-expect-error narrowed to Comment — Article's field isn't visible
  revRow.Record.slug;
}
// Unnarrowed access to a variant-specific field is still rejected — the row
// is a real discriminated union, not a widened "anything goes" object.
// @ts-expect-error unnarrowed — Record could be any of the three variants
revRow.Record.slug;

// A nested `select` still narrows correctly, and the row's other (common)
// fields are untouched by the correlation.
type RevisionRecordIdOnly = Result<
  Revision,
  undefined,
  undefined,
  { Record: { select: { id: true } } }
>;
declare const revIdRow: RevisionRecordIdOnly;
if (revIdRow.entity === 'Article') {
  revIdRow.Record?.id;
}
revIdRow.data;
revIdRow.createdAt;

// B134: a plain `text` discriminator (Rails' `taggable_type`, as `pull` emits
// it: `Unique<string, …>` from the compound unique) has no enum member to
// extract, so each arm reads the map key itself — not `never`.
interface B134Article {
  id: PKey<Auto<Numeric<number>>>;
  slug: string;
  Taggings: HasMany<B134Tagging, 'Taggable'>;
}
interface B134Video {
  id: PKey<Auto<Numeric<number>>>;
  url: string;
  Taggings: HasMany<B134Tagging, 'Taggable'>;
}
interface B134Tagging {
  id: PKey<Auto<Numeric<number>>>;
  taggableId: Unique<Numeric<number>, 'taggable'>;
  taggableType: Unique<string, 'taggable'>;
  Taggable: BelongsTo<
    B134Article | B134Video,
    'id',
    'Taggings',
    B134Tagging,
    'taggableId',
    'taggableType',
    { Article: B134Article; Video: B134Video }
  >;
}
declare const b134Row: Result<
  B134Tagging,
  undefined,
  undefined,
  { Taggable: true }
>;
type _b134a = Expect<Eq<typeof b134Row.taggableType, 'Article' | 'Video'>>;
if (b134Row.taggableType === 'Article') {
  b134Row.Taggable.slug;
  // @ts-expect-error narrowed to Article — Video's field isn't visible
  b134Row.Taggable.url;
}
if (b134Row.taggableType === 'Video') {
  b134Row.Taggable.url;
}
// The column keeps its `Unique` tag, so the compound unique still keys a
// `UniqueWhere` (the workaround of redeclaring a literal union dropped it).
type _b134b = Expect<
  Eq<
    Has<'taggableId', UniqueWhere<B134Tagging>>,
    true
  >
>;

// B337: the discriminator writes as it reads — one of the map's keys. A
// write of any string type-checked, and the row then read typed as a map
// key with `Taggable` non-null and `null` at runtime.
type _b337a = Expect<
  Eq<CreatePayload<B134Tagging>['taggableType'], 'Article' | 'Video'>
>;
declare const b337Create: (data: CreatePayload<B134Tagging>) => void;
b337Create({ taggableId: 1, taggableType: 'Video' });
// @ts-expect-error not a key of the discriminator map
b337Create({ taggableId: 1, taggableType: 'w91' });
declare const b337Update: (data: UpdatePayload<B134Tagging>) => void;
b337Update({ taggableType: 'Article' });
// @ts-expect-error not a key of the discriminator map
b337Update({ taggableType: 'Photo' });
// Still optional on update, and an update may still copy a column in.
b337Update({});
// An enum discriminator keeps its own members (every one is in the map).
type _b337b = Expect<
  Eq<
    NonNullable<CreatePayload<Revision>['entity']>,
    NonNullable<Result<Revision>['entity']>
  >
>;
declare const b337RevisionCreate: (data: CreatePayload<Revision>) => void;
// @ts-expect-error a bare string is no enum member
b337RevisionCreate({ entity: 'Video', data: { comment: 'c' } });

// No `include` at all: `Record` is still opt-in exactly as before — the
// discriminator correlation is a no-op when the relation wasn't fetched.
type RevisionDefaultRow = Result<Revision>;
declare const revDefaultRow: RevisionDefaultRow;
revDefaultRow.entity;
// @ts-expect-error relations are opt-in; no include means no Record
revDefaultRow.Record;

// Regression: an ordinary (non-polymorphic) BelongsTo is untouched by the
// opt-in — Article.User still resolves as a plain object, not a
// discriminated union (Article has no discriminated relation of its own).
type ArticleUserRow = Result<Article, undefined, undefined, { User: true }>;
declare const articleUserRow: ArticleUserRow;
articleUserRow.User.name;

// The residual: query-authoring over the polymorphic relation is still
// common-keys-only (deliberate, per specs/polymorphic-relations.md — not a
// regression, since there's no row yet at query-authoring time). Property
// access on a pre-typed value, not an object-literal assignment: excess-
// property freshness is lenient against a union target like `Include<...>
// ['Record']` (`true | ...`), so only a direct property-access check
// reliably exercises the rejection (same caveat as generic client calls).
type RevisionRecordInclude = Exclude<
  NonNullable<Include<Revision>['Record']>,
  boolean
>;
declare const _cvPolyInclude: RevisionRecordInclude;
if (_cvPolyInclude.select) {
  _cvPolyInclude.select.id;
  // @ts-expect-error still no row to narrow against at query-authoring time
  _cvPolyInclude.select.slug;
}

// ---------------- B105: the inverse side of a polymorphic BelongsTo --------
// `Article.Revisions` reaches only its arm, the revisions whose `entity` maps
// to Article (specs/polymorphic-relations.md "The inverse side"). A revision
// created through it takes the arm's discriminator: one value is cosmo's to
// write, so the key is gone; Comment's two ('Comment', 'legacy-note') are
// the caller's to choose, narrowed to the arm.

type RevisionMap = {
  Article: Article;
  Video: Video;
  Comment: CommentM;
  'legacy-note': CommentM;
};
type _arm1 = Expect<Eq<ArmValues<RevisionMap, Article>, 'Article'>>;
type _arm2 = Expect<
  Eq<ArmValues<RevisionMap, CommentM>, 'Comment' | 'legacy-note'>
>;
// The pinned limitation: two structurally identical arm models count as
// each other's arm — the type then requires the column, the safe direction.
type _arm3 = Expect<
  Eq<ArmValues<{ a: { x: 1 }; b: { x: 1 } }, { x: 1 }>, 'a' | 'b'>
>;

type ArticleRevisionCreate = NonNullable<
  NonNullable<CreatePayload<ClientModel<Models, 'article'>>['Revisions']>[
    'create'
  ]
>['data'][number];
type _arm4 = Expect<
  Eq<'entity' extends keyof ArticleRevisionCreate ? 1 : 0, 0>
>;
type CommentRevisionCreate = NonNullable<
  NonNullable<CreatePayload<ClientModel<Models, 'comment'>>['Revisions']>[
    'create'
  ]
>['data'][number];
type _arm5 = Expect<
  Eq<
    CommentRevisionCreate['entity'],
    Extract<RevisionEntity, 'Comment' | 'legacy-note'>
  >
>;
// The update payload's nested create and connect-or-create read the same.
type CommentRevisionConnect = NonNullable<
  NonNullable<
    NonNullable<UpdatePayload<ClientModel<Models, 'comment'>>['Revisions']>[
      'connect'
    ]
  >['create']
>[number];
type _arm6 = Expect<
  Eq<
    CommentRevisionConnect['entity'],
    Extract<RevisionEntity, 'Comment' | 'legacy-note'>
  >
>;

declare const legacyNote: Extract<RevisionEntity, 'legacy-note'>;
declare const videoEntity: Extract<RevisionEntity, 'Video'>;
void client.article.update({
  where: { id: 1 },
  data: { Revisions: { create: { data: [{ data: { comment: 'c' } }] } } },
});
void client.comment.update({
  where: { id: 1 },
  data: {
    Revisions: {
      create: { data: [{ entity: legacyNote, data: { comment: 'c' } }] },
    },
  },
});
void client.comment.update({
  where: { id: 1 },
  data: {
    Revisions: {
      create: {
        data: [{
          // @ts-expect-error outside Comment's arm
          entity: videoEntity,
          data: { comment: 'c' },
        }],
      },
    },
  },
});
void client.comment.update({
  where: { id: 1 },
  data: {
    Revisions: {
      // @ts-expect-error several arm values: the caller must choose one
      create: { data: [{ data: { comment: 'c' } }] },
    },
  },
});

// A nested owner is an `Omit` of its model, which no map value equals: the
// arm is not pinned there, and the column stays as the model declares it
// (the runtime still stamps and checks it).
type StiNote = {
  (table: never): 'public.sti_notes';
  id: PKey<Auto<Numeric<number>>>;
  kind: Enum<'author' | 'legacy' | 'reader'>;
  subjectId: Numeric<number>;
  Subject: BelongsTo<
    ArmAuthor | ArmReader,
    'id',
    'Notes',
    StiNote,
    'subjectId',
    'kind',
    { author: ArmAuthor; legacy: ArmAuthor; reader: ArmReader }
  >;
};
type ArmAuthor = {
  (table: never): 'public.arm_authors';
  id: PKey<Auto<Numeric<number>>>;
  pen: string;
  nick: string;
  Notes: HasMany<StiNote, 'Subject'>;
};
type ArmReader = {
  (table: never): 'public.arm_readers';
  id: PKey<Auto<Numeric<number>>>;
  Notes: HasMany<StiNote, 'Subject'>;
};
type ArmModels = {
  note: ModelEntry<StiNote>;
  author: ModelEntry<ArmAuthor>;
  reader: ModelEntry<ArmReader>;
};
type AuthorNote = NonNullable<
  NonNullable<CreatePayload<ClientModel<ArmModels, 'author'>>['Notes']>[
    'create'
  ]
>['data'][number];
type _arm7 = Expect<Eq<AuthorNote['kind'], 'author' | 'legacy'>>;
type NestedAuthorNote = NonNullable<
  NonNullable<
    CreatePayload<Omit<ClientModel<ArmModels, 'author'>, 'nick'>>['Notes']
  >['create']
>['data'][number];
type _arm8 = Expect<
  Eq<NestedAuthorNote['kind'], 'author' | 'legacy' | 'reader'>
>;
// A text discriminator takes the map's keys themselves.
type TextNote = {
  (table: never): 'public.text_notes';
  id: PKey<Auto<Numeric<number>>>;
  kind: string;
  subjectId: Numeric<number>;
  Subject: BelongsTo<
    TextAuthor,
    'id',
    'Notes',
    TextNote,
    'subjectId',
    'kind',
    { author: TextAuthor; poet: TextAuthor }
  >;
};
type TextAuthor = {
  (table: never): 'public.text_authors';
  id: PKey<Auto<Numeric<number>>>;
  Notes: HasMany<TextNote, 'Subject'>;
};
type TextNoteCreate = NonNullable<
  NonNullable<
    CreatePayload<
      ClientModel<
        { note: ModelEntry<TextNote>; author: ModelEntry<TextAuthor> },
        'author'
      >
    >['Notes']
  >['create']
>['data'][number];
type _arm10 = Expect<Eq<TextNoteCreate['kind'], 'author' | 'poet'>>;
type ReaderNote = NonNullable<
  NonNullable<CreatePayload<ClientModel<ArmModels, 'reader'>>['Notes']>[
    'create'
  ]
>['data'][number];
type _arm9 = Expect<Eq<'kind' extends keyof ReaderNote ? 1 : 0, 0>>;

// ---------------- Audit 2026-07 — §4 point 4: JsonUpdate's `patch` key ----
// A Json Shape that declares its own top-level `patch` key would collide
// with JsonUpdate's op-form discriminant (operators.ts) — rejected outright
// rather than left as a runtime guessing game (specs/mutation-payloads.md
// Edge cases).

// Rejected: `patch` as a top-level Shape key, regardless of arity or the
// value's type — `Json<T>` collapses the whole column type to `never`, so
// even a property that Shape genuinely declared is now unreachable. A bare
// alias to `never` doesn't error on its own; property access on a
// pre-typed value does (same maneuver as the query-authoring pin above).
declare const _jsonPatchKeyRejected: Json<{ patch: string[] }>;
// @ts-expect-error Shape's own `patch` key collides with JsonUpdate's op form
_jsonPatchKeyRejected.patch;

declare const _jsonPatchKeyRejectedMultiKey: Json<
  { patch: string; foo: number }
>;
// @ts-expect-error same rejection, multi-key Shape — `patch` alone is enough
_jsonPatchKeyRejectedMultiKey.foo;

// Unaffected sibling: an ordinary Shape with no `patch` key is untouched.
type _JsonNoPatchKeyFine = Json<{ theme: string; notifications: boolean }>;
declare const _jsonFine: _JsonNoPatchKeyFine;
_jsonFine.theme;
_jsonFine.notifications;

// ---------------- Audit 2026-07 — B-9: Strict exact-key query checking ----
// Generic inference applied excess-property freshness erratically: a bogus
// include key alone was flagged, the same key next to a valid one leaked,
// and top-level / select / embed-knob / mutation-data keys always leaked.
// Every client method now intersects its inferred Q with `Strict<Q, Shape>`
// (query.ts), so unknown keys fail structurally — for non-literal arguments
// too, which freshness never covered. The optional-query reads became
// no-arg + required-arg overload pairs (client.ts) because an optional
// `query?:` parameter made inference decompose union-typed arguments and
// collapse Q to the first constituent.

// Rejected: top-level unknown key.
void client.article.findOne({
  where: {},
  // @ts-expect-error B-9: bogus is not a FindOneQuery key
  bogus: 1,
});

// Rejected: unknown include key beside a valid one — the motivating leak
// (test.ts's former `Whatever: true` example).
void client.article.findOne({
  where: {},
  include: {
    User: true,
    // @ts-expect-error B-9: Whatever is not a relation of Article
    Whatever: true,
  },
});

// Rejected: unknown knob on a nested to-many embed.
void client.article.findOne({
  include: {
    Comments: {
      where: {},
      // @ts-expect-error B-9: bogus is not a nested-read knob
      bogus: true,
    },
  },
});

// Rejected: unknown select key beside a valid one.
void client.article.findOne({
  select: {
    id: true,
    // @ts-expect-error B-9: Whatever is not a column of Article
    Whatever: true,
  },
});

// Rejected: unknown key in mutation data.
void client.article.update({
  where: { id: 1 },
  data: {
    title: 'x',
    // @ts-expect-error B-9: bogus is not a writable column
    bogus: 'y',
  },
});

// Accepted: wide, pre-typed query objects re-pass unchanged — the overload
// rework's reason for being. Both are union types (SelectOmitInclude ×
// DeletedFilter), which the old optional parameter falsely rejected.
declare const b9WideFindOne: FindOneQuery<Article, string, true>;
declare const b9WideFindMany: OffsetFindManyQuery<Article, string, true>;
void client.article.findOne(b9WideFindOne);
void client.article.findMany(b9WideFindMany);

// Accepted: bare no-arg reads keep the default-selection result surface.
// findMany's no-arg form is awaitable (audit 2026-07 §4 point 2) — no
// `subscribe` means no reactive Paginated surface.
const b9NoArg = client.article.findMany();
type _b9NoArgAwaitable = Expect<Eq<Has<'pages', typeof b9NoArg>, false>>;

// Accepted control: the valid spelling of everything rejected above.
void client.article.findOne({
  where: {},
  include: {
    User: true,
    Comments: { where: {}, page: 1, select: { id: true } },
    _count: true,
  },
});
void client.article.update({
  where: { id: 1 },
  data: { title: 'x', User: { connect: { where: { id: 7 } } } },
});

// ---------------- Audit 2026-07 — §4 point 5: nullable scalars are ---------
// ---------------- optional on create (Prisma-parity, decided) --------------

// Accepted: Profile.age/bio/image are all Nullable<T> and non-FK/non-Auto —
// every one of them is now omittable, defaulting to implicit NULL.
const _n1: CreatePayload<ProfileM> = {};
void client.profile.create({
  data: { User: { connect: { where: { id: 1 } } } },
});

// Accepted: explicit null is still a valid spelling alongside omission.
const _n2: CreatePayload<ProfileM> = { age: null, bio: null, image: null };

// Rejected control: a non-nullable required scalar (Article.title) still
// can't be omitted — the optionality is specific to Nullable columns, not a
// blanket relaxation of CreatePayload.
// @ts-expect-error title is non-nullable and stays required
const _n3: CreatePayload<Article> = { slug: 'still-required' };

// ---------------- Audit 2026-07 — §4 point 2: findMany/groupBy are ---------
// ---------------- awaitable; `subscribe` discriminates (decided) -----------

// Without `subscribe`, findMany resolves a plain row array — no `then`-less
// PaginatedResult trap. Same discriminator findOne/count/aggregate already
// use; no new client method needed.
async function _findManyAwaitable() {
  const rows = await client.user.findMany({ where: { name: 'x' } });
  const _row0: string = rows[0].name;
  const all = await client.user.findMany();
  const _email: string = all[0].email;
  return { _row0, _email };
}

// `subscribe: true` still yields the reactive surface — offset mode.
const _p2Offset = client.user.findMany({
  page: 1,
  pageSize: 10,
  subscribe: true,
});
_p2Offset.jump(2);
type _p2OffsetIsPaginated = Expect<
  Eq<Has<'pages', typeof _p2Offset>, true>
>;

// …and cursor mode.
const _p2Cursor = client.user.findMany({
  cursor: { id: 1 },
  take: 10,
  orderBy: { id: 'asc' },
  subscribe: true,
});
_p2Cursor.next();
type _p2CursorIsCursorPaginated = Expect<
  Eq<Has<'endCursor', typeof _p2Cursor>, true>
>;

// groupBy gets the same treatment: awaitable by default…
async function _groupByAwaitable() {
  const groups = await client.user.groupBy({ by: ['name'] });
  const _name: string = groups[0].name;
  return _name;
}

// …`subscribe: true` restores the reactive PaginatedResult.
const _p2Groups = client.user.groupBy({
  by: ['name'],
  page: 1,
  pageSize: 5,
  subscribe: true,
});
_p2Groups.jump(1);
type _p2GroupsIsPaginated = Expect<
  Eq<Has<'pages', typeof _p2Groups>, true>
>;

// ---------------- the M4 knob widening (specs/subscriptions.md) ------------
// `subscribe?: true | { throttle?: number }` — the object form overrides the
// trailing-edge throttle window per subscription and still selects the
// reactive surface on every read.

const _m4FindOne = client.user.findOne({
  where: { id: 1 },
  subscribe: { throttle: 500 },
});
type _m4FindOneIsSub = Expect<
  Eq<
    typeof _m4FindOne extends Subscription<infer _Q, infer _R> ? true : false,
    true
  >
>;

// an empty object is legal (throttle is optional) and still reactive
const _m4Offset = client.user.findMany({ subscribe: {} });
type _m4OffsetIsPaginated = Expect<Eq<Has<'pages', typeof _m4Offset>, true>>;

const _m4Cursor = client.user.findMany({
  cursor: { id: 1 },
  take: 10,
  orderBy: { id: 'asc' },
  subscribe: { throttle: 250 },
});
type _m4CursorIsCursor = Expect<
  Eq<Has<'startCursor', typeof _m4Cursor>, true>
>;

const _m4Count = client.user.count({ subscribe: { throttle: 100 } });
type _m4CountIsSub = Expect<
  Eq<
    typeof _m4Count extends Subscription<infer _Q, number> ? true : false,
    true
  >
>;

const _m4Agg = client.payment.aggregate({
  _count: true,
  subscribe: { throttle: 100 },
});
type _m4AggIsSub = Expect<
  Eq<
    typeof _m4Agg extends Subscription<infer _Q, infer _R> ? true : false,
    true
  >
>;

const _m4Groups = client.payment.groupBy({
  by: ['status'],
  subscribe: { throttle: 100 },
});
type _m4GroupsIsPaginated = Expect<Eq<Has<'pages', typeof _m4Groups>, true>>;

// omitted subscribe still resolves to the plain lazy promise
const _m4Plain = client.user.findOne({ where: { id: 1 } });
type _m4PlainIsPromise = Expect<
  Eq<
    typeof _m4Plain extends Subscription<infer _Q, infer _R> ? true : false,
    false
  >
>;

// @ts-expect-error M4: subscribe: false is not a knob (true or object only)
void client.user.findOne({ where: { id: 1 }, subscribe: false });
// @ts-expect-error M4: throttle is milliseconds — a number
void client.user.findOne({ where: { id: 1 }, subscribe: { throttle: '1s' } });
// @ts-expect-error M4: throttle is the only per-subscription knob
void client.user.findOne({ where: { id: 1 }, subscribe: { debounce: 5 } });

// Mode-mixing rejections from pagination.md are untouched by the split.
// @ts-expect-error cursor and page are still mutually exclusive
void client.user.findMany({
  cursor: { id: 1 },
  take: 10,
  orderBy: { id: 'asc' },
  page: 1,
});

// ---------------------------------------------------------------------------
// Metadata artifact (specs/metadata.md) + entry-file registration sugar
// (specs/cli.md). Pins: CosmoMetadata accepts a fully-populated artifact,
// rejects the documented failure directions (unsupported version major,
// unknown decode family, malformed replica identity), and ModelEntry expands
// to exactly the registration slots tests/models.ts writes by hand.

const _metadataSample = {
  version: 2,
  generatedBy: '0.15.0',
  sourceHash: 'abc123',
  models: {
    user: {
      table: 'users',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        email: {
          column: 'email',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
        tags: {
          column: 'tags',
          pgType: 'text[]',
          decode: 'scalarList:string',
          nullable: false,
          auto: false,
          generated: false,
        },
        status: {
          column: 'status',
          pgType: 'revision_table',
          decode: 'enum:revisionTable',
          nullable: false,
          auto: false,
          generated: false,
        },
        location: {
          column: 'location',
          pgType: 'geography(Point,4326)',
          decode: 'geography',
          nullable: true,
          auto: false,
          generated: false,
          srid: 4326,
        },
        totalFBFriends: {
          column: 'totalFBFriends',
          pgType: '',
          decode: 'number',
          nullable: false,
          auto: false,
          generated: false,
          custom: 'app',
        },
        search: {
          column: 'search',
          pgType: 'tsvector',
          decode: 'tsvector',
          nullable: false,
          auto: false,
          generated: true,
          sources: ['name'],
          weights: { name: 'A' },
        },
        deletedAt: {
          column: 'deleted_at',
          pgType: 'timestamp with time zone',
          decode: 'date',
          nullable: true,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: { email: ['email'], authorTitle: ['id', 'email'] },
      partitionKey: ['id'],
      deletedAt: 'deletedAt',
      relations: {
        Articles: {
          kind: 'hasMany',
          target: 'article',
          pairs: [['id', 'userId']],
        },
        Friends: {
          kind: 'hasManyThrough',
          target: 'user',
          pairs: [['id', 'userId']],
          through: 'friendShip',
          targetPairs: [['friendId', 'id']],
        },
        Record: {
          kind: 'belongsTo',
          target: 'article',
          pairs: [['id', 'id']],
          discriminator: { column: 'status', map: { Article: 'article' } },
        },
      },
      i18n: {
        table: 'UserI18n',
        schema: 'public',
        langColumn: 'lang',
        parentColumn: 'userId',
        columns: ['email'],
      },
      replicaIdentity: 'index:users_pkey',
    },
    article: {
      table: 'Article',
      schema: 'public',
      kind: 'view',
      columns: {},
      primaryKey: [],
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
  },
  enums: {
    revisionTable: {
      kind: 'enum',
      pgName: 'revision_table',
      schema: 'public',
      members: ['Article', 'Video', 'Comment'],
    },
    money: {
      kind: 'domain',
      pgName: 'money_amount',
      schema: 'public',
      baseType: 'numeric(12,2)',
    },
  },
} as const satisfies CosmoMetadata;
type _metadataSampleOk = Expect<Eq<typeof _metadataSample.version, 2>>;

const _metadataBadVersion = {
  // @ts-expect-error — format 1 is not the format this cosmo writes (B226)
  version: 1,
  generatedBy: '0.14.0',
  sourceHash: '',
  models: {},
  enums: {},
} as const satisfies CosmoMetadata;
type _metadataBadVersionPin = typeof _metadataBadVersion;

const _metadataBadFields = {
  version: 2,
  generatedBy: '0.15.0',
  sourceHash: '',
  models: {
    user: {
      table: 'users',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          // @ts-expect-error — 'float' is not a decode family
          decode: 'float',
          nullable: false,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {},
      // @ts-expect-error — replica identity must be default/full/nothing/index:<name>
      replicaIdentity: 'indexes',
    },
  },
  enums: {},
} as const satisfies CosmoMetadata;
type _metadataBadFieldsPin = typeof _metadataBadFields;

// ModelEntry expands to the three registration slots (plus i18n when given) —
// byte-for-byte what tests/models.ts registers by hand.
type _me1 = Expect<Eq<ModelEntry<User>, Models['user']>>;
type _me2 = Expect<
  Eq<ModelEntry<Article, Models['article']['i18n']>, Models['article']>
>;
type _me3 = Expect<Eq<ModelEntry<User>['base'], ScalarPart<User>>>;
type _me4 = Expect<
  Eq<ModelEntry<User>['unwrapped'], UnwrapModel<ScalarPart<User>>>
>;
// View-branded models: the brand keys stay out of base/unwrapped.
type _me5 = Expect<
  Eq<
    ModelEntry<Models['articleStats']['withRelations']>['base'],
    Models['articleStats']['base']
  >
>;

// ---------------- M10 — class statics (specs/class-statics.md) -----------

// `defineCustom<Models>()` is the once-per-project definer; `define(model,
// block)` types the block as the model's CustomConfig slice and infers each
// resolver's rows from its own deps — the deps-precise typing the registry
// cannot express on its own (it types rows as the PK row). The model key is
// a value, not a type argument: TS infers all type arguments or none, and
// the deps map must be inferred.
const csDefine = defineCustom<Models>();
const csUser = csDefine('user', {
  resolvers: {
    totalFBFriends: {
      deps: { Friends: { select: { id: true } }, name: true },
      resolve: (rows) => {
        // Rows: PK row + exactly the deps, as plain (non-readonly) shapes.
        const row: { id: number; name: string; Friends: { id: number }[] } =
          rows[0];
        row.Friends[0].id = row.id;
        // @ts-expect-error deps didn't select email
        rows[0].email;
        return rows.map((r) => r.Friends.length + r.name.length);
      },
    },
    mutualFriends: {
      resolve: (rows, args) => {
        const _uid: number = args.withUserId;
        const _pk: number = rows[0].id; // PK row always present
        // @ts-expect-error no deps ⇒ default rows carry no relations
        rows[0].Friends;
        return rows.map(() => 1);
      },
    },
  },
});
type _csSlice = Expect<Eq<typeof csUser, ModelCustomConfig<Models, 'user'>>>;
type _csSliceIsRegistry = Expect<
  Eq<ModelCustomConfig<Models, 'user'>, CustomConfig<Models>['user']>
>;
const csPlace = csDefine('place', {
  expressions: {
    distance: {
      sql: (sql, { from }) => {
        // @ts-expect-error args are the column's declared args
        from.nope;
        return sql`ST_Distance(location, ${JSON.stringify(from)})`;
      },
    },
    nameLength: { sql: (sql) => sql`char_length(name)` },
  },
});
type _csPlace = Expect<Eq<typeof csPlace, ModelCustomConfig<Models, 'place'>>>;

// Everything the registry rejects, the definer rejects where it is written.
csDefine('user', {
  resolvers: {
    totalFBFriends: { resolve: (rows) => rows.map(() => 1) },
    mutualFriends: { resolve: (rows) => rows.map(() => 1) },
    // @ts-expect-error unknown column
    bogus: { resolve: () => [] },
  },
});
csDefine('user', {
  // @ts-expect-error mutualFriends resolver is missing
  resolvers: {
    totalFBFriends: { resolve: (rows) => rows.map(() => 1) },
  },
});
csDefine('user', {
  resolvers: {
    // @ts-expect-error resolver must return the column's value type
    totalFBFriends: { resolve: (rows) => rows.map(() => 'nope') },
    mutualFriends: { resolve: (rows) => rows.map(() => 1) },
  },
});
csDefine('user', {
  resolvers: {
    totalFBFriends: {
      // @ts-expect-error deps cannot select another app-resolver column
      deps: { mutualFriends: { args: { withUserId: 1 } } },
      resolve: (rows) => rows.map(() => 1),
    },
    mutualFriends: { resolve: (rows) => rows.map(() => 1) },
  },
});
// A model without custom columns has the empty slice: nothing to configure.
csDefine('booking', {});
csDefine('booking', {
  // @ts-expect-error booking has no custom columns
  expressions: {},
});
const _csEmpty: ModelCustomConfig<Models, 'booking'> = {};
// @ts-expect-error not a model key
csDefine('nope', {});

// The emitted shape classes carry `static readonly cosmoModel`; user
// subclasses inherit it and add `static cosmo`.
class CsUserShape {
  static readonly cosmoModel = 'user' as const;
  declare id: number;
}
class CsPlaceShape {
  static readonly cosmoModel = 'place' as const;
}
class CsBookingShape {
  static readonly cosmoModel = 'booking' as const;
}
class CsUser extends CsUserShape {
  static cosmo = csDefine('user', {
    resolvers: {
      totalFBFriends: {
        deps: { Friends: { select: { id: true } } },
        resolve: (rows) => rows.map((row) => row.Friends.length),
      },
      mutualFriends: { resolve: (rows) => rows.map(() => 1) },
    },
  });
}
class CsPlace extends CsPlaceShape {
  static cosmo = csPlace;
}
class CsAdmin extends CsUser {}
class CsBooking extends CsBookingShape {
  // @ts-expect-error booking has no custom columns
  static cosmo = csDefine('booking', { expressions: {} });
}
void CsBooking;
const _csStatics1: CustomStatics<Models, 'user'> = CsUser;
const _csStatics2: CustomStatics<Models, 'user'> = CsUserShape;
// @ts-expect-error a user class is not place statics
const _csStatics3: CustomStatics<Models, 'place'> = CsUser;

// customFrom: each source contributes its slice; createClient's
// `custom: CustomConfig<Models>` then checks completeness.
const _csFrom1: CustomConfig<Models> = customFrom(CsUser, CsPlace);
const _csFrom2: CustomConfig<Models> = customFrom(CsAdmin, CsPlace);
const _csFrom3: CustomConfig<Models> = customFrom(
  CsUser,
  CsPlace,
  CsBookingShape,
);
const _csFrom4: CustomConfig<Models> = customFrom(CsUser, { place: csPlace });
type _csFromType = Expect<
  Eq<
    CustomFrom<[typeof CsUser, typeof CsPlace, typeof CsBookingShape]>,
    Pick<CustomConfig<Models>, 'user' | 'place'>
  >
>;
// @ts-expect-error place has custom columns and nobody covers it
const _csFromMissing: CustomConfig<Models> = customFrom(CsUser);
// @ts-expect-error a bare shape class contributes nothing
const _csFromBare: CustomConfig<Models> = customFrom(CsUserShape, CsPlace);
class CsRogue {
  static cosmo = csUser;
}
// @ts-expect-error a `cosmo` block without `cosmoModel` is not a source
customFrom(CsRogue);
// @ts-expect-error a slice under the wrong model is not the model's slice
const _csFromWrong: CustomConfig<Models> = customFrom(CsPlace, {
  user: csPlace,
});

// ---------------- SubscriptionData / SubscriptionQuery (backlog B2) ---------
// Payload and query extractors for every reactive surface. Pinned per surface
// because inference through the bare `Subscription<_, infer R>` shape yields
// `unknown` for PaginatedResult (which is why the type is branched).

const _sdOne = client.user.findOne({
  where: { id: 1 },
  select: { id: true },
  subscribe: true,
});
type _sdOneData = Expect<
  Eq<SubscriptionData<typeof _sdOne>, { id: number } | null>
>;
type _sdOneQueryKeys = Expect<
  Eq<Has<'where', SubscriptionQuery<typeof _sdOne>>, true>
>;

const _sdMany = client.user.findMany({ select: { id: true }, subscribe: true });
type _sdManyData = Expect<
  Eq<
    SubscriptionData<typeof _sdMany>,
    { data: { id: number }[]; count: number }
  >
>;
// the query slot is the surface's declared query type (what `patch` takes),
// not the literal the call was made with
type _sdManyQuery = Expect<
  Eq<Has<'page', SubscriptionQuery<typeof _sdMany>>, true>
>;

const _sdCursor = client.user.findMany({
  cursor: { id: 1 },
  take: 10,
  orderBy: { id: 'asc' },
  select: { id: true },
  subscribe: true,
});
type _sdCursorData = Expect<
  Eq<SubscriptionData<typeof _sdCursor>, { data: { id: number }[] }>
>;

const _sdCount = client.user.count({ subscribe: true });
type _sdCountData = Expect<Eq<SubscriptionData<typeof _sdCount>, number>>;

const _sdGroups = client.payment.groupBy({ by: ['status'], subscribe: true });
type _sdGroupsIsPage = Expect<
  Eq<Has<'count', SubscriptionData<typeof _sdGroups>>, true>
>;

// a lazy promise is not a subscription: both extractors collapse to never
const _sdPlain = client.user.findOne({ where: { id: 1 } });
type _sdPlainData = Expect<Eq<SubscriptionData<typeof _sdPlain>, never>>;
type _sdPlainQuery = Expect<Eq<SubscriptionQuery<typeof _sdPlain>, never>>;

// ---------------- Delta emissions (backlog B29) ------------------------------
// The two row surfaces carry a `delta` beside `data`: rows in, rows changed,
// and the primary keys of rows gone. Surfaces without a row membership — a
// single row, a number, an aggregate, a page of groups — carry no such event,
// and neither does a model with no primary key to name a departed row by.

const _dtList = client.comment.findMany({
  select: { id: true, content: true },
  pageSize: 10,
  subscribe: true,
});
_dtList.on('delta', (delta, last) => {
  type _added = Expect<
    Eq<typeof delta.added, { id: number; content: string }[]>
  >;
  type _changed = Expect<
    Eq<typeof delta.changed, { id: number; content: string }[]>
  >;
  // `removed` names rows by key alone — every other column is never-blocked,
  // exactly as a unique selector is.
  type _removedId = Expect<Eq<typeof delta.removed[0]['id'], number>>;
  type _settled = Expect<Eq<typeof last, boolean>>;
});
// @ts-expect-error the delta payload is not the data payload
_dtList.on('delta', (delta: { data: unknown[] }) => delta);

const _dtCursor = client.comment.findMany({
  cursor: { id: 1 },
  take: 5,
  orderBy: { id: 'asc' },
  select: { id: true },
  subscribe: true,
});
_dtCursor.on('delta', (delta) => {
  type _cursorAdded = Expect<Eq<typeof delta.added, { id: number }[]>>;
  type _cursorRemoved = Expect<Eq<typeof delta.removed[0]['id'], number>>;
});

// A compound key rides whole.
const _dtPairs = client.friendShip.findMany({ pageSize: 5, subscribe: true });
_dtPairs.on('delta', (delta) => {
  type _bothColumns = Expect<
    Eq<
      [typeof delta.removed[0]['userId'], typeof delta.removed[0]['friendId']],
      [number, number]
    >
  >;
});

const _dtGroups = client.payment.groupBy({ by: ['status'], subscribe: true });
const _dtOne = client.user.findOne({ where: { id: 1 }, subscribe: true });
const _dtCount = client.user.count({ subscribe: true });
const _dtAgg = client.user.aggregate({ _count: true, subscribe: true });
const _dtStream = client.user.findMany({ stream: true });
// @ts-expect-error: a page of groups has no row identity
_dtGroups.on('delta', () => {});
// @ts-expect-error: one row is not a membership
_dtOne.on('delta', () => {});
// @ts-expect-error: a count is a number
_dtCount.on('delta', () => {});
// @ts-expect-error: an aggregate is one row of totals
_dtAgg.on('delta', () => {});
// @ts-expect-error: a streamed read is not reactive at all
_dtStream.on('delta', () => {});

// The key type is the primary-key branch of UniqueWhere alone: a model keyed
// only by a Unique column has no delta key, so the event goes with it.
interface B29NoPk {
  email: Unique<string>;
  note: string;
}
type _dtNoPk = Expect<Eq<PrimaryKeyWhere<B29NoPk>, never>>;
type _dtNoEvent = Expect<Eq<keyof DeltaEvents<B29NoPk, never>, never>>;
type _dtEvent = Expect<
  Eq<keyof DeltaEvents<{ id: number }, { id: number }>, 'delta'>
>;
// Nameable in application code, like every other payload type.
type _dtNamed = Expect<
  Eq<Delta<{ id: number }, { id: number }>['removed'], { id: number }[]>
>;

// The payload extractors are unmoved by the added event.
type _dtListData = Expect<
  Eq<
    SubscriptionData<typeof _dtList>,
    { data: { id: number; content: string }[]; count: number }
  >
>;
type _dtCursorData = Expect<
  Eq<SubscriptionData<typeof _dtCursor>, { data: { id: number }[] }>
>;

// ---------------- Relation targets resolve to entry models (backlog B1) ------
//
// `tests/models.split.ts` is the pull/entry split a real project has: base
// relations point at `*Base` interfaces, the entry file adds translated
// columns, a narrowed Json, a DeletedAt election and a Custom column. The
// client resolves every relation target to the registered entry model
// (`ClientModel`, client.ts), so authored semantics apply through include,
// select, where, orderBy, nested writes and results.
declare const split: Client<SplitModels>;
type SplitPost = ClientModel<SplitModels, 'post'>;

// The public handle: relation members carry the entry model, recursively.
type _b1Handle1 = Expect<
  Eq<Unwrap<SplitPost['Comments'][number]['Post']['title']>, string>
>;
type _b1Handle2 = Expect<
  Eq<
    Unwrap<ClientModel<SplitModels, 'author'>['Posts'][number]['meta']>,
    { readingMinutes?: number; cover?: string }
  >
>;
// A relation `pull` emitted toward an unregistered table — the derived i18n
// table, `Post.PostsI18ns` — is dropped from the client model (B133): the
// runtime drops it from the artifact, so every read of it failed. The entry
// model still declares it; the client never sees it.
type _b1Dropped1 = Expect<Eq<Has<'PostsI18ns', SplitPost>, false>>;
type _b1Dropped2 = Expect<
  Eq<Has<'PostsI18ns', ClientModel<SplitModels, 'post'>>, false>
>;
// Retargeted members drop it too, at any depth.
type _b1Dropped3 = Expect<
  Eq<Has<'PostsI18ns', SplitPost['Comments'][number]['Post']>, false>
>;
// No query position accepts it…
void split.post.findMany({
  // @ts-expect-error the i18n shadow table is not a relation (B133)
  include: { PostsI18ns: true },
});
void split.post.findMany({
  // @ts-expect-error nor a filter
  where: { PostsI18ns: { some: { lang: 'en' } } },
});
void split.post.findMany({
  // @ts-expect-error nor a count
  include: { _count: { select: { PostsI18ns: true } } },
});
// …and `_count: true` counts only the relations the runtime answers.
const _b1Counts = await split.post.findMany({ include: { _count: true } });
type _b1Dropped4 = Expect<
  Eq<Has<'PostsI18ns', typeof _b1Counts[number]['_count']>, false>
>;

// include / nested select see the entry model's members.
const _b1Rows = await split.author.findMany({
  include: {
    Posts: { select: { id: true, title: true, meta: true } },
    Profile: { select: { gravatar: true } },
  },
});
type _b1Include1 = Expect<
  Eq<typeof _b1Rows[number]['Posts'][number], {
    id: number;
    title: string;
    meta: { readingMinutes?: number; cover?: string };
  }>
>;
type _b1Include2 = Expect<
  Eq<typeof _b1Rows[number]['Profile'], { gravatar: string } | null>
>;
// The row type is nameable through ClientModel.
type _b1Named = Expect<
  Eq<
    typeof _b1Rows[number],
    Result<ClientModel<SplitModels, 'author'>, undefined, undefined, {
      Posts: { select: { id: true; title: true; meta: true } };
      Profile: { select: { gravatar: true } };
    }>
  >
>;

// Two levels deep, through a to-one.
const _b1Deep = await split.comment.findMany({
  include: { Post: { include: { Author: { select: { name: true } } } } },
});
// Post is soft-deletable here: a deleted one reads null (B332).
type _b1Deep0 = Expect<
  Eq<null extends typeof _b1Deep[number]['Post'] ? true : false, true>
>;
type _b1DeepPost = NonNullable<typeof _b1Deep[number]['Post']>;
type _b1Deep1 = Expect<Eq<_b1DeepPost['title'], string>>;
type _b1Deep2 = Expect<Eq<_b1DeepPost['Author'], { name: string }>>;

// where / orderBy through relations.
split.author.findMany({
  where: { Posts: { some: { title: { contains: 'cosmo' } } } },
  orderBy: { name: 'asc' },
});
split.comment.findMany({ orderBy: { Post: { title: 'asc' } } });
split.author.findMany({
  where: {
    Posts: {
      some: {
        // @ts-expect-error not a column on the entry model either
        nope: { contains: 'x' },
      },
    },
  },
});

// The DeletedAt election crosses the relation: the knob exists on Posts…
split.author.findMany({ include: { Posts: { withDeleted: true } } });
// …and stays rejected on a model without one.
split.author.findMany({
  include: {
    Comments: {
      // @ts-expect-error Comment has no DeletedAt column
      withDeleted: true,
    },
  },
});

// Nested writes: the entry's translated columns are required on create.
split.author.create({
  data: {
    email: 'a@example.com',
    name: 'A',
    Posts: { create: { data: [{ slug: 'hello', title: 'Hello', body: '…' }] } },
  },
});
split.author.create({
  data: {
    email: 'a@example.com',
    name: 'A',
    Posts: {
      create: {
        // @ts-expect-error `title` and `body` are required (entry model)
        data: [{ slug: 'hello' }],
      },
    },
  },
});
split.comment.create({
  data: {
    body: 'first',
    Author: { connect: { where: { id: 1 } } },
    Post: { create: { slug: 's', title: 't', body: 'b', authorId: 1 } },
  },
});

// Through relations resolve both ends.
const _b1Through = await split.post.findMany({
  include: { Tags: { select: { label: true } } },
  where: { Tags: { some: { label: { startsWith: 'c' } } } },
});
type _b1Through1 = Expect<
  Eq<typeof _b1Through[number]['Tags'], { label: string }[]>
>;

// Polymorphic: each union member and each DiscMap value resolves on its own,
// so the discriminator still narrows — to the entry models.
const _b1Rev = await split.revision.findMany({ include: { Record: true } });
const _b1RevRow = _b1Rev[0];
if (_b1RevRow.entity === 'Post' && _b1RevRow.Record !== null) {
  _b1RevRow.Record.title;
  const _b1Meta: { readingMinutes?: number; cover?: string } =
    _b1RevRow.Record.meta;
  // @ts-expect-error narrowed to Post — Comment's field isn't visible
  _b1RevRow.Record.postId;
}
if (_b1RevRow.entity === 'Comment') {
  _b1RevRow.Record.body;
  // @ts-expect-error narrowed to Comment — Post's translated column isn't
  _b1RevRow.Record.title;
}

// An unbranded tie keeps the declared base: Left and Right are identical
// tables carrying no table brand, so neither `*Base` has a unique registered
// match under the structural scan and `Owner` stays on the bases — the pre-B1
// view, nothing narrower and nothing wrong.
declare const tie: Client<TieModels>;
const _b1Tie = await tie.link.findMany({ include: { Owner: true } });
_b1Tie[0].Owner.name;
// @ts-expect-error `label` is an entry-file column; the tie kept the base
_b1Tie[0].Owner.label;
// The escape hatch: the entry file redeclares the relation against the entry
// models, and the resolution is the identity on an already-entry target.
declare const tieFixed: Client<TieFixedModels>;
const _b1Fixed = await tieFixed.link.findMany({ include: { Owner: true } });
const _b1Label: string = _b1Fixed[0].Owner.label;
type _b1FixedOwner = Expect<
  Eq<
    UnwrapModel<ScalarPart<StripModelTags<Left | Right>>>,
    UnwrapModel<ScalarPart<StripModelTags<typeof _b1Fixed[number]['Owner']>>>
  >
>;

// The table brand resolves what the structural scan could not (B74). The
// same two identical tables, branded as `pull` emits them: each base names
// one table, each table has one registered model, so `Owner` resolves to the
// entry models and the escape hatch above is not needed.
declare const brandedTie: Client<BrandedTieModels>;
const _b74Tie = await brandedTie.link.findMany({ include: { Owner: true } });
const _b74Label: string = _b74Tie[0].Owner.label;
_b74Tie[0].Owner.name;
// Narrowing still works through the discriminator, on the entry models.
if (_b74Tie[0].kind === 'Left') {
  const _b74Narrowed: string = _b74Tie[0].Owner.label;
}

// A tie the brand cannot break, because it is a real one: two entry models
// registered against the same table. `BrandedLeftBase` matches both, so the
// declared base is kept — the rule a tie has always followed. `BrandedRight`
// still resolves, so the union arm carrying `label` is the right one.
declare const sameTable: Client<BrandedSameTableModels>;
const _b74Same = await sameTable.link.findMany({ include: { Owner: true } });
_b74Same[0].Owner.name;
// @ts-expect-error the Left arm tied and kept the base, which has no `label`
_b74Same[0].Owner.label;

// Single-table inheritance over a real FK (B81): the entry file ADDS a
// discriminator to a relation `pull` emitted monomorphic. Declaring it at
// all is the pin — the override was TS2430 while the tag carried the pair as
// two covariant properties, because nothing but `never` is assignable to
// `never`, and the shape could not be written down. The tag's slot is a
// bivariant method now (`core.ts`), so the base's `never` accepts `'kind'`.
type _b81Declarable = Expect<
  Eq<StiPost extends StiPostsBase ? true : false, true>
>;

declare const sti: Client<StiModels>;
const _b81 = await sti.post.findMany({ include: { Author: true } });
const _b81Row = _b81[0];
if (_b81Row.kind === 'admin') {
  const _b81Level: number = _b81Row.Author.adminLevel;
  // @ts-expect-error narrowed to the admin arm — Member's column isn't visible
  _b81Row.Author.memberSince;
}
if (_b81Row.kind === 'member') {
  const _b81Since: Date = _b81Row.Author.memberSince;
  // @ts-expect-error narrowed to the member arm — Admin's column isn't visible
  _b81Row.Author.adminLevel;
}
// Unnarrowed, only the columns both kinds share are reachable.
const _b81Name: string = _b81Row.Author.name;
// @ts-expect-error unnarrowed — `Author` is still either kind
_b81Row.Author.adminLevel;

// The retarget in the other direction still holds, which is why the slot is
// bivariant and not merely contravariant: `LinkFixed` NARROWS an
// already-discriminated base's map from `*Base` targets to the entry models
// (pinned by `_b1Fixed` above). Both overrides have to type-check, and they
// pull opposite ways.
type _b81BothDirections = Expect<
  Eq<
    [
      StiPost['Author'] extends StiPostsBase['Author'] ? true : false,
      LinkFixed['Owner'] extends LinksBase['Owner'] ? true : false,
    ],
    [true, true]
  >
>;

// An override may not rename the discriminator column out from under the
// base — two concrete keys are assignable neither way, so bivariance does
// not wave them through. (Stated as an assignability assertion rather than
// an `extends` clause with `@ts-expect-error`: TS2430 is reported on the
// interface NAME, where the directive would swallow every other error the
// declaration could make too.)
interface _B81Other extends LinksBase {
  other: Enum<'Left' | 'Right'>;
}
type _B81Override<DiscKey extends keyof _B81Other> = BelongsTo<
  Left | Right,
  'id',
  'Links',
  _B81Other,
  'ownerId',
  DiscKey,
  { Left: Left; Right: Right }
>;
// The control is the point: the two differ only in the discriminator column,
// so `false` here is the rename being rejected and nothing else.
type _b81WrongKey = Expect<
  Eq<
    [
      _B81Override<'kind'> extends LinksBase['Owner'] ? true : false,
      _B81Override<'other'> extends LinksBase['Owner'] ? true : false,
    ],
    [true, false]
  >
>;

// The brand is a call signature, so it never reaches the query surface. The
// base carries it; the model the client resolves does not, because every step
// between them is a mapped type. The whole-object result pins above
// (`_b1Include1`, `_b1Named`) are what an escaped brand would break.
type _b74BaseIsBranded = Expect<
  Eq<PostsBase extends (table: never) => string ? true : false, true>
>;
type _b74ModelIsNot = Expect<
  Eq<SplitPost extends (table: never) => string ? true : false, false>
>;
type _b74NotAKey = Expect<
  Eq<keyof ProfilesBase, 'id' | 'authorId' | 'bio' | 'Author'>
>;

// ---------------- Errors + observability (specs/errors.md, -----------------
// ---------------- specs/observability.md; backlog B11/B12) -----------------
// `toSQL()` on every lazy query, `$metrics()` on the client, the `onQuery`
// option, and `instanceof` narrowing to the typed error classes.
import {
  ConcurrencyError,
  CosmoError,
  createClient,
  DatabaseError,
  ForeignKeyError,
  NotFoundError,
  SchemaMismatchError,
  UniqueViolationError,
} from '../src/mod.ts';
import type {
  ClientOptions,
  CompiledSql,
  CosmoErrorReason,
  CosmoWarningCode,
  Metrics,
  QueryEvent,
  SchemaDifference,
} from '../src/mod.ts';

const _obsSql: CompiledSql = client.user.findMany({ where: { id: 1 } }).toSQL();
const _obsText: string = _obsSql.text;
const _obsParams: readonly unknown[] = _obsSql.params;
client.user.count().toSQL();
client.user.updateMany({ where: { id: 1 }, data: { name: 'y' } }).toSQL();
// Subscriptions and streams are not lazy queries: no toSQL.
// @ts-expect-error a live query has no toSQL
client.user.findMany({ subscribe: true }).toSQL();
const _obsStream = client.user.updateMany({
  where: { id: 1 },
  data: { name: 'y' },
  stream: true,
});
// @ts-expect-error a stream has no toSQL
_obsStream.toSQL();

const _obsMetrics: Metrics = client.$metrics();
const _obsLag: number | null = _obsMetrics.live.lagMs;
const _obsCache: number | undefined = _obsMetrics.cache?.hits;
// @ts-expect-error TransactionClient has no $metrics (client scope only)
(await client.$transaction()).$metrics();

declare const obsMetadata: CosmoMetadata;
declare const obsCustom: CustomConfig<Models>;
createClient<Models>({
  connection: 'postgres://x',
  metadata: obsMetadata,
  custom: obsCustom,
  onQuery(event: QueryEvent) {
    const _model: string = event.model;
    // The client's `name` (B269), undefined on an unnamed client.
    const _client: string | undefined = event.client;
    const _live: boolean = event.live;
    const _rows: number | undefined = event.rows;
    const _error: Error | undefined = event.error;
    const _params: readonly unknown[] = event.params;
  },
});

// B271: `custom` is required exactly when the models declare a Custom or
// CustomSql column — leaving it out type-checked and threw at run time.
createClient<Models>(
  // @ts-expect-error custom is required: Models declares Custom columns
  { connection: 'postgres://x', metadata: obsMetadata },
);
createClient<XsNoneModels>({
  connection: 'postgres://x',
  metadata: obsMetadata,
});
// A nullable CustomSql column alone requires it too.
interface XsSqlOnly {
  id: PKey<Auto<Numeric<number>>>;
  label: CustomSql<string> | null;
}
createClient<{ sqlOnly: ModelEntry<XsSqlOnly> }>(
  // @ts-expect-error custom is required: a CustomSql column
  { connection: 'postgres://x', metadata: obsMetadata },
);
// The artifact module types its value with the project's models, and the
// bare call infers them from it: the same requirement, no generic.
declare const typedMetadata: CosmoMetadata<Models>;
// @ts-expect-error custom is required, inferred from the artifact
createClient({ connection: 'postgres://x', metadata: typedMetadata });
const _inferred = createClient({
  connection: 'postgres://x',
  metadata: typedMetadata,
  custom: obsCustom,
  name: 'orders',
  onWarning(warning) {
    type _Code = Expect<Eq<typeof warning.code, CosmoWarningCode>>;
    const _line: string = warning.message;
  },
});
type _InferredModels = Expect<Eq<typeof _inferred, Client<Models>>>;
// An artifact typed with the default passes where a typed one is expected.
const _untyped: CosmoMetadata<Models> = obsMetadata;
const _ready: Promise<void> = client.$ready();
// B275: a cursor anchored on values — the order's keys and the primary key.
void client.user.findMany({
  orderBy: { name: 'asc' },
  cursor: { after: { name: 'a', id: 3 } },
  take: 10,
});
void client.user.findMany({
  orderBy: { name: 'asc' },
  // @ts-expect-error a value is the column's type
  cursor: { after: { name: 1, id: 3 } },
  take: 10,
});
void client.user.findMany({
  orderBy: { name: 'asc' },
  // @ts-expect-error the primary key is always one of the values
  cursor: { after: { name: 'a' } },
  take: 10,
});
// B424: a cursor token — the same values, as one string that survives JSON.
const _token: string = client.user.cursorOf({ name: 'a', id: 3 });
void client.user.findMany({
  orderBy: { name: 'asc' },
  cursor: { after: _token },
  take: 10,
});
// A token read from a request is a plain string: no cast.
declare const fromRequest: string;
void client.user.findMany({
  orderBy: { name: 'asc' },
  cursor: { after: fromRequest },
  take: 10,
});
// @ts-expect-error cursorOf takes the same values `after` does
void client.user.cursorOf({ name: 1, id: 3 });
// @ts-expect-error the primary key is always one of them
void client.user.cursorOf({ name: 'a' });
// Views walk by cursor too.
const _viewToken: string = client.articleStats.cursorOf({ articleId: 1 });
// B430: another ORM's habits are refused with cosmo's spelling in the error.
// Prisma's finders are members whose type says what to write instead…
type _notAVerb = Expect<
  Eq<
    keyof typeof client.user.findFirst,
    'findFirst is findOne in cosmo: findOne takes any where'
  >
>;
// @ts-expect-error not callable — the member's key is the message
void client.user.findFirst({ where: { id: 1 } });
// @ts-expect-error findUnique, likewise
void client.user.findUnique({ where: { id: 1 } });
// @ts-expect-error a transaction's client refuses them too
void client.$transaction((tx) => tx.user.findFirstOrThrow({}));
void client.user.findMany({
  // @ts-expect-error unknown query key: mode; case-insensitive matching is iContains / …
  where: { name: { contains: 'a', mode: 'insensitive' } },
});
// @ts-expect-error unknown query key: equals; cosmo spells it eq
void client.user.findMany({ where: { id: { equals: 1 } } });
// B273: every live surface keeps its last emission.
const _liveOne = client.user.findOne({ where: { id: 1 }, subscribe: true });
type _liveCurrent = Expect<
  Eq<typeof _liveOne.current, SubscriptionData<typeof _liveOne> | undefined>
>;
const _livePage = client.user.findMany({ subscribe: true, pageSize: 5 });
const _liveLatest: Promise<SubscriptionData<typeof _livePage>> = _livePage
  .latest();

// ---------------- read replicas (specs/read-replicas.md) ------------------

// `connection` takes the { primary, replicas } form beside a URL / instance.
createClient<Models>({
  connection: {
    primary: 'postgres://primary',
    replicas: ['postgres://a', 'postgres://b'],
    cooldown: 10_000,
    lsnTimeout: 250,
    lsnInterval: 20,
  },
  metadata: obsMetadata,
  custom: obsCustom,
});
// `replicas` is required in that form — a lone `primary` is not the shape.
createClient<Models>({
  // @ts-expect-error the replicas list is not optional
  connection: { primary: 'postgres://primary' },
  metadata: obsMetadata,
});

// $primary is a BaseClient: the models, none of the client-scope members.
const _repPrimary = client.$primary;
const _repRows: { id: number; name: string }[] = await _repPrimary.user
  .findMany({ select: { id: true, name: true } });
// @ts-expect-error $primary is a BaseClient — no $transaction on it
client.$primary.$transaction;
// @ts-expect-error …and no $disconnect
client.$primary.$disconnect;

// The routing surfaces on both observability shapes.
const _repMetrics: Metrics['replicas'] = _obsMetrics.replicas;
const _repReads: number | undefined = _obsMetrics.replicas?.reads;
const _repFallbacks: number | undefined = _obsMetrics.replicas?.lsnFallbacks;
const _repNodes: readonly { parked: boolean }[] | undefined = _obsMetrics
  .replicas?.nodes;
createClient<Models>({
  connection: 'postgres://x',
  metadata: obsMetadata,
  custom: obsCustom,
  onQuery(event: QueryEvent) {
    // The node that served it: a replica index, or null for the primary.
    const _node: number | null = event.replica;
  },
});

try {
  await client.user.count();
} catch (error) {
  if (error instanceof UniqueViolationError) {
    const _props: readonly string[] = error.props;
    const _group: string | undefined = error.group;
    const _pk: boolean = error.primaryKey;
    const _code: string = error.code;
    // The driver's error, or undefined on one an application constructed
    // (B231).
    const _cause: Error | undefined = error.cause;
  } else if (error instanceof ForeignKeyError) {
    const _kind: 'missing' | 'referenced' = error.kind;
    const _relation: string | undefined = error.relation;
  } else if (error instanceof ConcurrencyError) {
    const _retry: true = error.retryable;
  } else if (error instanceof NotFoundError) {
    const _verb: string = error.verb;
    // @ts-expect-error NotFoundError is not a DatabaseError: no SQLSTATE
    error.code;
  } else if (error instanceof SchemaMismatchError) {
    // specs/metadata.md "Schema verification": every difference rides on
    // the error, and it is a CosmoError — nothing failed at the server, so
    // there is no SQLSTATE to read.
    const _differences: readonly SchemaDifference[] = error.differences;
    // `setting`: a server setting the readers depend on (B140); `enum` and
    // `nullability`: drift an old build's types would lie about (B215).
    const _kind:
      | 'relation'
      | 'column'
      | 'type'
      | 'collation'
      | 'setting'
      | 'enum'
      | 'nullability'
      | 'replication' = error.differences[0].kind;
    const _model: string = error.differences[0].model;
    const _prop: string | undefined = error.differences[0].prop;
    // @ts-expect-error SchemaMismatchError is not a DatabaseError
    error.code;
  } else if (error instanceof DatabaseError) {
    const _table: string | undefined = error.table;
  }
}

// B231: every error class takes one options object, and the message is
// derived when omitted — an application's tests construct them to stand in
// for cosmo. A subclass with a SQLSTATE of its own defaults `code`.
new NotFoundError({ model: 'user', verb: 'update' });
new UniqueViolationError({ model: 'user', props: ['email'] });
new ForeignKeyError({ kind: 'missing', model: 'post', props: ['authorId'] });
new ConcurrencyError();
new DatabaseError({ code: '23505', message: 'x' });
new SchemaMismatchError({ differences: [] });
// @ts-expect-error the base DatabaseError has no SQLSTATE of its own
new DatabaseError({ message: 'x' });
// @ts-expect-error ForeignKeyError needs its direction
new ForeignKeyError({ model: 'post' });
// @ts-expect-error the positional form is gone
new NotFoundError('cosmo: no row', 'user', 'update');
// A refusal cosmo raises as the base class names its kind: a closed set to
// branch on, where the message text is not part of the contract.
const _reason: CosmoErrorReason | undefined = new CosmoError({
  reason: 'invalid-query',
  message: 'x',
}).reason;
type _reasons = Expect<
  Eq<
    CosmoErrorReason,
    | 'invalid-query'
    | 'tenant-scope'
    | 'invalid-option'
    | 'invalid-metadata'
    | 'invalid-state'
    | 'server-setup'
    | 'unexpected-value'
    | 'limit'
    | 'live-stream'
    | 'result-too-large'
    | 'internal'
  >
>;
// @ts-expect-error not a reason cosmo raises
new CosmoError({ reason: 'misspelled', message: 'x' });

// `$verify()` is the check on demand, and it is the client's, not a model's
// or a transaction scope's.
const _verify: Promise<void> = client.$verify();
await client.$transaction(async (tx) => {
  // @ts-expect-error a transaction scope verifies nothing
  tx.$verify;
  await tx.user.count();
});
const _verifyOption: ClientOptions<Models>['verifySchema'] = true;

// ---------------- Hidden columns (specs/hidden-columns.md) -----------------

// The tag subtracts a column from every default projection and changes
// nothing else: `HiddenKey` finds it (nullable ones too — the NonNullable
// rescue), the default row drops it, and `select` is the way back in.
type _hid1 = Expect<Eq<HiddenKey<User>, 'resetToken'>>;
type _hid2 = Expect<Eq<HiddenKey<ProfileM>, 'secretNote'>>;
type _hid3 = Expect<Eq<HiddenKey<Article>, never>>;
type _hid4 = Expect<Eq<Has<'resetToken', Result<User>>, false>>;
type _hid5 = Expect<
  Eq<
    Result<User, { id: true; resetToken: true }>,
    { id: number; resetToken: string | null }
  >
>;
// Hidden columns stay scalars: the key selectors, payloads, filters and
// ordering all keep them.
type _hid6 = Expect<Eq<Has<'resetToken', ScalarPart<User>>, true>>;
type _hid7 = Expect<Eq<Has<'resetToken', CreatePayload<User>>, true>>;
type _hid8 = Expect<Eq<Has<'resetToken', UpdatePayload<User>>, true>>;
void client.user.findMany({
  where: { resetToken: { isNull: false } },
  orderBy: { resetToken: 'desc' },
  select: { id: true, resetToken: true },
});
void client.user.update({ where: { id: 1 }, data: { resetToken: null } });
// A default row has no such property to read.
const _hidRow = await client.user.findOne({ where: { id: 1 } });
// @ts-expect-error no default projection reads a hidden column
_hidRow?.resetToken;
// Nor does an `omit` row (default minus omissions) or an include's default
// shape on the far side of a relation.
const _hidOmit = await client.user.findOne({
  where: { id: 1 },
  omit: { name: true },
});
// @ts-expect-error omit narrows the default row; hidden is already out
_hidOmit?.resetToken;
const _hidInclude = await client.user.findOne({
  where: { id: 1 },
  include: { Profile: true },
});
// @ts-expect-error the relation's default shape drops its hidden column
_hidInclude?.Profile?.secretNote;
type _hid9 = Expect<
  Eq<
    Has<
      'secretNote',
      NonNullable<
        Result<User, undefined, undefined, { Profile: true }>['Profile']
      >
    >,
    false
  >
>;
// Selecting through the relation reaches it.
const _hidNested = await client.user.findOne({
  where: { id: 1 },
  select: { id: true, Profile: { select: { secretNote: true } } },
});
const _hidNestedValue: string | null | undefined = _hidNested?.Profile
  ?.secretNote;

// Composition: Hidden is orthogonal, so the column keeps its family's
// carrier and operators — and a non-nullable one is still required on
// create (nullability goes outside: `Nullable<Hidden<T>>`).
interface Vault {
  id: PKey<Auto<Numeric<number>>>;
  label: string;
  token: Hidden<Unique<UUID>>;
  digits: Hidden<Numeric<number>>;
  payload: Hidden<Json<{ pin: string }>>;
  rotatedAt: Nullable<Hidden<Date>>;
}
type _hid10 = Expect<Eq<Result<Vault>, { id: number; label: string }>>;
type _hid11 = Expect<
  Eq<
    Result<Vault, { token: true; digits: true; payload: true }>,
    { token: string; digits: number; payload: { pin: string } }
  >
>;
type _hid12 = Expect<Eq<UniqueWhere<Vault>['token'], string | undefined>>;
const _hidCreate: CreatePayload<Vault> = {
  label: 'primary',
  token: '0b8d1a1e-0000-4000-8000-000000000000',
  digits: 4,
  payload: { pin: '0000' },
};
// @ts-expect-error a hidden column is still a required column
const _hidCreateMissing: CreatePayload<Vault> = {
  label: 'primary',
  digits: 4,
  payload: { pin: '0000' },
};
// The Json shape drives the operators after the tag is stripped: `__hidden`
// is a column fact, never a key of the document (core.ts#JsonShape).
const _hidWhere: Where<Vault> = {
  digits: { gte: 4 },
  payload: {
    as: 'object',
    where: { filter: { key: 'pin', condition: { eq: '0000' } } },
  },
  rotatedAt: { isNull: true },
};
const _hidJsonEq: Where<Vault> = {
  payload: { as: 'object', where: { eq: { pin: '0000' } } },
};
// The update side threads the same stripped shape: `patch` paths are the
// document's keys, and whole replacement takes the document alone.
const _hidJsonPatch: UpdatePayload<Vault> = {
  payload: { patch: [{ path: '.pin', value: '1234' }] },
};
const _hidJsonWhole: UpdatePayload<Vault> = { payload: { pin: '1234' } };
const _hidJsonBadPath: UpdatePayload<Vault> = {
  // @ts-expect-error '__hidden' is a column fact, not a key of the document
  payload: { patch: [{ path: '.__hidden', value: true }] },
};

// ---------------------------------------------------------------------------
// Validators (specs/validators.md): one Standard Schema per model per write
// verb, typed by the payload types themselves — and no key at all for models
// that have no writable payload.
// ---------------------------------------------------------------------------

type UserValidators = Validators<Models>['user'];

// `parse` hands back exactly the payload `create` / `update` accept.
type _createOut = Expect<
  Eq<
    ReturnType<UserValidators['create']['parse']>,
    CreatePayload<
      ClientModel<Models, 'user'>
    >
  >
>;
type _updateOut = Expect<
  Eq<
    ReturnType<UserValidators['update']['parse']>,
    UpdatePayload<
      ClientModel<Models, 'user'>
    >
  >
>;

// The Standard Schema witness carries the same output type, so a consumer's
// own `InferOutput` names it.
type _standardOut = Expect<
  Eq<
    NonNullable<UserValidators['create']['~standard']['types']>['output'],
    CreatePayload<ClientModel<Models, 'user'>>
  >
>;
type _standardVersion = Expect<
  Eq<UserValidators['create']['~standard']['version'], 1>
>;

// A view and a materialized view have no writable payload and no entry.
type _noView = Expect<
  Eq<'articleStats' extends keyof Validators<Models> ? true : false, false>
>;
type _noMatview = Expect<
  Eq<'trendingArticle' extends keyof Validators<Models> ? true : false, false>
>;
type _tableKept = Expect<
  Eq<'user' extends keyof Validators<Models> ? true : false, true>
>;

// `safeParse` discriminates on `ok`, so the success arm is the payload.
declare const _parsed: ReturnType<UserValidators['create']['safeParse']>;
if (_parsed.ok) {
  const _value: CreatePayload<ClientModel<Models, 'user'>> = _parsed.value;
} else {
  const _issues: readonly ValidationIssue[] = _parsed.issues;
  const _code: ValidationCode = _parsed.issues[0].code;
}

// A cosmo validator satisfies the vendored Standard Schema interface.
const _standard: StandardSchemaV1<
  unknown,
  CreatePayload<
    ClientModel<Models, 'user'>
  >
> = {} as UserValidators['create'];

// `createValidators` is typed by the registry, not by the artifact value.
declare const _metadata: CosmoMetadata;
const _validators: Validators<Models> = createValidators<Models>(_metadata);
const _withOptions: Validators<Models> = createValidators<Models>(_metadata, {
  coerce: false,
  unknownKeys: 'strip',
});
const _badOption: Validators<Models> = createValidators<Models>(_metadata, {
  // @ts-expect-error 'drop' is not an unknownKeys mode
  unknownKeys: 'drop',
});

// ---------------- Seeding (specs/seeding.md) -----------------------------

// `defineSeed<Models>` is an identity function whose point is inference:
// `run`'s parameter comes out as the full `Client<Models>` — not a
// transaction client — so `$transaction` and the rest stay reachable.
declare const _seedCustom: CustomConfig<Models>;
const _seed = defineSeed<Models>({
  options: { custom: _seedCustom },
  run: async (c) => {
    type _ClientIsFull = Expect<Eq<typeof c, Client<Models>>>;
    await c.$transaction(async (tx) => {
      await tx.user.create({
        data: {
          name: 'Ada',
          email: 'ada@example.com',
          tags: [],
          settings: { theme: 'dark', notifications: true },
        },
      });
    });
  },
});
type _SeedModule = Expect<Eq<typeof _seed, SeedModule<Models>>>;

// `run` may be sync, and `options` may be absent entirely.
const _bareSeed: SeedModule<Models> = defineSeed<Models>({
  run: (c) => void c.user.findMany({}),
});

// The two members the command supplies are not the module's to set.
defineSeed<Models>({
  options: {
    custom: _seedCustom,
    // @ts-expect-error the connection comes from cosmo.json / --url
    connection: 'postgres://…',
  },
  run: () => {},
});
defineSeed<Models>({
  options: {
    custom: _seedCustom,
    // @ts-expect-error the artifact comes from cosmo.json#metadata
    metadata: _metadata,
  },
  run: () => {},
});

// `options` is checked like `createClient`'s: a model's custom columns must
// all be configured, and unknown members are rejected.
defineSeed<Models>({
  // @ts-expect-error user's resolvers are missing
  options: { custom: { place: _seedCustom.place } },
  run: () => {},
});
defineSeed<Models>({
  // @ts-expect-error no such client option
  options: { custom: _seedCustom, nope: true },
  run: () => {},
});

// A seed module with no `run` is not one.
// @ts-expect-error run is required
defineSeed<Models>({ options: { custom: _seedCustom } });

// ---------------- Row locking (specs/row-locking.md) ---------------------

// `lock` is live on a transaction's clients only — the callback's parameter
// and the manual client — with the bare mode or the object form carrying one
// wait policy. It rides every read shape: findOne, both findMany modes, a
// stream.
void tx.user.findMany({ where: { id: 1 }, lock: 'update' });
void tx.user.findMany({
  lock: { mode: 'no key update', skipLocked: true },
  orderBy: { id: 'asc' },
  page: 1,
  pageSize: 5,
});
void tx.user.findOne({
  where: { id: 1 },
  lock: { mode: 'share', nowait: true },
});
void tx.user.findMany({
  cursor: { id: 1 },
  take: 5,
  orderBy: { id: 'asc' },
  lock: 'key share',
});
void tx.user.findMany({ lock: 'update', stream: true });
void client.$transaction(async (t) => {
  await t.user.findMany({ lock: 'key share' });
});
const lockedRows = await tx.user.findMany({
  lock: 'update',
  select: { id: true },
});
type _lock1 = Expect<Eq<typeof lockedRows, { id: number }[]>>;

// @ts-expect-error lock needs a transaction client
void client.user.findMany({ lock: 'update' });
// @ts-expect-error lock needs a transaction client
void client.user.findOne({ where: { id: 1 }, lock: 'update' });
// @ts-expect-error $primary is not a transaction client either
void client.$primary.user.findMany({ lock: 'update' });
// @ts-expect-error a live query never locks
void tx.user.findMany({ lock: 'update', subscribe: true });
// @ts-expect-error FOR UPDATE and DISTINCT do not mix
void tx.user.findMany({ lock: 'update', distinct: ['id'] });
void tx.user.findMany({
  // @ts-expect-error one wait policy
  lock: { mode: 'update', skipLocked: true, nowait: true },
});
// @ts-expect-error unknown mode
void tx.user.findMany({ lock: 'exclusive' });
// @ts-expect-error unknown lock key
void tx.user.findMany({ lock: { mode: 'update', skip: true } });

// The claim form of the bulk verbs, on any client: `limit` (with an optional
// `orderBy`) and `lock` for the wait policy; the count is still a number,
// and `stream: true` still unlocks a projection.
const claimed: number = await client.user.updateMany({
  where: {},
  data: { name: 'x' },
  limit: 10,
  orderBy: { id: 'asc' },
  lock: { skipLocked: true },
});
void claimed;
void client.user.deleteMany({ where: {}, limit: 5, lock: { nowait: true } });
void client.user.deleteMany({ where: {}, lock: { skipLocked: true } });
void tx.user.updateMany({ where: {}, data: { name: 'x' }, limit: 1 });
void client.user.updateMany({
  where: {},
  data: { name: 'x' },
  limit: 2,
  stream: true,
  select: { id: true },
});
void client.user.updateMany({ where: {}, data: {} });
// @ts-expect-error orderBy on a bulk verb needs limit (one line: B229)
void client.user.updateMany({ where: {}, data: {}, orderBy: { id: 'asc' } });
void client.user.deleteMany({
  where: {},
  // @ts-expect-error one wait policy
  lock: { skipLocked: true, nowait: true },
});
// @ts-expect-error the bulk pick is always FOR UPDATE — no mode
void client.user.deleteMany({ where: {}, lock: { mode: 'update' } });

// ---------------- Relation _count in where (specs/aggregates.md) ---------

// A list relation's filter takes `_count`: a number is "exactly n", the
// operator form takes the number operators, an inner `where` on the target
// and the target's soft-delete flags; it composes with some/none/every.
void client.user.findMany({ where: { Articles: { _count: 3 } } });
void client.user.findMany({ where: { Articles: { _count: { gte: 3 } } } });
void client.user.findMany({
  where: {
    Articles: {
      _count: {
        gte: 3,
        lt: 10,
        where: { title: { contains: 'a' } },
        withDeleted: true,
      },
    },
  },
});
void client.user.findMany({
  where: { Articles: { _count: { eq: 0 }, some: { title: 'x' } } },
});
void client.article.findMany({
  where: { Comments: { _count: { in: [1, 2] } } },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a count is never null
    Articles: { _count: { isNull: true } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error no nested logic inside the count — the parent's AND/OR/NOT do that
    Articles: { _count: { OR: [{ gt: 1 }] } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error unknown key
    Articles: { _count: { gte: 3, bogus: 1 } },
  },
});
void client.article.findMany({
  where: {
    // @ts-expect-error a to-one relation has no count
    User: { _count: 1 },
  },
});

// ---------------- Backlog B46 — tagging is null-preserving ------------------
//
// `null & Tag` is `never`, so a bare-intersection tagger wrapped around
// `Nullable<…>` used to delete the null arm: the *order* of the tags decided
// whether a column was nullable, and `pull`'s own documented house order
// (PKey < Unique < PartitionKey < FKey < Auto < Nullable < carrier, emit.ts)
// is the destroying one. A nullable FK read back non-null, refused `null` on
// create, and could not be set to `null` on update at all — this is the type
// layer contradicting the runtime, which records `nullable: true` and decodes
// `null`. Every tagger now keeps the null outside the intersection, the shape
// `DeletedAt` has always had, so the two orders are the same type.

// Tag-inside and null-inside agree, for every tagger that takes a Type.
type _b46Fk = Expect<
  Eq<Unwrap<FKey<Nullable<Numeric<number>>>>, number | null>
>;
type _b46FkFlip = Expect<
  Eq<
    Unwrap<FKey<Nullable<Numeric<number>>>>,
    Unwrap<Nullable<FKey<Numeric<number>>>>
  >
>;
type _b46Auto = Expect<Eq<Unwrap<Auto<Nullable<Date>>>, Date | null>>;
type _b46Unique = Expect<Eq<Unwrap<Unique<Nullable<string>>>, string | null>>;
type _b46Hidden = Expect<Eq<Unwrap<Hidden<Nullable<string>>>, string | null>>;
type _b46PKey = Expect<Eq<Unwrap<PKey<Nullable<string>>>, string | null>>;
type _b46Json = Expect<
  Eq<Unwrap<Json<Nullable<{ a: number }>>>, { a: number } | null>
>;
type _b46Custom = Expect<Eq<Unwrap<Custom<Nullable<number>>>, number | null>>;
// The whole house-order stack, innermost Nullable, survives.
type _b46Stack = Expect<
  Eq<
    Unwrap<PKey<Unique<PartitionKey<FKey<Auto<Nullable<Numeric<number>>>>>>>>,
    number | null
  >
>;
// A tagger over a non-nullable type gains no null.
type _b46NoSpuriousNull = Expect<
  Eq<Unwrap<FKey<Numeric<number>>>, number>
>;

// Tag *detection* reads through the union — a nullable tagged column still
// classifies as its tag, as a scalar, and as nullable.
interface B46Model {
  id: PKey<Numeric<number>>;
  assigneeId: FKey<Nullable<Numeric<number>>>;
  slug: Unique<Nullable<string>>;
  secret: Hidden<Nullable<string>>;
  seq: Auto<Nullable<Numeric<number>>>;
  bucket: PartitionKey<Nullable<string>>;
}
type _b46Scalars = Expect<
  Eq<
    ScalarKey<B46Model>,
    'id' | 'assigneeId' | 'slug' | 'secret' | 'seq' | 'bucket'
  >
>;
type _b46NoRelations = Expect<Eq<RelationKey<B46Model>, never>>;
type _b46FKeyKey = Expect<Eq<FKeyKey<B46Model>, 'assigneeId'>>;
type _b46AutoKey = Expect<Eq<AutoKey<B46Model>, 'seq'>>;
type _b46UniqueKey = Expect<Eq<UniqueKey<B46Model>, 'slug'>>;
type _b46SingleUniqueKey = Expect<Eq<SingleUniqueKey<B46Model>, 'slug'>>;
type _b46HiddenKey = Expect<Eq<HiddenKey<B46Model>, 'secret'>>;
type _b46PartitionKey = Expect<Eq<PartitionKeyKey<B46Model>, 'bucket'>>;
type _b46PKeyKey = Expect<Eq<PKeyKey<B46Model>, 'id'>>;
type _b46NullableKey = Expect<
  Eq<
    NullableKey<B46Model>,
    'assigneeId' | 'slug' | 'secret' | 'seq' | 'bucket'
  >
>;
// Auto still drops out of the create-side scalar picker.
type _b46ScalarsNoAuto = Expect<
  Eq<
    ScalarKey<B46Model, true>,
    'id' | 'assigneeId' | 'slug' | 'secret' | 'bucket'
  >
>;

// The three surfaces a user actually hits, on a real model: `Comment.parentId`
// is `FKey<Nullable<Numeric<number>>>` — pull's exact spelling.
type _b46Read = Expect<Eq<Result<CommentM>['parentId'], number | null>>;
type _b46ReadSelected = Expect<
  Eq<Result<CommentM, { parentId: true }>['parentId'], number | null>
>;
// Create: `null` is writable, and the column stays optional (nullable scalars
// are optional on create — §4 point 5 above).
void client.comment.create({
  data: { userId: 1, articleId: 1, parentId: null, content: 'c' },
});
void client.comment.create({
  data: { userId: 1, articleId: 1, content: 'c' },
});
// Update: "unassign this row" is spellable. `UpdatePayload`'s comment says the
// disconnect verb was omitted because nulling the raw FK column spells it —
// before this fix, it did not.
void client.comment.update({ where: { id: 1 }, data: { parentId: null } });
void client.comment.update({ where: { id: 1 }, data: { parentId: 2 } });
// …and a non-nullable FK on the same model still refuses null, both ways.
void client.comment.update({
  where: { id: 1 },
  data: {
    // @ts-expect-error articleId is NOT NULL
    articleId: null,
  },
});
void client.comment.create({
  data: {
    userId: 1,
    // @ts-expect-error articleId is NOT NULL
    articleId: null,
    content: 'c',
  },
});

// A nullable tagged column keeps its family's operators (the tag survived, so
// the numeric branch is still the one offered) and filters on null.
void client.comment.findMany({ where: { parentId: { gt: 1 } } });
void client.comment.findMany({ where: { parentId: { isNull: true } } });
void client.comment.findMany({
  where: {
    // @ts-expect-error parentId is numeric, not a string
    parentId: { contains: 'x' },
  },
});

// Hidden-ness survives the flipped order: `Profile.secretNote` is spelled
// `Hidden<Nullable<string>>` in tests/models.ts, and is still out of the
// default projection and still selectable by name (specs/hidden-columns.md).
type _b46HiddenDefault = Expect<Eq<Has<'secretNote', Result<ProfileM>>, false>>;
type _b46HiddenPicked = Expect<
  Eq<Result<ProfileM, { secretNote: true }>['secretNote'], string | null>
>;

// ---------------- Backlog B47 — an optional belongsTo is nullable -----------
//
// `pull` hardcoded `nullable: false` for every derived `belongsTo`
// (relations.ts), so `include: { Parent: true }` on a comment with no parent
// returned `null` while `comment.Parent.content` type-checked. The flag is now
// derived: a belongsTo is optional exactly when any of its FK columns is
// nullable (Postgres MATCH SIMPLE — one NULL member and there is no
// referenced row).

// `Comment.parentId` is nullable ⇒ `Parent` needs a null guard on include…
type _b47Include = Result<
  CommentM,
  undefined,
  undefined,
  { Parent: true }
>['Parent'];
type _b47a = Expect<Eq<null extends _b47Include ? true : false, true>>;
// …and on select, and through a nested select.
type _b47Select = Result<CommentM, { Parent: true }>['Parent'];
type _b47b = Expect<Eq<null extends _b47Select ? true : false, true>>;
type _b47Nested = Result<
  CommentM,
  undefined,
  undefined,
  { Parent: { select: { content: true } } }
>['Parent'];
type _b47c = Expect<Eq<_b47Nested, { content: string } | null>>;

// The sibling belongsTo on the same model, over a NOT NULL FK, gains no null.
type _b47NotNull = Result<
  CommentM,
  undefined,
  undefined,
  { User: true }
>['User'];
type _b47d = Expect<Eq<null extends _b47NotNull ? true : false, false>>;

// ---------------- Backlog B332 — a soft-deletable to-one target ------------
//
// A deleted target reads `null` (specs/soft-delete.md), whatever the FK's
// nullability: `comment.Article.title` compiled and threw on the first
// comment whose article was soft-deleted. The relation is `| null` unless its
// argument says `withDeleted: true`.
type _b332Include = Result<CommentM, undefined, undefined, { Article: true }>[
  'Article'
];
type _b332a = Expect<Eq<null extends _b332Include ? true : false, true>>;
type _b332Select = Result<
  CommentM,
  { Article: { select: { title: true } } }
>['Article'];
type _b332b = Expect<Eq<_b332Select, { title: string } | null>>;
// onlyDeleted keeps it nullable: a live target reads null there.
type _b332Only = Result<
  CommentM,
  { Article: { select: { id: true }; onlyDeleted: true } }
>['Article'];
type _b332c = Expect<Eq<_b332Only, { id: number } | null>>;
// withDeleted reads the row whatever its state.
type _b332With = Result<
  CommentM,
  { Article: { select: { title: true }; withDeleted: true } }
>['Article'];
type _b332d = Expect<Eq<_b332With, { title: string }>>;
type _b332WithInclude = Result<
  CommentM,
  undefined,
  undefined,
  { Article: { withDeleted: true } }
>['Article'];
type _b332e = Expect<
  Eq<null extends _b332WithInclude ? true : false, false>
>;
// Through the client: the narrowing the compiler now asks for.
const _b332Rows = await client.comment.findMany({
  select: { Article: { select: { title: true } } },
});
// @ts-expect-error B332: the article may be soft-deleted
_b332Rows[0].Article.title;
_b332Rows[0].Article?.title;
// A to-many relation is unchanged: a deleted row is simply not in the list.
type _b332f = Expect<
  Eq<
    Result<
      Models['article']['withRelations'],
      { Comments: { select: { id: true } } }
    >['Comments'],
    { id: number }[]
  >
>;

// The relation is still a relation: filtering, ordering and nested writes
// through an optional belongsTo are unchanged.
void client.comment.findMany({ where: { Parent: { content: 'x' } } });
void client.comment.findMany({ orderBy: { Parent: { content: 'asc' } } });
void client.comment.update({
  where: { id: 1 },
  data: { Parent: { connect: { where: { id: 2 } } } },
});
const _b47Rows = await client.comment.findMany({ include: { Parent: true } });
type _b47e = Expect<
  Eq<null extends typeof _b47Rows[number]['Parent'] ? true : false, true>
>;

// ---------------------------------------------------------------------------
// Stored generated columns (specs/generated-columns.md, backlog B52). The
// database computes the value and refuses every write, so `Generated<T>` is
// a read-only column: in results, filters, ordering and `select`, out of
// `CreatePayload` and `UpdatePayload` — including the `Auto` half, which
// `Auto`-tagged columns re-enter through.
type InvoiceM = Models['invoice']['withRelations'];

type _genKeys = Expect<
  Eq<GeneratedKey<InvoiceM>, 'total' | 'reference' | 'slug'>
>;

// Reads keep the carrier and the null, in either tag order.
type _genRow = Result<InvoiceM>;
type _gen1 = Expect<Eq<_genRow['total'], string | null>>;
type _gen2 = Expect<Eq<_genRow['reference'], string | null>>;
type _gen3 = Expect<Eq<_genRow['slug'], string>>;

// A generated column is a column: filter, order and project it.
void client.invoice.findMany({
  where: { total: { gt: '10' }, slug: { startsWith: 'inv-' } },
  orderBy: { reference: 'asc' },
  select: { total: true, slug: true },
});

// …and it keeps every other tag's meaning: `slug` is still a unique
// selector, which is how a generated business key addresses a row.
void client.invoice.findOne({ where: { slug: 'inv-1' } });
void client.invoice.update({ where: { slug: 'inv-1' }, data: { quantity: 2 } });

// Writes: gone from both payloads, the nullable and the plain one alike.
void client.invoice.create({ data: { quantity: 1, unitPrice: '2.00' } });
void client.invoice.create({
  // @ts-expect-error the database computes `total`
  data: { quantity: 1, unitPrice: '2.00', total: '2.00' },
});
void client.invoice.create({
  // @ts-expect-error …and `reference`, whichever order the tags are in
  data: { quantity: 1, unitPrice: '2.00', reference: 'x' },
});
void client.invoice.update({
  where: { id: 1 },
  // @ts-expect-error nor may an update write one
  data: { total: '2.00' },
});
void client.invoice.update({
  where: { id: 1 },
  // @ts-expect-error not even the unique one
  data: { slug: 'inv-2' },
});
type _genCreate = Expect<
  Eq<
    Extract<
      WritableKeys<CreatePayload<InvoiceM>>,
      'total' | 'reference' | 'slug'
    >,
    never
  >
>;
type _genUpdate = Expect<
  Eq<
    Extract<
      WritableKeys<UpdatePayload<InvoiceM>>,
      'total' | 'reference' | 'slug'
    >,
    never
  >
>;
// …and each refusal says why (B174).
type _genWhy = Expect<
  Eq<
    NonNullable<CreatePayload<InvoiceM>['total']>,
    'not writable: Postgres computes this column'
  >
>;

// ---------------------------------------------------------------------------
// Column references (specs/column-refs.md, backlog B99), stage 1: `$ref` in
// `where` — the row itself and up to two to-one hops — in every scalar
// family's identity, ordering, string, `length` and `in` positions, the
// equality shorthand and `nullsEqual`. A path is legal exactly when its
// target's class is the one the position takes; the classes are read off the
// tags. `$outer` / `$root` (stage 2) follow below.

type _refC1 = Expect<Eq<RefClass<Payment['amount']>, 'numeric'>>;
type _refC2 = Expect<Eq<RefClass<Payment['fee']>, 'numeric'>>;
type _refC3 = Expect<Eq<RefClass<Payment['id']>, 'uuid'>>;
type _refC4 = Expect<
  Eq<
    RefClass<Payment['status']>,
    'enum:pending' | 'enum:settled' | 'enum:failed'
  >
>;
type _refC5 = Expect<Eq<RefClass<User['tags']>, 'list:string'>>;
type _refC6 = Expect<Eq<RefClass<User['createdAt']>, 'date'>>;
type _refC7 = Expect<Eq<RefClass<User['resetToken']>, 'string'>>;
type _refC8 = Expect<Eq<RefClass<Payment['receipt']>, 'bytes'>>;
type _refC9 = Expect<Eq<RefClass<Payment['settlesAt']>, 'time'>>;
type _refC10 = Expect<Eq<RefClass<Payment['processingTime']>, 'interval'>>;
// No class, so never a target: Json and Custom.
type _refC11 = Expect<Eq<RefClass<User['settings']>, never>>;
type _refC12 = Expect<Eq<RefClass<User['totalFBFriends']>, never>>;

// Paths: columns of the class, through BelongsTo / HasOne / HasOneThrough,
// two hops at most; never through a to-many or polymorphic relation.
type CommentDates = RefPath<CommentM, 'date'>;
type _refP1 = Expect<Eq<'createdAt' extends CommentDates ? true : false, true>>;
type _refP2 = Expect<
  Eq<'Article.createdAt' extends CommentDates ? true : false, true>
>;
type _refP3 = Expect<
  Eq<'Article.User.createdAt' extends CommentDates ? true : false, true>
>;
type _refP4 = Expect<
  Eq<'Parent.Parent.createdAt' extends CommentDates ? true : false, true>
>;
type _refP5 = Expect<
  Eq<
    'Parent.Parent.Parent.createdAt' extends CommentDates ? true : false,
    false
  >
>;
type _refP6 = Expect<
  Eq<'Replies.createdAt' extends CommentDates ? true : false, false>
>;
type _refP7 = Expect<
  Eq<'Revisions.createdAt' extends CommentDates ? true : false, false>
>;
type _refP8 = Expect<Eq<'content' extends CommentDates ? true : false, false>>;

// Operator values, the same row and hops.
void client.article.findMany({
  where: { updatedAt: { gt: { $ref: 'createdAt' } } },
});
void client.comment.findMany({
  where: { createdAt: { lt: { $ref: 'Article.User.createdAt' } } },
});
void client.article.findMany({
  where: { createdAt: { gt: { $ref: 'Editor.createdAt' } } },
});
void client.user.findMany({ where: { id: { gt: { $ref: 'Profile.age' } } } });
void client.article.findMany({
  where: { createdAt: { NOT: { gt: { $ref: 'updatedAt' } } } },
});
void client.comment.findMany({
  where: {
    // @ts-expect-error three hops: the types offer two
    createdAt: { lt: { $ref: 'Parent.Article.User.createdAt' } },
  },
});
void client.comment.findMany({
  where: {
    // @ts-expect-error no such column
    createdAt: { lt: { $ref: 'nonsense' } },
  },
});
void client.comment.findMany({
  where: {
    // @ts-expect-error a date against text
    createdAt: { lt: { $ref: 'content' } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a Custom column has no SQL value
    name: { eq: { $ref: 'totalFBFriends' } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a Json column has no class
    name: { eq: { $ref: 'settings' } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a to-many relation is no hop
    createdAt: { gt: { $ref: 'Comments.createdAt' } },
  },
});
void client.revision.findMany({
  where: {
    // @ts-expect-error nor is a polymorphic one
    createdAt: { gt: { $ref: 'Record.createdAt' } },
  },
});

// The shorthand and `nullsEqual`, on equality only.
void client.comment.findMany({ where: { userId: { $ref: 'Article.userId' } } });
void client.comment.findMany({
  where: { userId: { $ref: 'Article.userId', nullsEqual: true } },
});
void client.comment.findMany({
  where: { userId: { neq: { $ref: 'Article.userId', nullsEqual: true } } },
});
void client.comment.findMany({
  where: {
    // @ts-expect-error null-safe comparison is equality's
    userId: { lt: { $ref: 'Article.userId', nullsEqual: true } },
  },
});
void client.comment.findMany({
  where: {
    // @ts-expect-error a reference is the whole operand
    userId: { $ref: 'articleId', gt: 5 },
  },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error Bytes has no shorthand, so no reference shorthand
    receipt: { $ref: 'receipt' },
  },
});

// `in` takes one list column; the string operators and `length`.
void client.user.findMany({ where: { name: { in: { $ref: 'tags' } } } });
void client.user.findMany({
  where: {
    // @ts-expect-error `in` takes a list
    name: { in: { $ref: 'email' } },
  },
});
void client.user.findMany({
  where: {
    name: {
      contains: { $ref: 'email' },
      startsWith: { $ref: 'Profile.bio' },
      length: { gt: { $ref: 'Profile.age' } },
    },
  },
});
void client.user.findMany({
  where: { tags: { length: { gt: { $ref: 'id' } } } },
});

// Text ordering (B116): a string, or a string column's reference.
void client.user.findMany({
  where: { name: { gte: 'm', lt: { $ref: 'email' } } },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a string column compares with a string
    name: { gt: 5 },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error …or a string column, not a number column
    name: { lte: { $ref: 'id' } },
  },
});
void client.user.findMany({
  where: { Articles: { _min: { slug: { lt: 'b' } } } },
});

// The other scalar families: enum, decimal, time, interval, bytes, Opaque
// (the same Postgres type), a CustomSql subject.
void client.payment.findMany({ where: { status: { eq: { $ref: 'status' } } } });
void client.payment.findMany({ where: { amount: { gt: { $ref: 'fee' } } } });
void client.payment.findMany({
  where: { settlesAt: { lt: { $ref: 'settlesAt' } } },
});
void client.payment.findMany({
  where: {
    // @ts-expect-error an interval against a time
    processingTime: { eq: { $ref: 'settlesAt' } },
  },
});
void client.payment.findMany({
  where: { receipt: { eq: { $ref: 'receipt' } } },
});
void client.document.findMany({
  where: { handle: { eq: { $ref: 'handle' } } },
});
void client.document.findMany({
  where: {
    // @ts-expect-error ltree against citext
    path: { eq: { $ref: 'handle' } },
  },
});
void client.place.findMany({ where: { nameLength: { gt: { $ref: 'id' } } } });

// Inside a relation filter, `$ref` is the related row.
void client.user.findMany({
  where: {
    Comments: { some: { createdAt: { gt: { $ref: 'Article.createdAt' } } } },
  },
});
void client.user.findMany({
  where: {
    Comments: {
      some: {
        // @ts-expect-error `email` is the user's; here `$ref` is a comment
        content: { eq: { $ref: 'email' } },
      },
    },
  },
});
void client.comment.findMany({
  where: {
    // @ts-expect-error no row encloses a where's top
    userId: { eq: { $outer: 'userId' } },
  },
});

// Bulk mutations filter with references; unique selectors, cursors, JSON
// and pruning take none.
void client.comment.updateMany({
  where: { createdAt: { lt: { $ref: 'Article.createdAt' } } },
  data: { content: 'x' },
});
void client.user.update({
  // @ts-expect-error a unique selector names one row by value
  where: { id: { $ref: 'id' } },
  data: { name: 'x' },
});
void client.user.findMany({
  where: {
    settings: {
      as: 'object',
      where: {
        filter: {
          key: 'theme',
          // @ts-expect-error a document's keys are its own
          condition: { eq: { $ref: 'name' } },
        },
      },
    },
  },
});
// @ts-expect-error pruning takes constants
void client.pageView.findMany({
  pruned: true,
  where: { occurredAt: { gt: { $ref: 'occurredAt' } } },
});

// Direct assignment.
const _refW1: Where<User> = { name: { eq: { $ref: 'email' } } };
const _refW2: Where<User> = {
  // @ts-expect-error no such column
  name: { eq: { $ref: 'nope' } },
};

// Enum classes are per label set; uuid never meets text.
interface RefMood {
  id: PKey<Numeric<number>>;
  now: Enum<'happy' | 'sad'>;
  then: Enum<'happy' | 'sad'>;
  other: Enum<'happy' | 'sad' | 'meh'>;
  key: UUID;
  label: string;
  flag: boolean;
  flag2: Nullable<boolean>;
  keys: ScalarList<string>;
  bytes: Bytes;
  ownerId: FKey<Numeric<number>>;
}
const _refM1: WhereCondition<RefMood> = { now: { eq: { $ref: 'then' } } };
const _refM2: WhereCondition<RefMood> = {
  // @ts-expect-error another label set
  now: { eq: { $ref: 'other' } },
};
const _refM3: WhereCondition<RefMood> = {
  // @ts-expect-error uuid against text
  key: { eq: { $ref: 'label' } },
};
const _refM4: WhereCondition<RefMood> = {
  // @ts-expect-error text against uuid
  label: { eq: { $ref: 'key' } },
};
const _refM5: WhereCondition<RefMood> = { flag: { $ref: 'flag2' } };
const _refM6: WhereCondition<RefMood> = { flag: { neq: { $ref: 'flag2' } } };

// ---------------------------------------------------------------------------
// Column references, stage 2: `$outer` / `$root` (specs/column-refs.md
// "Which row"). Inside a relation filter — `some` / `none` / `every`, a
// to-one filter, a polymorphic arm, `_count`'s `where` — `$outer` is the row
// one level out and `$root` the row the tree filters at its top; an include's
// and a `_count` select's `where` see their parent as `$outer` and are the
// top of their own tree.

void client.user.findMany({
  where: {
    Comments: {
      some: { userId: { eq: { $outer: 'id' } } },
      none: { createdAt: { gt: { $outer: 'Profile.createdAt' } } },
      every: { userId: { $outer: 'id', nullsEqual: true } },
      _count: { where: { userId: { neq: { $outer: 'id' } } }, gt: 1 },
    },
  },
});
void client.comment.findMany({
  where: { User: { createdAt: { lt: { $outer: 'createdAt' } } } },
});
void client.revision.findMany({
  where: { Record: { createdAt: { gt: { $outer: 'createdAt' } } } },
});
// Two levels down `$outer` is the comment, `$root` still the user.
void client.user.findMany({
  where: {
    Comments: {
      some: {
        userId: { $root: 'id' },
        Article: {
          createdAt: { gt: { $root: 'createdAt' } },
          userId: { eq: { $outer: 'userId' } },
          OR: [{ NOT: { updatedAt: { lt: { $root: 'Profile.updatedAt' } } } }],
        },
      },
    },
  },
});
void client.user.findMany({
  include: {
    Comments: {
      where: {
        userId: { eq: { $outer: 'id' } },
        // Inside the include's own relation filter, `$root` is the comment.
        Article: { createdAt: { gt: { $root: 'createdAt' } } },
      },
    },
    _count: {
      select: { Comments: { where: { userId: { eq: { $outer: 'id' } } } } },
    },
  },
});
void client.user.findMany({
  select: {
    id: true,
    Comments: { where: { createdAt: { gt: { $outer: 'createdAt' } } } },
  },
});
const _refO1: Where<User> = {
  Comments: { some: { userId: { eq: { $outer: 'id' } } } },
};

void client.comment.findMany({
  where: {
    // @ts-expect-error at a where's top that row is `$ref`
    userId: { eq: { $root: 'userId' } },
  },
});
void client.user.findMany({
  include: {
    Comments: {
      where: {
        // @ts-expect-error an include's where is the top of its own tree
        userId: { eq: { $root: 'userId' } },
      },
    },
  },
});
void client.user.findMany({
  include: {
    _count: {
      select: {
        Comments: {
          where: {
            // @ts-expect-error so is a _count select's
            userId: { eq: { $root: 'userId' } },
          },
        },
      },
    },
  },
});
void client.user.findMany({
  where: {
    Comments: {
      some: {
        // @ts-expect-error `content` is the comment's; `$outer` is the user
        content: { eq: { $outer: 'content' } },
      },
    },
  },
});
void client.user.findMany({
  where: {
    Comments: {
      some: {
        // @ts-expect-error text against the user's numeric id
        content: { eq: { $outer: 'id' } },
      },
    },
  },
});
void client.user.findMany({
  where: {
    Comments: {
      some: {
        // @ts-expect-error a to-many relation is no hop from `$outer` either
        createdAt: { gt: { $outer: 'Articles.createdAt' } },
      },
    },
  },
});
void client.user.findMany({
  where: {
    Comments: {
      some: {
        // @ts-expect-error a reference carries exactly one key
        userId: { eq: { $ref: 'articleId', $outer: 'id' } },
      },
    },
  },
});
void client.comment.updateMany({
  // @ts-expect-error a bulk mutation's where has no enclosing row
  where: { userId: { eq: { $outer: 'userId' } } },
  data: { content: 'x' },
});
void client.user.update({
  where: { id: 1 },
  data: {
    Comments: {
      update: {
        // @ts-expect-error `$outer` in writes is deferred
        where: { userId: { eq: { $outer: 'id' } } },
        data: { content: 'x' },
      },
    },
  },
});

// ---------------------------------------------------------------------------
// Column references, stage 3: counts and groups (specs/column-refs.md
// "Aggregates and counts"). A relation `_count`'s operand is the owner row's;
// `having`'s `$ref` names a `by` column or an aggregate path, in the class the
// aggregate produces — no hops, no `$outer` / `$root`.

void client.user.findMany({
  where: {
    Comments: { _count: { gt: { $ref: 'id' }, lt: { $ref: 'Profile.age' } } },
  },
});
void client.user.findMany({ where: { Comments: { _count: { $ref: 'id' } } } });
void client.user.findMany({
  where: {
    Comments: {
      _count: {
        where: { userId: { eq: { $outer: 'id' } } },
        gte: { $ref: 'id' },
      },
    },
  },
});
// Inside `some` the owner is the comment; its `$outer` the user.
void client.user.findMany({
  where: {
    Comments: {
      some: {
        Replies: { _count: { gte: { $outer: 'id' }, lt: { $ref: 'id' } } },
      },
    },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a count against text
    Comments: { _count: { gt: { $ref: 'name' } } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error the owner is the top row here: nothing encloses it
    Comments: { _count: { gt: { $outer: 'id' } } },
  },
});

void client.comment.groupBy({
  by: ['userId', 'articleId'],
  having: {
    userId: { eq: { $ref: 'articleId' }, lt: { $ref: '_max.id' } },
    articleId: { $ref: 'userId', nullsEqual: true },
    _count: {
      _all: { gt: { $ref: '_count.parentId' } },
      id: { $ref: '_count._all' },
    },
    _max: { createdAt: { gt: { $ref: '_min.updatedAt' } } },
    _sum: { id: { gt: { $ref: '_avg.parentId' } } },
    OR: [{ NOT: { _avg: { id: { lte: { $ref: 'userId' } } } } }],
  },
});
void client.payment.groupBy({
  by: ['status'],
  having: {
    _sum: { amount: { gt: { $ref: '_sum.fee' } } },
    status: { eq: { $ref: 'status' } },
  },
});
void client.comment.groupBy({
  by: ['userId'],
  having: {
    // @ts-expect-error not a grouped column
    userId: { eq: { $ref: 'articleId' } },
  },
});
void client.comment.groupBy({
  by: ['userId'],
  having: {
    // @ts-expect-error a group has no row to hop from
    userId: { eq: { $ref: 'Article.userId' } },
  },
});
void client.comment.groupBy({
  by: ['userId'],
  having: {
    // @ts-expect-error nor a row around it
    userId: { eq: { $outer: 'userId' } },
  },
});
void client.comment.groupBy({
  by: ['userId'],
  having: {
    // @ts-expect-error a date against a sum
    _max: { createdAt: { gt: { $ref: '_sum.id' } } },
  },
});
void client.comment.groupBy({
  by: ['userId'],
  having: {
    // @ts-expect-error a count against text
    _count: { _all: { gt: { $ref: '_min.content' } } },
  },
});
void client.comment.groupBy({
  by: ['userId'],
  having: {
    // @ts-expect-error text has no sum
    _count: { _all: { gt: { $ref: '_sum.content' } } },
  },
});
void client.comment.groupBy({
  by: ['userId'],
  having: {
    // @ts-expect-error null-safe comparison is equality's
    userId: { gt: { $ref: '_max.id', nullsEqual: true } },
  },
});
// A reference in `having` keeps `Q` inferred: the result stays the query's
// own (before the check type, the query fell back to the by-wide default).
const _refG1 = client.comment.groupBy({
  by: ['userId'],
  _count: { _all: true },
  having: { userId: { lt: { $ref: '_max.id' } } },
});
type _refG1Row = Awaited<typeof _refG1>[number];
type _refG1k = Expect<Eq<keyof _refG1Row, 'userId' | '_count'>>;
type _refG1u = Expect<Eq<_refG1Row['userId'], number>>;

// Column references, stage 4: writes (specs/column-refs.md "Writes"). An
// update value or op operand may name a column of the written row — `$ref`
// only. A NOT NULL column takes only never-null paths: non-nullable
// columns, through required belongs-to hops into models without soft
// delete. Create payloads take none.

void client.comment.update({
  where: { id: 1 },
  data: { content: { $ref: 'User.name' }, parentId: { $ref: 'Parent.id' } },
});
void client.comment.updateMany({
  where: {},
  data: { parentId: { $ref: 'Article.userId' } },
});
void client.user.update({
  where: { id: 1 },
  data: {
    resetToken: { $ref: 'Profile.bio' },
    email: { $ref: 'name' },
    createdAt: { $ref: 'updatedAt' },
  },
});
void client.article.update({
  where: { id: 1 },
  data: { createdAt: { $ref: 'updatedAt' }, title: { $ref: 'slug' } },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error a soft-deleted parent reads as missing: NULL
  data: { content: { $ref: 'Article.slug' } },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error an optional parent may be missing
  data: { content: { $ref: 'Parent.content' } },
});
void client.user.update({
  where: { id: 1 },
  // @ts-expect-error a nullable column into a NOT NULL one
  data: { name: { $ref: 'resetToken' } },
});
void client.user.update({
  where: { id: 1 },
  // @ts-expect-error a HasOne may have no row
  data: { name: { $ref: 'Profile.bio' } },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error a number into text
  data: { content: { $ref: 'id' } },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error data reads its own row only
  data: { content: { $outer: 'content' } },
});

// Numeric ops take a numeric operand, its nullability the column's.
void client.payment.updateMany({
  where: {},
  data: {
    fee: { increment: { $ref: 'fee' } },
    amount: { increment: { $ref: 'fee' }, multiply: '2' },
    status: { $ref: 'status' },
  },
});
void client.payment.updateMany({
  where: {},
  data: { amount: { $ref: 'fee' } },
});
void client.comment.updateMany({
  where: {},
  data: { parentId: { increment: { $ref: 'parentId' } } },
});
void client.comment.updateMany({
  where: {},
  // @ts-expect-error `userId + NULL` is NULL
  data: { userId: { increment: { $ref: 'parentId' } } },
});

// Lists: the whole list for a replacement or `set`, an element or a list
// to `push`, an element to `remove`.
void client.user.update({
  where: { id: 1 },
  data: { tags: { push: { $ref: 'name' }, remove: { $ref: 'email' } } },
});
void client.user.update({
  where: { id: 1 },
  data: { tags: { push: { $ref: 'tags' } } },
});
void client.user.update({ where: { id: 1 }, data: { tags: { $ref: 'tags' } } });
void client.user.update({
  where: { id: 1 },
  data: { tags: { set: { $ref: 'tags' } } },
});
void client.user.update({
  where: { id: 1 },
  // @ts-expect-error `remove` takes an element
  data: { tags: { remove: { $ref: 'tags' } } },
});
void client.user.update({
  where: { id: 1 },
  // @ts-expect-error a number onto a text list
  data: { tags: { push: { $ref: 'id' } } },
});
void client.user.update({
  where: { id: 1 },
  // @ts-expect-error a list's elements are values
  data: { tags: [{ $ref: 'name' }] },
});
void client.user.update({
  where: { id: 1 },
  // @ts-expect-error a Json column takes documents
  data: { settings: { $ref: 'name' } },
});

// Nested payloads read their own rows; the back-reference is no hop there.
void client.user.update({
  where: { id: 1 },
  data: {
    Comments: {
      update: { where: { id: 1 }, data: { content: { $ref: 'content' } } },
    },
  },
});
void client.user.update({
  where: { id: 1 },
  data: {
    Comments: {
      update: {
        where: { id: 1 },
        // @ts-expect-error the nested payload omits `User`
        data: { content: { $ref: 'User.name' } },
      },
    },
  },
});
void client.comment.update({
  where: { id: 1 },
  data: { User: { name: { $ref: 'email' } } },
});
void client.comment.upsert({
  where: { id: 1 },
  update: { content: { $ref: 'User.email' } },
  create: { userId: 1, articleId: 1, content: 'x' },
});
void client.comment.upsert({
  where: { id: 1 },
  update: {},
  // @ts-expect-error a create has no row to read
  create: { userId: 1, articleId: 1, content: { $ref: 'content' } },
});
void client.user.create({
  data: {
    // @ts-expect-error a create has no row to read
    name: { $ref: 'email' },
    email: 'x',
    tags: [],
    settings: { theme: 'a', notifications: true },
  },
});
// A reference in data keeps `Q` inferred: the result is the query's own.
const _refD1 = client.comment.update({
  where: { id: 1 },
  data: { content: { $ref: 'User.name' } },
  select: { id: true },
});
type _refD1k = Expect<Eq<keyof Awaited<typeof _refD1>, 'id'>>;

// Column references, stage 5: the structured families and order operands
// (specs/column-refs.md "Operator coverage", "Order operands"). Lists take a
// list of their elements' class, ranges a range of their flavor (and
// `containsElement` an element), geo columns a geo column of their family
// and SRID with a numeric `dWithin.distance`, vectors a vector of their
// dimensions — an undeclared side meets any — and a tsvector's `query` a
// text column. No shorthand on any of them. `distanceFrom` / `rank` take a
// `$ref` of the order key's row; in a groupBy, a `by` column.

interface RefShop {
  id: PKey<Auto<Numeric<number>>>;
  sizes: ScalarList<number>;
  bigSizes: Nullable<ScalarList<bigint>>;
  labels: ScalarList<string>;
  slot: Int4Range;
  block: Int8Range;
  open: TstzRange;
  qty: Numeric<number>;
  openedAt: Date;
  spot: Geometry<'Point'>;
  area: Geometry<'Polygon', 3857>;
  home: Geography<'Point'>;
  embedding: Vector<3>;
  wide: Vector<4>;
  anyVec: Vector;
  query: string;
  search: TsVector<RefShop, { query: 'A' }>;
}

const _refS1: Where<RefShop> = {
  sizes: {
    contains: { $ref: 'bigSizes' },
    overlap: { $ref: 'sizes' },
    eq: { $ref: 'bigSizes', nullsEqual: true },
    length: { gt: { $ref: 'qty' } },
  },
  slot: {
    overlaps: { $ref: 'slot' },
    neq: { $ref: 'slot', nullsEqual: true },
    containsElement: { $ref: 'qty' },
  },
  open: { containsElement: { $ref: 'openedAt' } },
  spot: {
    within: { $ref: 'spot' },
    dWithin: { from: { $ref: 'spot' }, distance: { $ref: 'qty' } },
  },
  home: { dWithin: { from: { $ref: 'home' }, distance: 10 } },
  embedding: {
    dWithin: { from: { $ref: 'anyVec' }, distance: 1, metric: 'cosine' },
  },
  anyVec: { dWithin: { from: { $ref: 'wide' }, distance: { $ref: 'qty' } } },
  search: { query: { $ref: 'query' } },
};
const _refS2: Where<RefShop> = {
  // @ts-expect-error a list of text against a list of numbers
  sizes: { contains: { $ref: 'labels' } },
};
const _refS3: Where<RefShop> = {
  // @ts-expect-error an element is no list
  sizes: { contains: { $ref: 'qty' } },
};
const _refS4: Where<RefShop> = {
  // @ts-expect-error an int8range is not an int4range
  slot: { overlaps: { $ref: 'block' } },
};
const _refS5: Where<RefShop> = {
  // @ts-expect-error a tstzrange's elements are dates
  open: { containsElement: { $ref: 'qty' } },
};
const _refS6: Where<RefShop> = {
  // @ts-expect-error nullsEqual is for equality
  slot: { overlaps: { $ref: 'slot', nullsEqual: true } },
};
const _refS7: Where<RefShop> = {
  // @ts-expect-error another SRID
  spot: { within: { $ref: 'area' } },
};
const _refS8: Where<RefShop> = {
  // @ts-expect-error geography is not geometry
  spot: { within: { $ref: 'home' } },
};
const _refS9: Where<RefShop> = {
  // @ts-expect-error a distance is a number
  home: { dWithin: { from: { $ref: 'home' }, distance: { $ref: 'query' } } },
};
const _refS10: Where<RefShop> = {
  // @ts-expect-error vector(3) against vector(4)
  embedding: { dWithin: { from: { $ref: 'wide' }, distance: 1 } },
};
const _refS11: Where<RefShop> = {
  // @ts-expect-error a query is text
  search: { query: { $ref: 'qty' } },
};
const _refS12: Where<RefShop> = {
  // @ts-expect-error no shorthand on a list
  sizes: { $ref: 'sizes' },
};
const _refS13: Where<RefShop> = {
  // @ts-expect-error nor on a range
  slot: { $ref: 'slot' },
};
const _refS14: Where<RefShop> = {
  // @ts-expect-error dWithin takes { from, distance }
  spot: { dWithin: { $ref: 'spot' } },
};

// Order operands: the order key's own row, hops included.
const _refOp1: OrderBy<RefShop> = {
  spot: { distanceFrom: { $ref: 'spot' }, dir: 'asc' },
  home: { distanceFrom: { $ref: 'home' }, dir: 'desc' },
  embedding: { distanceFrom: { $ref: 'anyVec' }, dir: 'asc', metric: 'l1' },
  search: { rank: { $ref: 'query' }, dir: 'desc' },
};
const _refOp2: OrderBy<RefShop> = {
  // @ts-expect-error another SRID
  spot: { distanceFrom: { $ref: 'area' }, dir: 'asc' },
};
const _refOp3: OrderBy<RefShop> = {
  // @ts-expect-error an order operand reads its own row
  spot: { distanceFrom: { $outer: 'spot' }, dir: 'asc' },
};
void client.place.findMany({
  where: { location: { covers: { $ref: 'location' } } },
  orderBy: { location: { distanceFrom: { $ref: 'location' }, dir: 'asc' } },
});
void client.place.findMany({
  // @ts-expect-error a 3857 geometry against a 4326 geography
  where: { location: { covers: { $ref: 'footprint' } } },
});
void client.booking.findMany({
  where: {
    seats: { overlaps: { $ref: 'seats' }, containsElement: { $ref: 'id' } },
    period: { containsElement: { $ref: 'createdAt' } },
  },
});
void client.booking.findMany({
  // @ts-expect-error int4range against int8range
  where: { seats: { overlaps: { $ref: 'ticketBlock' } } },
});
void client.document.findMany({
  where: {
    embedding: {
      dWithin: { from: { $ref: 'anyVec' }, distance: { $ref: 'id' } },
    },
  },
});
void client.article.findMany({
  where: { search: { query: { $ref: 'title' } } },
  orderBy: { search: { rank: { $ref: 'User.name' }, dir: 'desc' } },
});
void client.user.findMany({
  where: {
    Comments: { some: { Article: { tags: { contains: { $root: 'tags' } } } } },
  },
});
void client.user.findMany({
  include: {
    Articles: {
      orderBy: {
        // @ts-expect-error an include's order operand has no `$outer`
        search: { rank: { $outer: 'name' }, dir: 'asc' },
      },
    },
  },
});
// A groupBy's order operand names a `by` column; `Q` stays inferred.
const _refGo1 = client.document.groupBy({
  by: ['embedding', 'anyVec'],
  orderBy: { embedding: { distanceFrom: { $ref: 'anyVec' }, dir: 'asc' } },
});
type _refGo1k = Expect<
  Eq<keyof Awaited<typeof _refGo1>[number], 'embedding' | 'anyVec'>
>;
void client.document.groupBy({
  by: ['embedding'],
  // @ts-expect-error not one of the by columns
  orderBy: { embedding: { distanceFrom: { $ref: 'anyVec' }, dir: 'asc' } },
});

// ---------------------------------------------------------------------------
// Relation aggregates (specs/relation-aggregates.md, backlog B102): a list
// relation's filter takes `_avg` / `_sum` (numeric and decimal columns) and
// `_min` / `_max` (every comparable scalar) beside `_count`. Each maps a
// related column to its own operator object minus nested logic, plus the
// rows clause (`where`, soft-delete flags); operands are the owner row's.

const raDate = new Date();
void client.user.findMany({
  where: { Articles: { _avg: { version: { gt: 2 } } } },
});
void client.user.findMany({ where: { Articles: { _sum: { version: 3 } } } });
void client.user.findMany({
  where: {
    Articles: {
      _sum: {
        version: {
          gte: 1,
          lt: 9,
          where: { slug: { startsWith: 'a' } },
          withDeleted: true,
        },
      },
    },
  },
});
void client.user.findMany({
  where: { Articles: { _max: { createdAt: { gt: raDate } } } },
});
void client.user.findMany({
  where: { Articles: { _max: { createdAt: raDate } } },
});
void client.user.findMany({
  where: {
    Articles: {
      _min: { slug: { startsWith: 'a', where: { version: { gt: 1 } } } },
    },
  },
});
// Translated strings order like any string.
void client.user.findMany({ where: { Articles: { _min: { title: 'x' } } } });
// Owner-row references, as an operator operand and as the shorthand.
void client.user.findMany({
  where: { Articles: { _avg: { version: { lt: { $ref: 'id' } } } } },
});
void client.user.findMany({
  where: { Articles: { _sum: { version: { $ref: 'id' } } } },
});
void client.user.findMany({
  where: {
    Articles: { _max: { createdAt: { gt: { $ref: 'createdAt' } } } },
  },
});
// A nullable column and a nullable reference path.
void client.user.findMany({
  where: {
    Comments: { _max: { parentId: { lt: { $ref: 'Profile.age' } } } },
  },
});
// An aggregate can be NULL: no rows, or none with a value.
void client.user.findMany({
  where: { Articles: { _max: { createdAt: { isNull: true } } } },
});
// The rows clause sees the related rows; its `$outer` is the owner.
void client.user.findMany({
  where: {
    Comments: {
      _avg: {
        parentId: { gt: 1, where: { userId: { neq: { $outer: 'id' } } } },
      },
    },
  },
});
// `$root` through a to-one hop: the owner is the article, `$root` the comment.
void client.comment.findMany({
  where: {
    Article: { Comments: { _max: { id: { gt: { $root: 'id' } } } } },
  },
});
void client.user.findMany({
  where: {
    Articles: {
      _count: { gte: 1 },
      _avg: { version: { gt: 1 } },
      some: { slug: 'x' },
    },
  },
});

void client.user.findMany({
  where: {
    // @ts-expect-error `_avg` of a text column
    Articles: { _avg: { slug: { gt: 1 } } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error Postgres has no min(jsonb)
    Articles: { _min: { meta: { equals: {} } } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error no nested logic inside the operator object
    Articles: { _avg: { version: { AND: [{ gt: 1 }] } } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a numeric aggregate against a text reference
    Articles: { _avg: { version: { gt: { $ref: 'name' } } } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error the owner is the top row here: nothing encloses it
    Articles: { _avg: { version: { gt: { $outer: 'id' } } } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error Comment has no DeletedAt column
    Comments: { _avg: { parentId: { gt: 1, withDeleted: true } } },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a reference carries no rows clause
    Articles: { _sum: { version: { $ref: 'id', where: {} } } },
  },
});
void client.article.findMany({
  where: {
    // @ts-expect-error a to-one relation has no aggregate
    User: { _avg: { id: { gt: 1 } } },
  },
});
void client.user.findMany({
  where: {
    Articles: {
      // @ts-expect-error the rows clause names Article's columns
      _avg: { version: { gt: 1, where: { nope: 1 } } },
    },
  },
});
void client.user.findMany({
  where: {
    // @ts-expect-error a Date operand to a numeric aggregate
    Articles: { _avg: { version: { gt: raDate } } },
  },
});

// orderBy: a list relation orders by `_count` or one of the four blocks.
void client.user.findMany({
  orderBy: { Articles: { _max: { createdAt: 'desc' } } },
});
void client.user.findMany({
  orderBy: {
    Articles: {
      _max: { createdAt: { dir: 'desc', nulls: 'last' } },
      _count: 'desc',
    },
  },
});
void client.user.findMany({
  orderBy: { Articles: { _avg: { version: 'asc' } } },
  cursor: { id: 1 },
  take: 10,
});
void client.user.findMany({
  // @ts-expect-error `_avg` of a text column
  orderBy: { Articles: { _avg: { slug: 'asc' } } },
});
void client.article.findMany({
  // @ts-expect-error a to-one relation orders by its columns
  orderBy: { User: { _avg: { id: 'asc' } } },
});

// ---------------------------------------------------------------------------
// Relation aggregates in the projection (specs/relation-aggregates.md
// "Projection", backlog B103): `select` / `include` take `_avg` / `_sum` /
// `_min` / `_max` beside `_count`, `{ select: { <list relation>: { <column>:
// true | <rows clause> } } }` over the filter's column sets. Every value is
// nullable (an empty relation aggregates to NULL); `_avg` is a number (a
// Decimal keeps its string), `_sum` the column's width, `_min` / `_max` its
// type.

const apInclude = client.user.findOne({
  where: { id: 1 },
  include: {
    _avg: { select: { Articles: { version: true } } },
    _sum: { select: { Articles: { version: { where: { slug: 'a' } } } } },
    _min: {
      select: { Articles: { createdAt: true, slug: true, title: true } },
    },
    _max: {
      select: {
        Articles: { createdAt: { withDeleted: true } },
        Comments: { parentId: true },
      },
    },
    _count: { select: { Articles: true } },
  },
});
type ApInclude = NonNullable<Awaited<typeof apInclude>>;
type _ap1 = Expect<
  Eq<ApInclude['_avg'], { Articles: { version: number | null } }>
>;
type _ap2 = Expect<
  Eq<ApInclude['_sum'], { Articles: { version: number | null } }>
>;
type _ap3 = Expect<
  Eq<
    ApInclude['_min'],
    {
      Articles: {
        createdAt: Date | null;
        slug: string | null;
        title: string | null;
      };
    }
  >
>;
type _ap4 = Expect<
  Eq<
    ApInclude['_max'],
    {
      Articles: { createdAt: Date | null };
      Comments: { parentId: number | null };
    }
  >
>;
type _ap5 = Expect<Eq<ApInclude['_count'], { Articles: number }>>;

// In `select`, with `$outer` (the owner) in the rows clause.
const apSelect = client.user.findMany({
  select: {
    id: true,
    _max: {
      select: {
        Articles: { version: { where: { userId: { $outer: 'id' } } } },
      },
    },
  },
});
type _ap6 = Expect<
  Eq<
    Awaited<typeof apSelect>[number],
    { id: number; _max: { Articles: { version: number | null } } }
  >
>;

// Inside an embed.
const apNested = client.user.findMany({
  include: {
    Articles: { include: { _avg: { select: { Comments: { id: true } } } } },
  },
});
type _ap7 = Expect<
  Eq<
    Awaited<typeof apNested>[number]['Articles'][number]['_avg'],
    { Comments: { id: number | null } }
  >
>;

// Decimal and bigint carriers: no fixture model has a list relation to one,
// so a synthetic pair pins them.
interface ApOwner {
  id: PKey<Auto<Numeric<number>>>;
  Lines: HasMany<ApLine, 'Owner'>;
}
interface ApLine {
  id: PKey<Auto<Numeric<number>>>;
  ownerId: FKey<Numeric<number>>;
  amount: Decimal;
  fee: Numeric<bigint>;
  deletedAt: DeletedAt<Date>;
  Owner: BelongsTo<ApOwner, 'id', 'Lines', ApLine, 'ownerId'>;
}
type ApLines = Result<ApOwner, {
  _avg: { select: { Lines: { amount: true; fee: true } } };
  _sum: {
    select: { Lines: { amount: true; fee: { onlyDeleted: true } } };
  };
}>;
type _ap8 = Expect<
  Eq<ApLines['_avg'], { Lines: { amount: string | null; fee: number | null } }>
>;
type _ap9 = Expect<
  Eq<ApLines['_sum'], { Lines: { amount: string | null; fee: bigint | null } }>
>;
const _ap10: Select<ApOwner> = {
  _min: { select: { Lines: { amount: true, fee: true } } },
};
const _ap11: Include<ApOwner> = {
  _max: { select: { Lines: { amount: { where: { fee: { gt: 3n } } } } } },
};

void client.user.findOne({
  include: {
    // @ts-expect-error no `true` shorthand: no column is implied
    _avg: true,
  },
});
void client.user.findOne({
  include: {
    _avg: {
      select: {
        Articles: {
          // @ts-expect-error `_avg` of a text column
          slug: true,
        },
      },
    },
  },
});
void client.user.findOne({
  include: {
    _min: {
      select: {
        Articles: {
          // @ts-expect-error `_min` of a JSON column
          meta: true,
        },
      },
    },
  },
});
void client.user.findOne({
  include: {
    _min: {
      select: {
        // @ts-expect-error a to-one relation has one row: select its column
        Profile: { age: true },
      },
    },
  },
});
void client.comment.findOne({
  include: {
    _max: {
      select: {
        Revisions: {
          // @ts-expect-error withDeleted on a model without DeletedAt
          id: { withDeleted: true },
        },
      },
    },
  },
});
void client.user.findOne({
  include: {
    _max: {
      select: {
        Articles: {
          // @ts-expect-error an unknown column in the rows clause
          version: { where: { nope: 1 } },
        },
      },
    },
  },
});
void client.user.findOne({
  include: {
    _sum: {
      select: {
        Articles: {
          // @ts-expect-error `false` is not a pick
          version: false,
        },
      },
    },
  },
});
void client.user.findOne({
  include: {
    // @ts-expect-error an option beside `select`
    _avg: { select: { Articles: { version: true } }, where: {} },
  },
});

// ---------------------------------------------------------------------------
// The refusals a user reads say why (backlog B174). A `?: never` block
// printed "Type 'number' is not assignable to type 'undefined'"; each of these
// is a string literal the checker prints verbatim instead. `select` beside
// `include` / `omit` stays `never`-blocked: see SelectOmitInclude.
type _why1 = Expect<
  Eq<
    NonNullable<FindOneQuery<User>['withDeleted']>,
    'withDeleted, onlyDeleted and force need a DeletedAt (soft-delete) column, and this model has none'
  >
>;
type _why2 = Expect<
  Eq<
    NonNullable<Extract<UniqueWhere<User>, { id: number }>['email']>,
    'not in this unique where: it names one unique selector (the primary key, a unique column or a whole unique group) and nothing else'
  >
>;
type _why3 = Expect<
  Eq<
    NonNullable<CreatePayload<User>['totalFBFriends']>,
    'not writable: a Custom column is computed when read, never stored'
  >
>;
type _why4 = Expect<
  Eq<
    NonNullable<UpdatePayload<Article>['deletedAt']>,
    'not writable: delete and restore set the soft-delete column'
  >
>;
type _why5 = Expect<
  Eq<
    NonNullable<UpdatePayload<Article>['version']>,
    'not writable: cosmo sets this column on every write'
  >
>;
void client.user.update({
  where: { id: 1 },
  data: {},
  // @ts-expect-error no Version column on user
  ifVersion: 1,
});
void client.article.updateMany({
  where: {},
  data: {},
  // @ts-expect-error a set of rows has no one version
  ifVersion: 1,
});

// Bulk upsert (B255): `createMany({ onConflict: { target, update } })` — the
// target a primary-key or unique property (or a list of them), `update` all
// or named columns; never beside skipDuplicates or a stream.
void client.user.createMany({
  data: [],
  onConflict: { target: 'email', update: 'all' },
});
void client.user.createMany({
  data: [],
  onConflict: { target: ['id'], update: ['name'] },
});
void client.user.createMany({
  data: [],
  // @ts-expect-error name is not a unique
  onConflict: { target: 'name', update: 'all' },
});
void client.user.createMany({
  data: [],
  onConflict: { target: 'id', update: 'all' },
  // @ts-expect-error beside skipDuplicates
  skipDuplicates: true,
});
void client.user.createMany({
  data: [],
  onConflict: { target: 'id', update: 'all' },
  // @ts-expect-error beside a stream
  stream: true,
});

// ---------------------------------------------------------------------------
// Tenant scopes (specs/tenant-scopes.md; backlog B260). A `Tenant<…>` column
// takes its model off the root client; `$scope({ prop: value })` binds one
// tenant, `$unscoped` reaches every tenant's rows. Inside a scope the tenant
// key is optional in every unique selector and in a create, and never
// writable in an update.
import type {
  ScopedClient,
  ScopedTransactionClient,
  ScopeValue,
  Tenancy,
  Tenant,
  TenantKey,
  UnscopedClient,
} from '../src/mod.ts';

interface TenWorkspace {
  (table: never): 'public.workspaces';
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  Tasks: HasMany<TenTask, 'Workspace'>;
}
interface TenTask {
  (table: never): 'public.tasks';
  id: PKey<Auto<Numeric<number>>>;
  workspaceId: Tenant<Unique<FKey<Numeric<number>>, 'wsNumber'>>;
  number: Unique<Numeric<number>, 'wsNumber'>;
  title: string;
  Workspace: BelongsTo<TenWorkspace, 'id', 'Tasks', TenTask, 'workspaceId'>;
}
interface TenMember {
  (table: never): 'public.members';
  workspaceId: Tenant<PKey<Numeric<number>>>;
  userId: PKey<Numeric<number>>;
  role: string;
}
type TenModels = {
  workspace: ModelEntry<TenWorkspace>;
  task: ModelEntry<TenTask>;
  member: ModelEntry<TenMember>;
};
declare const tenDb: Client<TenModels>;

type _ten1 = Expect<Eq<TenantKey<TenTask>, 'workspaceId'>>;
type _ten2 = Expect<Eq<TenantKey<TenWorkspace>, never>>;
type _ten3 = Expect<Eq<ScopeValue<TenModels>, { workspaceId: number }>>;
type _ten4 = Expect<Eq<Tenancy, 'root' | 'scoped' | 'unscoped'>>;
type _ten5 = Expect<
  Eq<
    NonNullable<UpdatePayload<TenTask>['workspaceId']>,
    'not writable: the tenant column — rows never move between tenants through cosmo; $execute does it'
  >
>;

// The root client: untagged models only.
void tenDb.workspace.findMany();
// @ts-expect-error task is tenant-scoped: not on the root client
void tenDb.task.findMany();
const tenScoped: ScopedClient<TenModels> = tenDb.$scope({ workspaceId: 7 });
// @ts-expect-error the tenant value's type
tenDb.$scope({ workspaceId: 'x' });
// @ts-expect-error not the tenant key
tenDb.$scope({ orgId: 7 });

void tenScoped.task.findMany({ where: { title: 'x' } });
// The scope completes a unique group: `number` alone selects one row.
void tenScoped.task.delete({ where: { number: 3 } });
void tenScoped.task.delete({ where: { number: 3, workspaceId: 7 } });
void tenScoped.task.delete({ where: { id: 3 } });
void tenScoped.member.delete({ where: { userId: 3 } });
// @ts-expect-error title is not unique
void tenScoped.task.delete({ where: { title: 'x' } });
// @ts-expect-error id beside number mixes two selectors
void tenScoped.task.delete({ where: { id: 1, number: 3 } });
// @ts-expect-error the tenant key alone selects nothing
void tenScoped.task.delete({ where: { workspaceId: 7 } });
// A create stamps the tenant; naming it is allowed (the guard checks it).
void tenScoped.task.create({ data: { number: 1, title: 'a' } });
void tenScoped.task.create({ data: { number: 1, title: 'a', workspaceId: 7 } });
void tenScoped.task.update({ where: { id: 1 }, data: { title: 'b' } });
// @ts-expect-error the tenant column is not updatable
void tenScoped.task.update({ where: { id: 1 }, data: { workspaceId: 9 } });

// A scoped client has no $scope, $unscoped or $disconnect: it is a view.
// @ts-expect-error no $scope on a scoped client
tenScoped.$scope({ workspaceId: 1 });
// @ts-expect-error no $unscoped on a scoped client
void tenScoped.$unscoped;
// @ts-expect-error the root owns the pool
void tenScoped.$disconnect();
void tenScoped.$primary.task.findMany();
void tenScoped.$transaction(async (tx) => {
  await tx.task.findMany();
  // @ts-expect-error a scoped transaction stays in its scope
  void tx.$scope;
});

void tenDb.$unscoped.task.findMany();
void tenDb.$unscoped.$transaction(async (tx) => {
  await tx.task.findMany();
});
// $unscoped is a view like a scoped client (B321): the lifecycle members are
// the root's — `db.$unscoped.$disconnect()` ended the app's pool.
const tenUnscoped: UnscopedClient<TenModels> = tenDb.$unscoped;
void tenUnscoped.$primary.task.findMany();
void tenUnscoped.$primary.$transaction(async (tx) => await tx.task.findMany());
// @ts-expect-error the root owns the pool
void tenUnscoped.$disconnect();
// @ts-expect-error the root's counters
void tenUnscoped.$metrics();
// @ts-expect-error the root's cache
void tenUnscoped.$cache;
// @ts-expect-error the root's readiness
void tenUnscoped.$ready();
// @ts-expect-error the root's verification
void tenUnscoped.$verify();
// @ts-expect-error no re-scoping from $unscoped
void tenUnscoped.$scope;
void tenDb.$transaction(async (tx) => {
  // @ts-expect-error a root transaction refuses tagged models too
  await tx.task.findMany();
  // A helper names the scoped transaction client (B324).
  const scopedTx: ScopedTransactionClient<TenModels> = tx.$scope({
    workspaceId: 1,
  });
  await scopedTx.task.findMany();
  await tx.$scope({ workspaceId: 1 }).task.findMany();
  await tx.$unscoped.task.findMany();
});
void (async () => {
  const manual = await tenDb.$transaction();
  // @ts-expect-error a manual root transaction refuses them as well
  void manual.task.findMany();
  await manual.$scope({ workspaceId: 1 }).task.findMany();
  await manual.$commit();
});

// A schema without a tenant column has no $scope.
declare const tenPlain: Client<{ workspace: ModelEntry<TenWorkspace> }>;
// @ts-expect-error no $scope without tenancy
void tenPlain.$scope;
void tenPlain.workspace.findMany();

// ---------------------- the database clock (B286) ----------------------
// `{ now: true }` / `{ now: { plus } }` beside a Date on every date-family
// column a payload writes — create (required, optional and Auto halves) and
// update — and nowhere else.
void client.comment.update({
  where: { id: 1 },
  data: { createdAt: { now: true } },
});
void client.comment.updateMany({
  where: {},
  data: { createdAt: { now: { plus: -30_000 } } },
});
void client.comment.create({
  data: {
    userId: 1,
    articleId: 1,
    content: 'c',
    createdAt: { now: { plus: 5_000 } },
  },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error `now` is true or { plus }, never false
  data: { createdAt: { now: false } },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error the offset is milliseconds: plus, a number
  data: { createdAt: { now: { plus: '30 seconds' } } },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error renamed before 1.0 (B326): inputs are bare — `plus`
  data: { createdAt: { now: { plusMs: 30_000 } } },
});
void client.comment.update({
  where: { id: 1 },
  // @ts-expect-error a text column has no database clock
  data: { content: { now: true } },
});
type _now1 = Expect<
  Eq<
    CreatePayload<Models['comment']['withRelations']>['createdAt'],
    Date | DbNow | undefined
  >
>;

// ---------------- B307: JSON patch paths as segment lists ----------------
// A key holding a dot (a domain, an email, a `com.example.flag` setting)
// has no dotted spelling — split on every dot it would land at { a: { b } }
// — so it is reached by a segment list; so is a key that looks like a
// number, which the dotted spelling takes for an array index. An optional
// number-like key satisfies JsonPure (it failed TS2344 through the number
// index signature).
interface PatchPaths {
  id: number;
  flags: Json<{
    'com.example.flag'?: boolean;
    plain: { deep: string; 'a.b': number };
    codes?: { '404'?: string };
    list: { name: string }[];
  }>;
}
const _pp1: UpdatePayload<PatchPaths> = {
  flags: {
    patch: [
      { path: ['com.example.flag'], value: true },
      { path: ['plain', 'a.b'], value: 1 },
      { path: ['codes', '404'], value: 'not found' },
      { path: ['list', 0, 'name'], value: 'x' },
      { path: ['list', 0], value: { name: 'y' } },
      { path: '.plain.deep', value: 'still dotted' },
      { path: '.list.0.name', value: 'an index' },
    ],
  },
};
const _pp2: UpdatePayload<PatchPaths> = {
  // @ts-expect-error a key with a dot has no dotted spelling
  flags: { patch: [{ path: '.com.example.flag', value: true }] },
};
const _pp3: UpdatePayload<PatchPaths> = {
  // @ts-expect-error nor does a path through one
  flags: { patch: [{ path: '.plain.a.b', value: 1 }] },
};
const _pp4: UpdatePayload<PatchPaths> = {
  // @ts-expect-error a number-like key is spelled as a segment list
  flags: { patch: [{ path: '.codes.404', value: 'x' }] },
};
const _pp5: UpdatePayload<PatchPaths> = {
  // @ts-expect-error the value is typed against the list's path too
  flags: { patch: [{ path: ['plain', 'a.b'], value: 'one' }] },
};
const _pp6: UpdatePayload<PatchPaths> = {
  // @ts-expect-error an array index is a number in the list form
  flags: { patch: [{ path: ['list', '0', 'name'], value: 'x' }] },
};
const _pp7: UpdatePayload<PatchPaths> = {
  // @ts-expect-error unknown segments don't exist as a type
  flags: { patch: [{ path: ['nope'], value: 1 }] },
};
type _pp8 = Expect<Eq<{ '404'?: string } extends JsonPure ? 1 : 0, 1>>;

// ---------------- B303: subscribe.every ----------------
// A live query over the clock re-runs on an interval too; the knob is a
// number of milliseconds on every subscribing surface.
void client.comment.count({ subscribe: { every: 5_000 } });
void client.comment.findMany({ subscribe: { every: 1_000, throttle: 50 } });
void client.comment.findOne({ where: { id: 1 }, subscribe: { every: 1 } });
// @ts-expect-error the interval is milliseconds, a number
void client.comment.count({ subscribe: { every: '5s' } });

// ---------------- Round 20: CustomSql in aggregates (B349) and the ----------
// shorthand (B341). An argless expression joins the pickers its carrier
// allows — `_avg` / `_sum` numeric, `_min` / `_max` also string and Date —
// typed like a real column of that carrier; one with args never does.
interface CsBooking {
  (table: never): 'public.bookings';
  id: PKey<Auto<Numeric<number>>>;
  facility: string;
  year: CustomSql<number>;
  big: CustomSql<bigint>;
  label: CustomSql<string>;
  day: CustomSql<Date>;
  score: CustomSql<number, { weight: number }>;
}
declare const csDb: Client<{ booking: ModelEntry<CsBooking> }>;
void (async () => {
  const total = await csDb.booking.aggregate({
    _sum: { year: true, big: true },
    _avg: { year: true },
    _min: { label: true, day: true, year: true },
  });
  type _csa1 = Expect<Eq<typeof total._sum.year, number | null>>;
  type _csa2 = Expect<Eq<typeof total._sum.big, bigint | null>>;
  type _csa3 = Expect<Eq<typeof total._min.day, Date | null>>;
  type _csa4 = Expect<Eq<typeof total._min.label, string | null>>;
  const groups = await csDb.booking.groupBy({
    by: ['facility'],
    _sum: { year: true },
    _max: { day: true },
    having: { _sum: { year: { gt: 10 } }, _max: { year: { lt: 2020 } } },
    orderBy: { _sum: { year: 'desc' } },
  });
  type _csa5 = Expect<Eq<(typeof groups)[number]['_sum']['year'], number>>;
  type _csa6 = Expect<Eq<(typeof groups)[number]['_max']['day'], Date>>;
});
void csDb.booking.aggregate({
  // @ts-expect-error no sum over a string expression
  _sum: { label: true },
});
void csDb.booking.aggregate({
  // @ts-expect-error nor over a Date one
  _avg: { day: true },
});
void csDb.booking.aggregate({
  // @ts-expect-error an args-bearing expression is never aggregated
  _max: { score: true },
});
void csDb.booking.findMany({
  where: { year: 2012, label: 'a', day: new Date(), big: 1n },
});
void csDb.booking.findMany({ where: { day: '2012-09-01' } });
void csDb.booking.findMany({
  where: {
    // @ts-expect-error a Date expression's shorthand is a Date or its text
    day: 5,
  },
});

// ---------------- B342: a key that may be absent is optional in the row ----
// `true` keeps a key required, `false` drops it, and `boolean` or an
// optional key (a conditional spread, a wide `Select<Model>`) makes it
// optional — the runtime takes `false` as "not picked", so a row never
// claims a key it may lack.
type Vid = Models['video']['withRelations'];
declare const pick: boolean;
void (async () => {
  const spread = await client.video.findMany({
    select: { id: true, ...(pick ? { url: true } : {}) },
  });
  type _o1 = Expect<Eq<(typeof spread)[number], { id: number; url?: string }>>;
  // @ts-expect-error the conditionally picked key may be missing
  spread[0].url.length;
  const flag = await client.video.findMany({ select: { id: true, url: pick } });
  type _o2 = Expect<Eq<(typeof flag)[number], { id: number; url?: string }>>;
  const off = await client.video.findMany({ select: { id: true, url: false } });
  type _o3 = Expect<Eq<(typeof off)[number], { id: number }>>;
  const rel = await client.video.findMany({
    select: { id: true, Author: pick, ...(pick ? { _count: true } : {}) },
  });
  type _o4 = Expect<Eq<Has<'Author', (typeof rel)[number]>, true>>;
  type _o5 = Expect<
    Eq<undefined extends (typeof rel)[number]['Author'] ? 1 : 0, 1>
  >;
  type _o6 = Expect<
    Eq<undefined extends (typeof rel)[number]['_count'] ? 1 : 0, 1>
  >;
  const inc = await client.video.findMany({ include: { Author: pick } });
  type _o7 = Expect<
    Eq<undefined extends (typeof inc)[number]['Author'] ? 1 : 0, 1>
  >;
  const sure = await client.video.findMany({ include: { Author: true } });
  type _o8 = Expect<
    Eq<undefined extends (typeof sure)[number]['Author'] ? 1 : 0, 0>
  >;
  const kept = await client.video.findMany({
    omit: { url: pick, title: true },
  });
  type _o9 = Expect<Eq<Has<'title', (typeof kept)[number]>, false>>;
  type _o10 = Expect<
    Eq<undefined extends (typeof kept)[number]['url'] ? 1 : 0, 1>
  >;
  const notOmitted = await client.video.findMany({ omit: { url: false } });
  type _o11 = Expect<Eq<(typeof notOmitted)[number]['url'], string>>;
})();
// A helper taking the wide picker: every key optional, never all present.
function wideSelect(select: Select<Vid>) {
  return client.video.findMany({ select });
}
type WideRow = Awaited<ReturnType<typeof wideSelect>>[number];
type _o12 = Expect<Eq<undefined extends WideRow['url'] ? 1 : 0, 1>>;
type _o13 = Expect<Eq<undefined extends WideRow['Author'] ? 1 : 0, 1>>;
// An options bag's wide include gives optional relations, where it gave
// none.
function wideInclude(opts: { include?: Include<Vid> }) {
  return client.video.findMany({ include: opts.include });
}
type WideInc = Awaited<ReturnType<typeof wideInclude>>[number];
type _o14 = Expect<Eq<Has<'Author', WideInc>, true>>;
type _o15 = Expect<Eq<undefined extends WideInc['Author'] ? 1 : 0, 1>>;
type _o16 = Expect<Eq<WideInc['url'], string>>;
// An include that may be absent leaves its relations uncertain too.
void (async () => {
  const maybe = await client.video.findMany({
    include: pick ? { Author: true } : undefined,
  });
  type _o17 = Expect<
    Eq<undefined extends (typeof maybe)[number]['Author'] ? 1 : 0, 1>
  >;
  // A select that may be absent is the default row or the picked one.
  const either = await client.video.findMany({
    select: pick ? { id: true } : undefined,
  });
  type _o18 = Expect<Eq<Has<'url', (typeof either)[number]>, false>>;
})();
void client.video.findMany({
  // @ts-expect-error a pick is a boolean or an argument object
  select: { id: 1 },
});

// ---------------- B347: code generic over a query piece ----------------
// The recipe: constrain `Q`, take `Exact<Q, Shape>` — the excess-key check
// travels with the type parameter to the helper's call site — cast once
// inside, and return the row the client would have computed.
type VidShape = FindManyQuery<Vid>;
function published<Q extends VidShape>(
  q: Exact<Q, VidShape>,
): QueryPromise<FindManyRow<Vid, Q>[]> {
  const wide = q as VidShape;
  return client.video.findMany({
    ...wide,
    where: { AND: [wide.where ?? {}, { url: { neq: '' } }] },
  }) as never;
}
void (async () => {
  const rows = await published({ select: { id: true, title: true } });
  type _g1 = Expect<Eq<(typeof rows)[number], { id: number; title: string }>>;
  const withAuthor = await published({ include: { Author: true } });
  type _g2 = Expect<Eq<Has<'Author', (typeof withAuthor)[number]>, true>>;
  const plain = await published({});
  type _g3 = Expect<Eq<Has<'url', (typeof plain)[number]>, true>>;
})();
// @ts-expect-error an unknown key is still refused at the helper's call site
void published({ select: { id: true }, bogus: 1 });
// @ts-expect-error and an unknown nested one
void published({ select: { id: true, nope: true } });
// The row types are the client's own.
declare const vq: { select: { id: true; url: boolean } };
type _g4 = Expect<
  Eq<FindManyRow<Vid, typeof vq>, { id: number; url?: string }>
>;
type _g5 = Expect<
  Eq<FindOneRow<Vid, typeof vq>, { id: number; url?: string } | null>
>;
// An `any` query reads `any` rows — no TS2589 / TS2615 on any schema.
// deno-lint-ignore no-explicit-any
declare const anyQuery: any;
void (async () => {
  const many = await client.comment.findMany(anyQuery);
  type _g6 = Expect<Eq<0 extends 1 & (typeof many)[number] ? 1 : 0, 1>>;
  const grouped = await client.comment.groupBy(anyQuery);
  type _g7 = Expect<Eq<0 extends 1 & (typeof grouped)[number] ? 1 : 0, 1>>;
  const one = await client.comment.findOne(anyQuery);
  type _g8 = Expect<Eq<0 extends 1 & typeof one ? 1 : 0, 1>>;
  const counted = await client.comment.count(anyQuery);
  type _g9 = Expect<Eq<typeof counted, number>>;
  void (await client.comment.aggregate(anyQuery));
})();

// ---------------------------------------------------------------------------
// JSON null (B360): a Json shape's own `null` is the document `null`, written
// with the `JsonNull` sentinel; a bare `null` is SQL NULL, which only a
// Nullable column takes. `Json<JsonPure>` on a NOT NULL column used to carry
// a bare `null`, so a payload took it and the database refused it.
import { JsonNull } from '../src/mod.ts';

interface JnDoc {
  id: PKey<Auto<Numeric<number>>>;
  any: Json<JsonPure>;
  maybe: Nullable<Json<JsonPure>>;
  shaped: Json<{ a: number }>;
  shapedOrNull: Json<{ a: number } | null>;
}
declare const jn: Client<{ doc: ModelEntry<JnDoc> }>;
void (async () => {
  await jn.doc.create({
    data: { any: JsonNull, shaped: { a: 1 }, shapedOrNull: JsonNull },
  });
  await jn.doc.create({
    data: { any: 1, maybe: JsonNull, shaped: { a: 1 }, shapedOrNull: null! },
  });
  await jn.doc.create({
    data: { any: [], maybe: null, shaped: { a: 1 }, shapedOrNull: { a: 2 } },
  });
  await jn.doc.create({
    // @ts-expect-error null is SQL NULL, and the column is NOT NULL
    data: { any: null, shaped: { a: 1 }, shapedOrNull: JsonNull },
  });
  await jn.doc.create({
    // @ts-expect-error a NOT NULL json column is required, as any other
    data: { shaped: { a: 1 }, shapedOrNull: JsonNull },
  });
  await jn.doc.create({
    // @ts-expect-error the shape has no document null
    data: { any: 1, shaped: JsonNull, shapedOrNull: JsonNull },
  });
  await jn.doc.update({
    where: { id: 1 },
    data: { any: JsonNull, maybe: null },
  });
  await jn.doc.update({ where: { id: 1 }, data: { maybe: JsonNull } });
  // @ts-expect-error null on a NOT NULL json column, in an update too
  await jn.doc.update({ where: { id: 1 }, data: { any: null } });
  // @ts-expect-error and JsonNull where the shape has none
  await jn.doc.update({ where: { id: 1 }, data: { shaped: JsonNull } });
  // Reads: a JSON null document reads as null, whatever the column.
  const row = (await jn.doc.findOne({ where: { id: 1 } }))!;
  type _jn1 = Expect<Eq<typeof row.any, JsonPure>>;
  type _jn2 = Expect<Eq<typeof row.maybe, JsonPure>>;
  type _jn3 = Expect<Eq<typeof row.shaped, { a: number }>>;
  type _jn4 = Expect<Eq<typeof row.shapedOrNull, { a: number } | null>>;
  await jn.doc.findMany({ where: { any: { isJsonNull: true } } });
})();

// ---------------------------------------------------------------------------
// Per-column codecs (B358, specs/extensible-scalars.md "Codec"). An entry
// narrows a pulled column to `Codec<Name, Carrier, Raw>` through plain
// `extends`; reads and writes speak the carrier, filters are identity only,
// and `createClient` requires a `codecs` entry per name, typed over the
// carrier and the stored form.
import type { Codec, CodecsConfig, ColumnCodec } from '../src/mod.ts';

interface CdPostBase {
  id: PKey<Auto<Numeric<number>>>;
  title: string;
  tags: string;
  meta: Nullable<string>;
  cents: Numeric<number>;
  doc: Json<JsonPure>;
}
class CdMoney {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}
interface CdPost extends CdPostBase {
  tags: Codec<'tagList', string[]>;
  meta: Nullable<Codec<'simpleJson', { a: number }>>;
  cents: Codec<'money', CdMoney, Numeric<number>>;
  doc: Codec<'docBox', { box: JsonPure }, Json<JsonPure>>;
}
type CdModels = { post: ModelEntry<CdPost> };
declare const cd: Client<CdModels>;
void (async () => {
  const row = (await cd.post.findOne({ where: { id: 1 } }))!;
  type _cd1 = Expect<Eq<typeof row.tags, string[]>>;
  type _cd2 = Expect<Eq<typeof row.meta, { a: number } | null>>;
  type _cd3 = Expect<Eq<typeof row.cents, CdMoney>>;
  type _cd4 = Expect<Eq<typeof row.doc, { box: JsonPure }>>;
  await cd.post.create({
    data: { title: 'x', tags: ['a'], cents: new CdMoney(5), doc: { box: 1 } },
  });
  await cd.post.update({
    where: { id: 1 },
    data: { tags: ['b'], meta: null, cents: new CdMoney(1) },
  });
  await cd.post.findMany({
    where: {
      tags: { eq: ['a'] },
      meta: { isNull: true },
      cents: { in: [new CdMoney(1)] },
    },
  });
  // @ts-expect-error identity only: no string operator on the stored text
  await cd.post.findMany({ where: { tags: { contains: 'a' } } });
  // @ts-expect-error no sort
  await cd.post.findMany({ orderBy: { tags: 'asc' } });
  // @ts-expect-error no numeric op on the stored integer
  await cd.post.update({ where: { id: 1 }, data: { cents: { increment: 1 } } });
  // @ts-expect-error no patch on the stored document
  await cd.post.update({ where: { id: 1 }, data: { doc: { patch: [] } } });
  // @ts-expect-error no sum
  await cd.post.aggregate({ _sum: { cents: true } });
  // @ts-expect-error no min
  await cd.post.aggregate({ _min: { tags: true } });
  // @ts-expect-error no group
  await cd.post.groupBy({ by: ['tags'] });
  await cd.post.create({
    // @ts-expect-error the carrier, not the stored form
    data: { title: 'x', tags: 'a,b', cents: new CdMoney(5), doc: { box: 1 } },
  });
})();
declare const cdMetadata: never;
const cdCodecs = {
  tagList: {
    parse: (text: string) => text.split(','),
    serialize: (tags: string[]) => tags.join(','),
  },
  simpleJson: {
    parse: (text: string) => JSON.parse(text) as { a: number },
    serialize: (value: { a: number }) => JSON.stringify(value),
  },
  money: {
    parse: (cents: number) => new CdMoney(cents),
    serialize: (money: CdMoney) => money.cents,
  },
  docBox: {
    parse: (box: JsonPure) => ({ box }),
    serialize: (value: { box: JsonPure }) => value.box,
  },
};
type _cd5 = Expect<
  Eq<CodecsConfig<CdModels>['money'], ColumnCodec<CdMoney, number>>
>;
createClient<CdModels>({
  connection: '',
  metadata: cdMetadata,
  codecs: cdCodecs,
});
// @ts-expect-error a model with a Codec column needs `codecs`
createClient<CdModels>({ connection: '', metadata: cdMetadata });
createClient<CdModels>({
  connection: '',
  metadata: cdMetadata,
  codecs: {
    ...cdCodecs,
    // @ts-expect-error parse takes the stored form, a string here
    tagList: { parse: (n: number) => [String(n)], serialize: () => '' },
  },
});

// ---------------------------------------------------------------------------
// Patching an unnarrowed document (B364). `Json<JsonPure>` — what `pull`
// emits for every json column — made any `patch` TS2589: the path walk
// recursed through JsonPure's string index forever. Under an open subtree
// any path goes, with any document as the value; a narrowed part beside it
// stays typed. And an open object cannot be a whole document with a
// top-level `patch` key, which the runtime reads as the op form.
interface OpenDoc {
  id: PKey<Auto<Numeric<number>>>;
  any: Json<JsonPure>;
  maybe: Nullable<Json<JsonPure>>;
  nested: Json<
    { meta: JsonPure; tags: string[]; bag: Record<string, JsonPure> }
  >;
  rec: Nullable<Json<Record<string, number>>>;
}
declare const od: Client<{ doc: ModelEntry<OpenDoc> }>;
void (async () => {
  await od.doc.update({
    where: { id: 1 },
    data: {
      any: {
        patch: [
          { path: '.a.b', value: 1 },
          { path: ['a', 0, 'x.y'], value: { z: null } },
        ],
      },
      maybe: { patch: [{ path: '.a', value: [1] }] },
      nested: {
        patch: [
          { path: '.meta.x.y', value: 1 },
          { path: ['bag', 'k', 0], value: 'v' },
          { path: '.tags.0', value: 's' },
        ],
      },
    },
  });
  // A `patch` key below the top is only a key.
  await od.doc.create({
    data: {
      any: { a: { patch: 1 } },
      nested: { meta: { patch: 1 }, tags: [], bag: {} },
    },
  });
  await od.doc.update({
    where: { id: 1 },
    // @ts-expect-error a path needs its leading dot
    data: { any: { patch: [{ path: 'a', value: 1 }] } },
  });
  await od.doc.update({
    where: { id: 1 },
    // @ts-expect-error a segment list is non-empty
    data: { any: { patch: [{ path: [], value: 1 }] } },
  });
  await od.doc.update({
    where: { id: 1 },
    // @ts-expect-error the value is a JSON document
    data: { any: { patch: [{ path: '.a', value: new Date() }] } },
  });
  await od.doc.update({
    where: { id: 1 },
    // @ts-expect-error a narrowed key stays typed beside an open one
    data: { nested: { patch: [{ path: '.tags.0', value: 1 }] } },
  });
  await od.doc.update({
    where: { id: 1 },
    // @ts-expect-error and an unknown key of the narrowed part stays unknown
    data: { nested: { patch: [{ path: '.nope', value: 1 }] } },
  });
  await od.doc.create({
    data: {
      // @ts-expect-error a top-level patch key is an op — create refuses it
      any: { patch: [] },
      nested: { meta: 1, tags: [], bag: {} },
    },
  });
  await od.doc.update({
    where: { id: 1 },
    // @ts-expect-error and a Record shape cannot take one either
    data: { rec: { patch: 1 } },
  });
})();

// ---------------- Round 22 (B368, B370, B374, B376) --------------------------
// B368: a list of any family cosmo decodes — enum labels, Dates, decimals as
// strings, bytes, JSON documents, interval/time text — not the array literal.
// B376: `int[][]` is a list of arrays. B374: an Opaque type Postgres has no
// `=` for takes `isNull` alone.
type R22Mood = 'calm' | 'loud';
interface R22Lists {
  id: PKey<Auto<Numeric<number>>>;
  moods: ScalarList<Enum<R22Mood>>;
  days: Nullable<ScalarList<Date>>;
  prices: ScalarList<Decimal>;
  files: ScalarList<Bytes>;
  docs: ScalarList<JsonPure>;
  spans: ScalarList<Interval>;
  grid: ScalarList<number[]>;
  spot: Nullable<Opaque<'point'>>;
  spots: Opaque<'point[]'>;
  title: string;
}
type R22Models = { lists: ModelEntry<R22Lists> };
declare const r22: Client<R22Models>;
type R22Row = Result<R22Lists>;
type _r22a = Expect<Eq<R22Row['moods'], R22Mood[]>>;
type _r22b = Expect<Eq<R22Row['days'], Date[] | null>>;
type _r22c = Expect<Eq<R22Row['prices'], string[]>>;
type _r22d = Expect<Eq<R22Row['files'], Uint8Array[]>>;
type _r22e = Expect<Eq<R22Row['docs'], JsonPure[]>>;
type _r22f = Expect<Eq<R22Row['spans'], string[]>>;
type _r22g = Expect<Eq<R22Row['grid'], number[][]>>;
const _r22Where: Where<R22Lists> = {
  moods: { contains: ['calm'] },
  days: { overlap: [new Date()] },
  files: { contains: [new Uint8Array([1])] },
  docs: { contains: [{ a: 1 }] },
  grid: { contains: [[1, 2]] },
  spot: { isNull: false },
  spots: { isNull: true },
};
const _r22WhereBad1: Where<R22Lists> = {
  // @ts-expect-error an enum list's operators take its labels
  moods: { contains: ['quiet'] },
};
const _r22WhereBad2: Where<R22Lists> = {
  // @ts-expect-error a point has no `=`: no equality operator takes a value
  spot: { eq: '(1,2)' },
};
const _r22WhereBad3: Where<R22Lists> = {
  // @ts-expect-error nor a plain-value shorthand
  spot: '(1,2)',
};
const _r22WhereBad4: Where<R22Lists> = {
  // @ts-expect-error nor `in`, on a point list either
  spots: { in: ['{}'] },
};
const _r22Create: CreatePayload<R22Lists> = {
  moods: ['loud'],
  prices: ['1.10'],
  files: [new Uint8Array([1])],
  docs: [{ a: [1, 2] }, null, 'x'],
  spans: ['1 day'],
  grid: [[1, 2], [3, 4]],
  spots: '{"(1,2)"}',
  title: 't',
};
const _r22Update: UpdatePayload<R22Lists> = {
  moods: { push: 'calm', remove: 'loud' },
  days: { push: new Date() },
  grid: { push: [[5, 6]] },
};

// B370: a delta row always carries the key, even when the projection leaves
// it out; `data` rows stay exactly the projection.
const _r22Live = r22.lists.findMany({
  select: { title: true },
  pageSize: 10,
  subscribe: true,
});
_r22Live.on('delta', ({ added, changed }) => {
  type _r22Added = Expect<
    Eq<typeof added[0]['id'] | typeof changed[0]['id'], number>
  >;
  type _r22AddedTitle = Expect<Eq<typeof added[0]['title'], string>>;
});
_r22Live.on('data', ({ data }) => {
  // @ts-expect-error the data row is the projection
  data[0].id;
});

// ---------------- Lazy bytes (specs/lazy-bytes.md) -------------------------

// A `bytea` column a read carries as a `BytesHandle`: the size, and the
// bytes on demand. Nullable reads `BytesHandle | null`.
interface Upload {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  picture: LazyBytes;
  thumbnail: Nullable<LazyBytes>;
  secret: Hidden<LazyBytes>;
}
type UploadModels = { upload: ModelEntry<Upload> };
declare const lazyClient: Client<UploadModels>;
type _lb1 = Expect<
  Eq<LazyBytesKey<Upload>, 'picture' | 'thumbnail' | 'secret'>
>;
type _lb2 = Expect<
  Eq<
    Result<Upload>,
    {
      id: number;
      name: string;
      picture: BytesHandle;
      thumbnail: BytesHandle | null;
    }
  >
>;
type _lb3 = Expect<
  Eq<Result<Upload, { secret: true }>, { secret: BytesHandle }>
>;
const _lbRow = await lazyClient.upload.findOne({ where: { id: 1 } });
if (_lbRow !== null) {
  const _size: number = _lbRow.picture.size;
  const _stream: ReadableStream<Uint8Array> = _lbRow.picture.stream({
    chunk: 65_536,
  });
  const _slice: Uint8Array = await _lbRow.picture.slice(0, 10);
  const _all: Uint8Array = await _lbRow.picture.bytes();
  // @ts-expect-error nullable: narrow first
  void _lbRow.thumbnail.size;
}
// Filters: whether there is a value, nothing about it.
void lazyClient.upload.findMany({ where: { thumbnail: { isNull: true } } });
void lazyClient.upload.findMany({
  // @ts-expect-error no comparison reads the value
  where: { picture: { eq: new Uint8Array() } },
});
void lazyClient.upload.findMany({
  // @ts-expect-error no plain-value shorthand either
  where: { picture: new Uint8Array() },
});
// No order, distinct or group reads it.
void lazyClient.upload.findMany({
  // @ts-expect-error no sort
  orderBy: { picture: 'asc' },
});
void lazyClient.upload.findMany({
  // @ts-expect-error no distinct
  distinct: ['picture'],
});
type _lb4 = Expect<Eq<'picture' extends GroupByKey<Upload> ? 1 : 0, 0>>;
// Writes take the bytes, a ReadableStream or an AsyncIterable of them.
declare const _lbStream: ReadableStream<Uint8Array>;
async function* _lbChunks(): AsyncIterable<Uint8Array> {
  yield new Uint8Array(1);
}
void lazyClient.upload.create({
  data: {
    name: 'a',
    picture: new Uint8Array(3),
    thumbnail: null,
    secret: _lbStream,
  },
});
void lazyClient.upload.update({
  where: { id: 1 },
  data: { picture: _lbChunks() },
});
void lazyClient.upload.create({
  data: {
    name: 'a',
    // @ts-expect-error a string is not bytes
    picture: 'abc',
    secret: new Uint8Array(),
  },
});
void lazyClient.upload.create({
  data: {
    name: 'a',
    // @ts-expect-error not nullable
    picture: null,
    secret: new Uint8Array(),
  },
});
