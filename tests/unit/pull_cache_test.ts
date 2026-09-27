// The introspection cache file (src/cli/cache.ts, backlog B77): format 2
// writes a column's flags only when they are set, format 1 wrote all three,
// and both parse to the same value — prototype-less, every flag a boolean.
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import {
  type CacheColumn,
  parseCache,
  type PullCache,
  relationRenames,
  renderCache,
} from '../../src/cli/cache.ts';

const column = (
  name: string,
  flags: Partial<Pick<CacheColumn, 'nullable' | 'auto' | 'generated'>>,
): CacheColumn => ({
  column: name,
  pgType: 'integer',
  decode: 'number',
  nullable: false,
  auto: false,
  generated: false,
  ...flags,
});

const cache: PullCache = {
  cacheVersion: 2,
  enums: {
    mood: {
      kind: 'enum',
      pgName: 'mood',
      schema: 'public',
      members: ['happy', 'sad'],
    },
  },
  models: {
    PostsBase: {
      name: 'Posts',
      table: 'posts',
      schema: 'public',
      kind: 'table',
      replicaIdentity: 'default',
      columns: {
        id: column('id', { auto: true }),
        authorId: column('author_id', {}),
        note: column('note', { nullable: true }),
        total: column('total', { nullable: true, generated: true }),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        Author: {
          kind: 'belongsTo',
          target: 'UsersBase',
          pairs: [['authorId', 'id']],
        },
      },
    },
  },
};

test('renderCache: a column writes only the flags that are set', () => {
  const text = renderCache(cache);
  const written = JSON.parse(text);
  assertEq(written.cacheVersion, 2, 'format');
  const columns = written.models.PostsBase.columns;
  assertEq(
    columns.authorId,
    { column: 'author_id', pgType: 'integer', decode: 'number' },
    'no flag set: none written',
  );
  assertEq(columns.id.auto, true, 'a set flag is written');
  assertEq(
    Object.keys(columns.total),
    ['column', 'pgType', 'decode', 'nullable', 'generated'],
    'set flags keep their place',
  );
  // Nothing else is trimmed: an empty `uniques` is still there.
  assertEq(written.models.PostsBase.uniques, {}, 'other members untouched');
  assert(text.endsWith('}\n'), 'newline-terminated');
});

test('renderCache: always writes format 2', () => {
  assertEq(
    JSON.parse(renderCache({ ...cache, cacheVersion: 1 })).cacheVersion,
    2,
    'a format-1 value is written as format 2',
  );
});

/** Keys sorted at every level: a restored flag lands after the members the
 * file kept, and no reader looks at member order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [
      key,
      sorted((value as Record<string, unknown>)[key]),
    ]),
  );
}

test('parseCache: both formats read back to the same value', () => {
  const fromTwo = parseCache(renderCache(cache), 'two.json');
  const fromOne = parseCache(
    JSON.stringify({ ...cache, cacheVersion: 1 }, null, 2),
    'one.json',
  );
  assertEq(sorted(fromTwo.models), sorted(cache.models), 'format 2: restored');
  assertEq(fromOne.models, cache.models, 'format 1: as written');
  assertEq(fromTwo.enums, cache.enums, 'enums');
});

test('parseCache: objects are prototype-less', () => {
  const parsed = parseCache(renderCache(cache), 'cache.json');
  const columns = parsed.models.PostsBase.columns;
  assert(Object.getPrototypeOf(columns) === null, 'columns');
  assert(!('toString' in columns), 'no inherited keys');
});

test('parseCache: an unknown format is refused', () => {
  assertThrowsMessage(
    () => parseCache('{ "cacheVersion": 3 }', 'src/models.base.meta.json'),
    'cosmo: unsupported introspection cache version in ' +
      'src/models.base.meta.json — re-run `cosmo pull`',
    'format 3',
  );
});

test('relationRenames: the same relation under a new property (B117)', () => {
  const withRelations = (
    relations: PullCache['models'][string]['relations'],
  ): PullCache => ({
    ...cache,
    models: {
      PostsBase: { ...cache.models.PostsBase, relations },
    },
  });
  const one = (target: string, pairs: [string, string][]) => ({
    kind: 'hasOne' as const,
    target,
    pairs,
  });
  const before = withRelations({
    Profiles: one('ProfilesBase', [['id', 'postId']]),
    Stats: one('StatsBase', [['id', 'postId']]),
    Gone: one('GoneBase', [['id', 'postId']]),
  });
  const after = withRelations({
    Profile: one('ProfilesBase', [['id', 'postId']]),
    Stats: one('StatsBase', [['id', 'postId']]),
    Came: one('CameBase', [['id', 'postId']]),
  });
  assertEq(
    relationRenames(before, after),
    [{ model: 'Posts', from: 'Profiles', to: 'Profile' }],
    'one rename; an unchanged, a removed and an added relation are not',
  );
  // Two old names for one shape, or two new ones: not a rename to name.
  const twins = withRelations({
    A: one('ProfilesBase', [['id', 'postId']]),
    B: one('ProfilesBase', [['id', 'postId']]),
  });
  const renamedTwins = withRelations({
    C: one('ProfilesBase', [['id', 'postId']]),
    D: one('ProfilesBase', [['id', 'postId']]),
  });
  assertEq(relationRenames(twins, renamedTwins), [], 'ambiguous');
  assertEq(
    relationRenames({ ...cache, models: {} }, after),
    [],
    'a model the previous pull did not have',
  );
});
