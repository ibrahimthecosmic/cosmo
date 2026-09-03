// The pull/entry split, as a type-test fixture (backlog B1). `tests/models.ts`
// hand-writes models whose relations already point at the final interfaces;
// a real project has `cosmo pull` emit `*Base` interfaces whose relations
// point at other `*Base` interfaces, and a user-owned entry file that extends
// them with what the database cannot know. The client must see the entry
// models through every relation — that is what `ClientModel` resolves and
// what the B1 section of `type-tests.ts` pins against this file.
import type {
  Auto,
  BelongsTo,
  Custom,
  DeletedAt,
  Enum,
  FKey,
  HasMany,
  HasManyThrough,
  HasOne,
  I18nTable,
  Json,
  JsonPure,
  ModelEntry,
  Nullable,
  Numeric,
  PKey,
  ScalarList,
  Unique,
} from '../src/types/mod.ts';

// ---------------- what `cosmo pull` emits ----------------

export interface AuthorsBase {
  id: PKey<Auto<Numeric<number>>>;
  email: Unique<string>;
  name: string;
  createdAt: Auto<Date>;

  Comments: HasMany<CommentsBase, 'Author'>;
  Posts: HasMany<PostsBase, 'Author'>;
  Profile: HasOne<Nullable<ProfilesBase>, 'Author'>;
}

export interface ProfilesBase {
  id: PKey<Auto<Numeric<number>>>;
  authorId: FKey<Numeric<number>>;
  bio: Nullable<string>;

  Author: BelongsTo<AuthorsBase, 'id', 'Profile', ProfilesBase, 'authorId'>;
}

export interface CommentsBase {
  id: PKey<Auto<Numeric<number>>>;
  postId: FKey<Numeric<number>>;
  authorId: FKey<Numeric<number>>;
  body: string;
  createdAt: Auto<Date>;

  Author: BelongsTo<AuthorsBase, 'id', 'Comments', CommentsBase, 'authorId'>;
  Post: BelongsTo<PostsBase, 'id', 'Comments', CommentsBase, 'postId'>;
  Revisions: HasMany<RevisionsBase, 'Record'>;
}

export interface PostsBase {
  id: PKey<Auto<Numeric<number>>>;
  authorId: FKey<Numeric<number>>;
  slug: Unique<string>;
  tags: Auto<ScalarList<string>>;
  meta: Auto<Json<JsonPure>>;
  publishedAt: Nullable<Date>;
  deletedAt: Nullable<Date>;
  createdAt: Auto<Date>;

  Author: BelongsTo<AuthorsBase, 'id', 'Posts', PostsBase, 'authorId'>;
  Comments: HasMany<CommentsBase, 'Post'>;
  PostsI18ns: HasMany<PostsI18nBase, 'Post'>;
  PostTags: HasMany<PostTagsBase, 'Post'>;
  Tags: HasManyThrough<
    TagsBase,
    'id',
    'Posts',
    PostTagsBase,
    'postId' | 'tagId'
  >;
  Revisions: HasMany<RevisionsBase, 'Record'>;
}

// The derived i18n table: pulled like any table, but never registered — the
// entry file declares the translated columns on the parent instead.
export interface PostsI18nBase {
  postId: PKey<FKey<Numeric<number>>>;
  lang: PKey<string>;
  title: string;
  body: string;

  Post: BelongsTo<PostsBase, 'id', 'PostsI18ns', PostsI18nBase, 'postId'>;
}

export interface TagsBase {
  id: PKey<Auto<Numeric<number>>>;
  slug: Unique<string>;

  PostTags: HasMany<PostTagsBase, 'Tag'>;
  Posts: HasManyThrough<
    PostsBase,
    'id',
    'Tags',
    PostTagsBase,
    'tagId' | 'postId'
  >;
  TagsI18ns: HasMany<TagsI18nBase, 'Tag'>;
}

export interface TagsI18nBase {
  tagId: PKey<FKey<Numeric<number>>>;
  lang: PKey<string>;
  label: string;

  Tag: BelongsTo<TagsBase, 'id', 'TagsI18ns', TagsI18nBase, 'tagId'>;
}

export interface PostTagsBase {
  postId: PKey<FKey<Numeric<number>>>;
  tagId: PKey<FKey<Numeric<number>>>;

  Post: BelongsTo<PostsBase, 'id', 'PostTags', PostTagsBase, 'postId'>;
  Tag: BelongsTo<TagsBase, 'id', 'PostTags', PostTagsBase, 'tagId'>;
}

// A polymorphic target (specs/polymorphic-relations.md): both members and the
// DiscMap values are `*Base` references, each resolved on its own.
export interface RevisionsBase {
  id: PKey<Auto<Numeric<number>>>;
  entity: Enum<'Post' | 'Comment'>;
  recordId: FKey<Numeric<number>>;
  note: string;

  Record: BelongsTo<
    PostsBase | CommentsBase,
    'id',
    'Revisions',
    RevisionsBase,
    'recordId',
    'entity',
    { Post: PostsBase; Comment: CommentsBase }
  >;
}

// ---------------- the user-owned entry file ----------------

export interface Author extends AuthorsBase {}

export interface Profile extends ProfilesBase {
  // An app-resolved column (specs/custom-columns.md) on a related model.
  gravatar: Custom<string>;
}

export interface Comment extends CommentsBase {}

export interface Post extends PostsBase {
  // Narrow the JSONB column to its real shape.
  meta: Auto<Json<{ readingMinutes?: number; cover?: string }>>;
  // Elect the soft-delete marker (specs/soft-delete.md).
  deletedAt: DeletedAt<Date>;
  // Translated columns live on the parent (specs/i18n.md).
  title: string;
  body: string;
}
export type PostI18n = I18nTable<Post, 'title' | 'body', 'postId'>;

export interface Tag extends TagsBase {
  label: string;
}
export type TagI18n = I18nTable<Tag, 'label', 'tagId'>;

export interface PostTag extends PostTagsBase {}

export interface Revision extends RevisionsBase {}

export type SplitModels = {
  author: ModelEntry<Author>;
  profile: ModelEntry<Profile>;
  comment: ModelEntry<Comment>;
  post: ModelEntry<Post, PostI18n>;
  tag: ModelEntry<Tag, TagI18n>;
  postTag: ModelEntry<PostTag>;
  revision: ModelEntry<Revision>;
};

// ---------------- a tie ----------------
//
// Two tables with the same columns and the same relations (both targets of
// one polymorphic `Owner`): each entry model is assignable to the other's
// base, so neither base has a unique registered match. Resolution keeps the
// declared `*Base` target — exactly the pre-B1 view — and the entry file's
// redeclaration is the escape hatch (`TieFixedModels`).

export interface LinksBase {
  id: PKey<Auto<Numeric<number>>>;
  kind: Enum<'Left' | 'Right'>;
  ownerId: FKey<Numeric<number>>;

  Owner: BelongsTo<
    LeftBase | RightBase,
    'id',
    'Links',
    LinksBase,
    'ownerId',
    'kind',
    { Left: LeftBase; Right: RightBase }
  >;
}
export interface LeftBase {
  id: PKey<Auto<Numeric<number>>>;
  name: string;

  Links: HasMany<LinksBase, 'Owner'>;
}
export interface RightBase {
  id: PKey<Auto<Numeric<number>>>;
  name: string;

  Links: HasMany<LinksBase, 'Owner'>;
}

export interface Left extends LeftBase {
  label: string;
}
export type LeftI18n = I18nTable<Left, 'label', 'leftId'>;
export interface Right extends RightBase {
  label: string;
}
export type RightI18n = I18nTable<Right, 'label', 'rightId'>;
export interface Link extends LinksBase {}

export type TieModels = {
  left: ModelEntry<Left, LeftI18n>;
  right: ModelEntry<Right, RightI18n>;
  link: ModelEntry<Link>;
};

// The escape hatch: redeclare the ambiguous relation against the entry models.
export interface LinkFixed extends LinksBase {
  Owner: BelongsTo<
    Left | Right,
    'id',
    'Links',
    LinkFixed,
    'ownerId',
    'kind',
    { Left: Left; Right: Right }
  >;
}
export type TieFixedModels = {
  left: ModelEntry<Left, LeftI18n>;
  right: ModelEntry<Right, RightI18n>;
  link: ModelEntry<LinkFixed>;
};
