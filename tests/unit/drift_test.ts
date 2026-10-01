// What changed under an entry since the last pull (src/cli/drift.ts, B219):
// the lines pull prints for a table or column gone, the rename it guesses,
// and the entry members left naming them; the line that keeps an old
// relation name.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import type {
  CacheColumn,
  CacheModel,
  PullCache,
} from '../../src/cli/cache.ts';
import { keepClause, keepLine, vanished } from '../../src/cli/drift.ts';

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
