// What changed under an entry since the last pull (src/cli/drift.ts, B219):
// the lines pull prints for a table or column gone, the rename it guesses,
// and the entry members left naming them; the line that keeps an old
// relation name.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import type {
  CacheColumn,
  CacheModel,
  CacheRelation,
  PullCache,
} from '../../src/cli/cache.ts';
import {
  keepClause,
  keepLine,
  relationChanges,
  vanished,
} from '../../src/cli/drift.ts';

const column = (name: string, pgType = 'integer'): CacheColumn =>
  ({ column: name, pgType, decode: 'number' }) as CacheColumn;

const model = (
  table: string,
  columns: Record<string, CacheColumn>,
  schema = 'public',
): CacheModel => ({
  name: table,
  table,
  schema,
  kind: 'table',
  replicaIdentity: 'default',
  columns,
  primaryKey: [],
  uniques: {},
  relations: {},
} as CacheModel);

const cache = (models: Record<string, CacheModel>): PullCache => ({
  cacheVersion: 2,
  enums: {},
  models,
});

test('drift: a table gone, a rename guessed only when it is the one', () => {
  const posts = model('posts', { id: column('id') });
  const tags = model('tags', { id: column('id') });
  const articles = model('articles', { id: column('id') });
  // One gone, one new in the same schema: the rename is named; no entry
  // extends it.
  assertEq(
    vanished(
      cache({ PostsBase: posts }),
      cache({ ArticlesBase: articles }),
      undefined,
    ),
    [
      'cosmo pull: public.posts is gone since the last pull (dropped or renamed); public.articles is new (renamed?)',
    ],
    'one gone, one new',
  );
  // Two gone: no guess. One entry extends one of them, two the other.
  const entry = `export interface Post extends PostsBase {}
export interface Tag extends TagsBase { extra: Custom<number> }
export interface Label extends TagsBase {}`;
  assertEq(
    vanished(
      cache({ PostsBase: posts, TagsBase: tags }),
      cache({ ArticlesBase: articles }),
      entry,
    ),
    [
      "cosmo pull: public.posts is gone since the last pull (dropped or renamed) — the entry's Post extends PostsBase, which pull no longer emits",
      "cosmo pull: public.tags is gone since the last pull (dropped or renamed) — the entry's Tag, Label extend TagsBase, which pull no longer emits",
    ],
    'two gone',
  );
});

test('drift: a column gone, a rename guessed by its type', () => {
  const before = model('users', {
    id: column('id'),
    body: column('body', 'text'),
    age: column('age'),
  });
  const after = model('users', {
    id: column('id'),
    content: column('content', 'text'),
    years: column('years', 'bigint'),
  });
  const entry = `export interface User extends UsersBase { body: string }`;
  assertEq(
    vanished(
      cache({ UsersBase: before }),
      cache({ UsersBase: after }),
      entry,
    ),
    [
      "cosmo pull: public.users.body is gone since the last pull (dropped or renamed); public.users.content is new, of the same type (renamed?) — the entry's User.body now names no column",
      'cosmo pull: public.users.age is gone since the last pull (dropped or renamed)',
    ],
    'same type renamed, other type not',
  );
});

test('drift: the line that keeps an old relation name', () => {
  const base = `export interface UsersBase {
  id: Serial<number>;
  Posts: HasMany<
    PostsBase,
    'Author',
  >;
}`;
  assertEq(
    keepLine(base, 'UsersBase', 'Posts', 'Articles'),
    "Articles: HasMany<PostsBase, 'Author'>;",
    'found',
  );
  assertEq(keepLine(base, 'TagsBase', 'Posts', 'X'), undefined, 'no base');
  assertEq(keepLine(base, 'UsersBase', 'Nope', 'X'), undefined, 'no line');
  assertEq(
    keepClause(base, 'UsersBase', 'Posts', 'Articles'),
    ", or keep the old name with one line in the entry model: `Articles: HasMany<PostsBase, 'Author'>;`",
    'the warning tail',
  );
  assertEq(keepClause(base, 'TagsBase', 'Posts', 'X'), '', 'none');
});

test('drift: a relation renamed or gone, and why (B219, B323)', () => {
  const rel = (
    kind: CacheRelation['kind'],
    target: string,
    pairs: [string, string][],
    through?: [string, [string, string][]],
  ): CacheRelation => ({
    kind,
    target,
    pairs,
    ...(through === undefined
      ? {}
      : { through: through[0], targetPairs: through[1] }),
  });
  const withRels = (
    table: string,
    relations: Record<string, CacheRelation>,
  ): CacheModel => ({ ...model(table, { id: column('id') }), relations });
  const through = (
    kind: 'hasManyThrough' | 'hasOneThrough' = 'hasManyThrough',
  ) =>
    rel(kind, 'TagsBase', [['id', 'postId']], ['PostTagsBase', [[
      'tagId',
      'id',
    ]]]);
  const previous = cache({
    PostsBase: withRels('posts', {
      Author: rel('belongsTo', 'UsersBase', [['authorId', 'id']]),
      Editor: rel('belongsTo', 'UsersBase', [['editorId', 'id']]),
      Comments: rel('hasMany', 'CommentsBase', [['id', 'postId']]),
      Stats: rel('hasMany', 'StatsBase', [['id', 'postId']]),
      TagsViaPostTags: through(),
      LabelsViaPostLabels: rel('hasManyThrough', 'LabelsBase', [[
        'id',
        'postId',
      ]], ['PostLabelsBase', [['labelId', 'id']]]),
      BadgesViaPostBadges: rel('hasManyThrough', 'BadgesBase', [[
        'id',
        'postId',
      ]], ['PostBadgesBase', [['badgeId', 'id']]]),
    }),
    TagsBase: withRels('tags', {
      PostsViaPostTags: rel('hasManyThrough', 'PostsBase', [['id', 'tagId']], [
        'PostTagsBase',
        [['postId', 'id']],
      ]),
    }),
    GoneBase: withRels('gone', {}),
  });
  const postTags = withRels('post_tags', {
    Post: rel('belongsTo', 'PostsBase', [['postId', 'id']]),
    Tag: rel('belongsTo', 'TagsBase', [['tagId', 'id']]),
    AddedBy: rel('belongsTo', 'UsersBase', [['addedBy', 'id']]),
  });
  const postBadges = withRels('post_badges', {
    Post: rel('belongsTo', 'PostsBase', [['postId', 'id']]),
    Badge: rel('belongsTo', 'BadgesBase', [['badgeId', 'id']]),
  });
  const next = cache({
    PostsBase: withRels('posts', {
      Author: rel('belongsTo', 'UsersBase', [['authorId', 'id']]),
      // A unique on comments.post_id: the same key, now one row.
      Comment: rel('hasOne', 'CommentsBase', [['id', 'postId']]),
    }),
    TagsBase: withRels('tags', {}),
    UsersBase: withRels('users', {}),
    CommentsBase: withRels('comments', {}),
    PostTagsBase: postTags,
    PostBadgesBase: postBadges,
    BadgesBase: withRels('badges', {}),
    LabelsBase: withRels('labels', {}),
  });
  const base = `export interface PostsBase {
  Comment: HasOne<Nullable<CommentsBase>, 'Post'>;
}`;
  const entry = `export interface Post extends PostsBase {}
export interface Tag extends TagsBase {}
export interface PostTag extends PostTagsBase {}`;
  assertEq(
    relationChanges(previous, next, base, entry),
    [
      'cosmo pull: relation PostsBase.Editor (table public.posts) is gone since the last pull (its foreign key is gone)',
      "cosmo pull: relation PostsBase.Comments is now PostsBase.Comment (table public.posts) — rename it on the entry model and wherever a query names it, or keep the old name with one line in the entry model: `Comments: HasOne<Nullable<CommentsBase>, 'Post'>;`",
      'cosmo pull: relation PostsBase.Stats (table public.posts) is gone since the last pull (its target StatsBase is gone)',
      "cosmo pull: relation PostsBase.TagsViaPostTags (table public.posts) is gone since the last pull (public.post_tags is no longer a join table: 3 foreign keys) — its rows still join; keep it with one line in the entry model: `TagsViaPostTags: HasManyThrough<Tag, 'id', 'PostsViaPostTags', PostTag, 'postId' | 'tagId'>;`",
      'cosmo pull: relation PostsBase.LabelsViaPostLabels (table public.posts) is gone since the last pull (its join table PostLabelsBase is gone)',
      'cosmo pull: relation PostsBase.BadgesViaPostBadges (table public.posts) is gone since the last pull (public.post_badges is no longer a join table: its key does not cover its two foreign keys)',
      "cosmo pull: relation TagsBase.PostsViaPostTags (table public.tags) is gone since the last pull (public.post_tags is no longer a join table: 3 foreign keys) — its rows still join; keep it with one line in the entry model: `PostsViaPostTags: HasManyThrough<Post, 'id', 'TagsViaPostTags', PostTag, 'tagId' | 'postId'>;`",
    ],
    'renamed, gone, and why',
  );
  // A one-row through: Nullable, as pull emits it. Without the entry, or
  // without the reverse in the previous cache, no line to offer.
  const one = cache({
    ...previous.models,
    PostsBase: withRels('posts', { TagsViaPostTags: through('hasOneThrough') }),
  });
  const [line] = relationChanges(one, next, base, entry);
  assertEq(
    line.endsWith(
      "`TagsViaPostTags: HasOneThrough<Nullable<Tag>, 'id', 'PostsViaPostTags', PostTag, 'postId' | 'tagId'>;`",
    ),
    true,
    'a one-row through',
  );
  assertEq(
    relationChanges(one, next, base, undefined)[0].includes('keep it'),
    false,
    'no entry',
  );
  const noReverse = cache({ ...one.models, TagsBase: withRels('tags', {}) });
  assertEq(
    relationChanges(noReverse, next, base, entry)[0].includes('keep it'),
    false,
    'no reverse',
  );
});
