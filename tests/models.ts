import type {
  Auto,
  BelongsTo,
  Bytes,
  Custom,
  CustomSql,
  DateRange,
  Decimal,
  DeletedAt,
  Enum,
  FKey,
  Generated,
  GeoArg,
  Geography,
  Geometry,
  HasMany,
  HasManyThrough,
  HasOne,
  HasOneThrough,
  Hidden,
  I18nTable,
  Int4Range,
  Int8Range,
  Interval,
  Json,
  MaterializedView,
  Nullable,
  Numeric,
  NumRange,
  Opaque,
  PartitionKey,
  PKey,
  ScalarList,
  ScalarPart,
  Time,
  TsRange,
  TstzRange,
  TsVector,
  Unique,
  UnwrapModel,
  UpdatedAt,
  UUID,
  Vector,
  Version,
  View,
} from '../src/types/mod.ts';

interface User {
  id: PKey<Auto<Numeric<number>>>;

  name: string;
  email: Unique<string>;
  totalFBFriends: Custom<number>; // Total facebook friends, fetch from Facebook API
  // Args-bearing app resolver (specs/custom-columns.md): select must pass
  // { args: { withUserId } }; resolvers batch (one call per query).
  mutualFriends: Custom<number, { withUserId: number }>;
  tags: ScalarList<string>;
  settings: Json<{
    theme: string;
    notifications: boolean;
  }>;
  // A hidden column (specs/hidden-columns.md): filters, sorts and writes
  // like any other, but no default projection reads it.
  resetToken: Nullable<Hidden<string>>;

  createdAt: Auto<Date>;
  updatedAt: Auto<Date>;

  Profile: HasOne<Nullable<Profile>, 'User'>;
  Articles: HasMany<Article, 'User'>;
  Comments: HasMany<Comment, 'User'>;
  Videos: HasMany<Video, 'Author'>;
  Friends: HasManyThrough<
    User,
    'id',
    'FriendsReverse',
    FriendShip,
    'userId' | 'friendId'
  >;
  FriendsReverse: HasManyThrough<
    User,
    'id',
    'Friends',
    FriendShip,
    'friendId' | 'userId'
  >;

  FriendShips: HasMany<FriendShip, 'User'>;
  FriendShipsRef: HasMany<FriendShip, 'Friend'>;
  EditorAssignments: HasMany<Assignment, 'Editor'>;
}

interface FriendShip {
  userId: PKey<FKey<Numeric<number>>>;
  friendId: PKey<FKey<Numeric<number>>>;

  User: BelongsTo<User, 'id', 'FriendShips', FriendShip, 'userId'>;
  Friend: BelongsTo<User, 'id', 'FriendShipsRef', FriendShip, 'friendId'>;

  createdAt: Auto<Date>;
}

// The Article/Editor HasOneThrough join row: articleId is itself the PK, so
// Postgres enforces at most one assignment per article — the "has one" side
// of the relation is a real constraint, not just a typing convention.
interface Assignment {
  articleId: PKey<FKey<Numeric<number>>>;
  editorId: FKey<Numeric<number>>;
  note: Nullable<string>;

  Article: BelongsTo<Article, 'id', 'Editor', Assignment, 'articleId'>;
  Editor: BelongsTo<User, 'id', 'EditorAssignments', Assignment, 'editorId'>;

  createdAt: Auto<Date>;
}

interface Profile {
  id: PKey<FKey<Numeric<number>>>;

  age: Nullable<Numeric<number>>;
  bio: Nullable<string>;
  image: Nullable<string>;
  // Hidden on the far side of a relation: `include: { Profile: true }` takes
  // the default shape, so it drops this too. Spelled tag-outside-null, the
  // order `pull` emits — interchangeable with `User.resetToken`'s
  // `Nullable<Hidden<…>>` now that tagging preserves the null arm (B46).
  secretNote: Hidden<Nullable<string>>;

  createdAt: Auto<Date>;
  updatedAt: Auto<Date>;

  User: BelongsTo<User, 'id', 'Profile', Profile, 'id'>;
}

// The i18n example (specs/i18n.md): title/meta/content are declared here as
// ordinary columns but are virtual — in the database they live in ArticleI18n
// (see the derived type below the interface). Translated columns can't carry
// Unique (per-lang uniqueness isn't expressible), so the compound-unique
// example lives on Video now.
interface Article {
  id: PKey<Auto<Numeric<number>>>;
  userId: FKey<Numeric<number>>;

  title: string; // virtual — lives in ArticleI18n
  slug: Unique<string>;
  tags: ScalarList<string>;
  meta: Json<{
    description: string;
    keywords: string[];
  }>; // virtual
  content: string; // virtual
  // Full-text search (specs/full-text-search.md) over translated sources: the
  // tsvector lives on ArticleI18n per translation row, stemmed by each row's
  // lang; queries search the lang-resolved row.
  search: TsVector<Article, { title: 'A'; content: 'B' }>;

  createdAt: Auto<Date>;
  // cosmo-maintained (specs/timestamps-versions.md): the stamp advances and
  // the counter increments on every create/update cosmo compiles; `ifVersion`
  // guards the singular verbs.
  updatedAt: UpdatedAt<Date>;
  version: Version<number>;
  // Soft-deletable (specs/soft-delete.md): reads exclude deleted rows by
  // default, delete is soft, restore/restoreMany appear on the client.
  deletedAt: DeletedAt<Date>;

  User: BelongsTo<User, 'id', 'Articles', Article, 'userId'>;
  Comments: HasMany<Comment, 'Article'>;
  Revisions: HasMany<Revision, 'Record'>;
  // HasOneThrough (audit coverage gap — the one relation tag with no model
  // anywhere): each Article has at most one currently-assigned Editor, reached
  // through the Assignment join row rather than a direct FK. Nullable like
  // User.Profile (HasOne) — an unassigned article has no Assignment row.
  Editor: HasOneThrough<
    Nullable<User>,
    'id',
    'EditorAssignments',
    Assignment,
    'articleId' | 'editorId'
  >;
}

// The derived translation table (specs/i18n.md): { lang, articleId, title,
// meta, content }, PK'd on (articleId, lang). Runtime pairs it by name
// (`ArticleI18n`); the type layer consumes only the registration entry below.
type ArticleI18n = I18nTable<
  Article,
  'title' | 'meta' | 'content',
  'articleId'
>;

interface Video {
  id: PKey<Auto<Numeric<number>>>;
  // (authorId, title) form one compound UNIQUE constraint via the shared
  // label (specs/unique.md).
  authorId: Unique<FKey<Numeric<number>>, 'authorTitle'>;

  title: Unique<string, 'authorTitle'>;
  url: string;
  meta: Json<{
    description: string;
    keywords: string[];
  }>;
  // Untranslated search column (specs/full-text-search.md): a stored generated
  // tsvector over a branded-string source and a jsonb source.
  search: TsVector<Video, { title: 'A'; meta: 'C' }>;

  createdAt: Auto<Date>;
  updatedAt: Auto<Date>;

  Author: BelongsTo<User, 'id', 'Videos', Video, 'authorId'>;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Comment {
  id: PKey<Auto<Numeric<number>>>;
  userId: FKey<Numeric<number>>;
  articleId: FKey<Numeric<number>>;
  parentId: FKey<Nullable<Numeric<number>>>;

  content: string;

  createdAt: Auto<Date>;
  updatedAt: Auto<Date>;

  User: BelongsTo<User, 'id', 'Comments', Comment, 'userId'>;
  Article: BelongsTo<Article, 'id', 'Comments', Comment, 'articleId'>;
  // Optional because `parentId` is nullable — a top-level comment has no
  // parent row, and `pull` derives the `Nullable<…>` from the FK column
  // (backlog B47).
  Parent: BelongsTo<Nullable<Comment>, 'id', 'Replies', Comment, 'parentId'>;
  Replies: HasMany<Comment, 'Parent'>;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Revision {
  id: PKey<Auto<Numeric<number>>>;
  // A native Postgres enum column (specs/enums.md): identity-only,
  // member-typed filtering.
  entity: Enum<RevisionTable>;

  data: Json<{
    comment: string;
  }>;

  createdAt: Auto<Date>;

  // Polymorphic discriminator (specs/polymorphic-relations.md): `entity`'s value picks which of
  // Article/Video/Comment `Record` resolves to on a fetched row, so
  // `row.entity === 'Article'` narrows `row.Record` to Article specifically.
  Record: BelongsTo<
    Article | Video | Comment,
    'id',
    'Revisions',
    Revision,
    'id',
    'entity',
    {
      Article: Article;
      Video: Video;
      Comment: Comment;
      // Two values share Comment's arm: a revision created through
      // `Comment.Revisions` must say which (B105).
      'legacy-note': Comment;
    }
  >;
}

enum RevisionTable {
  Article = 'Article',
  Video = 'Video',
  Comment = 'Comment',
  LegacyNote = 'legacy-note',
}

// The scalar families (specs/scalars.md): uuid PK (DB-generated), exact
// decimal (string-carried), bigint via Numeric<bigint>, bytea, interval,
// time — plus an Enum over a literal union (specs/enums.md).
interface Payment {
  id: PKey<Auto<UUID>>; // uuid PRIMARY KEY DEFAULT gen_random_uuid()

  amount: Decimal; // numeric — exact, string-carried
  fee: Numeric<bigint>; // bigint
  receipt: Nullable<Bytes>; // bytea
  processingTime: Interval; // interval
  settlesAt: Time; // time without time zone
  status: Enum<'pending' | 'settled' | 'failed'>;

  createdAt: Auto<Date>;
}

// PostGIS (specs/postgis.md): a GPS point as geography (meters-based
// dWithin, SRID defaults to 4326) and a planar footprint as geometry in a
// projected SRID (distances in SRID units — meters for 3857).
interface Place {
  id: PKey<Auto<Numeric<number>>>;

  name: string;
  location: Geography<'Point'>; // geography(Point, 4326)
  footprint: Nullable<Geometry<'Polygon', 3857>>; // geometry(Polygon, 3857)
  // SQL-expression custom column (specs/custom-columns.md): the computed
  // distance postgis.md deferred here — ST_Distance(location, args.from),
  // selectable / filterable / orderable, args required at each site.
  distance: CustomSql<number, { from: GeoArg<4326> }>;
  // Args-less CustomSql (the other custom-columns.md flavor, previously with
  // no instance anywhere): char_length(name) — no args, full select/where/
  // orderBy surface like any column.
  nameLength: CustomSql<number>;

  createdAt: Auto<Date>;
}

// Range columns (specs/ranges.md): typed bounds objects over all six built-in
// Postgres range types — a tstzrange stay, an int4range seat block, a
// Decimal-carried numrange price band, a bigint-keyed ticket-serial block
// (the only bigint-element range), and a naive-local tsrange door schedule
// alongside the tz-aware stay.
interface Booking {
  id: PKey<Auto<Numeric<number>>>;

  period: TstzRange; // tstzrange
  seats: Int4Range; // int4range
  price: Nullable<NumRange>; // numrange — string-carried bounds (Decimal)
  stay: DateRange; // daterange
  ticketBlock: Int8Range; // int8range — bigserial ticket-id block, bigint bounds
  localWindow: TsRange; // tsrange — naive local wall-clock door schedule, no tz

  createdAt: Auto<Date>;
}

// A plain view (specs/views.md): read-only client, PKey tagged so cursor
// pagination stays available.
interface ArticleStats {
  articleId: PKey<Numeric<number>>;
  title: string;
  commentCount: Numeric<number>;
}

// A materialized view: read-only client plus $refresh.
interface TrendingArticle {
  articleId: PKey<Numeric<number>>;
  title: string;
  score: Numeric<number>;
}

// A partitioned table (specs/partitions.md): `occurredAt` is both in the PK
// (Postgres requires unique constraints to contain the partition key) and the
// partition key.
interface PageView {
  id: PKey<Auto<Numeric<number>>>;
  occurredAt: PKey<PartitionKey<Date>>;

  path: string;
  userId: Nullable<Numeric<number>>;
}

// Extensible scalars (specs/extensible-scalars.md): Opaque columns of types
// cosmo has no family for — text-carried, pull's default spelling (a codec-
// narrowed carrier lives in a local model in type-tests.ts, so the shared
// registry needs no `scalars`) — and pgvector columns, dimensioned and bare.
interface Document {
  id: PKey<Auto<Numeric<number>>>;
  handle: Unique<Opaque<'citext'>>;
  path: Opaque<'ltree'>;
  blob: Nullable<Opaque<'xml'>>;
  embedding: Nullable<Vector<3>>;
  anyVec: Vector;
  createdAt: Auto<Date>;
}

// A column in more than one unique constraint: `workspaceId` is in both
// compound groups and `slug` is its own single-column unique beside one of
// them, so each tag carries a union of labels (specs/unique.md; B49). The
// e2e fixture's `tickets` table is the same shape.
interface Ticket {
  id: PKey<Auto<Numeric<number>>>;
  workspaceId: Unique<
    Numeric<number>,
    'ticketWorkspaceNumber' | 'ticketWorkspaceSlug'
  >;
  number: Unique<Numeric<number>, 'ticketWorkspaceNumber'>;
  slug: Unique<string, '' | 'ticketWorkspaceSlug'>;
  title: string;
}

// Stored generated columns (specs/generated-columns.md, backlog B52): the
// database computes them, so no payload may write one. Both tag orders are
// spelled, like the nullable columns above — a tagger never decides
// nullability (B46).
interface Invoice {
  id: PKey<Auto<Numeric<number>>>;
  quantity: Numeric<number>;
  unitPrice: Decimal;
  total: Generated<Nullable<Decimal>>;
  reference: Nullable<Generated<string>>;
  slug: Generated<Unique<string>>;
}

export type Models = {
  user: {
    base: ScalarPart<User>;
    unwrapped: UnwrapModel<ScalarPart<User>>;
    withRelations: User;
  };
  friendShip: {
    base: ScalarPart<FriendShip>;
    unwrapped: UnwrapModel<ScalarPart<FriendShip>>;
    withRelations: FriendShip;
  };
  assignment: {
    base: ScalarPart<Assignment>;
    unwrapped: UnwrapModel<ScalarPart<Assignment>>;
    withRelations: Assignment;
  };
  profile: {
    base: ScalarPart<Profile>;
    unwrapped: UnwrapModel<ScalarPart<Profile>>;
    withRelations: Profile;
  };
  article: {
    base: ScalarPart<Article>;
    unwrapped: UnwrapModel<ScalarPart<Article>>;
    withRelations: Article;
    i18n: ArticleI18n;
  };
  video: {
    base: ScalarPart<Video>;
    unwrapped: UnwrapModel<ScalarPart<Video>>;
    withRelations: Video;
  };
  comment: {
    base: ScalarPart<Comment>;
    unwrapped: UnwrapModel<ScalarPart<Comment>>;
    withRelations: Comment;
  };
  revision: {
    base: ScalarPart<Revision>;
    unwrapped: UnwrapModel<ScalarPart<Revision>>;
    withRelations: Revision;
  };
  payment: {
    base: ScalarPart<Payment>;
    unwrapped: UnwrapModel<ScalarPart<Payment>>;
    withRelations: Payment;
  };
  place: {
    base: ScalarPart<Place>;
    unwrapped: UnwrapModel<ScalarPart<Place>>;
    withRelations: Place;
  };
  booking: {
    base: ScalarPart<Booking>;
    unwrapped: UnwrapModel<ScalarPart<Booking>>;
    withRelations: Booking;
  };
  articleStats: {
    base: ScalarPart<ArticleStats>;
    unwrapped: UnwrapModel<ScalarPart<ArticleStats>>;
    withRelations: View<ArticleStats>;
  };
  trendingArticle: {
    base: ScalarPart<TrendingArticle>;
    unwrapped: UnwrapModel<ScalarPart<TrendingArticle>>;
    withRelations: MaterializedView<TrendingArticle>;
  };
  pageView: {
    base: ScalarPart<PageView>;
    unwrapped: UnwrapModel<ScalarPart<PageView>>;
    withRelations: PageView;
  };
  document: {
    base: ScalarPart<Document>;
    unwrapped: UnwrapModel<ScalarPart<Document>>;
    withRelations: Document;
  };
  ticket: {
    base: ScalarPart<Ticket>;
    unwrapped: UnwrapModel<ScalarPart<Ticket>>;
    withRelations: Ticket;
  };
  invoice: {
    base: ScalarPart<Invoice>;
    unwrapped: UnwrapModel<ScalarPart<Invoice>>;
    withRelations: Invoice;
  };
};
