// The introspection cache file (src/cli/cache.ts, backlog B77): format 2
// writes a column's flags only when they are set, format 1 wrote all three,
// and both parse to the same value — prototype-less, every flag a boolean.
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import {
  type CacheColumn,
  parseCache,
  type PullCache,
  renderCache,
} from '../../src/cli/cache.ts';
import { VERSION } from '../../src/version.ts';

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
  assertEq(written.cacheVersion, 3, 'format');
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

test('renderCache: always writes the current format (3, B320)', () => {
  assertEq(
    JSON.parse(renderCache({ ...cache, cacheVersion: 1 })).cacheVersion,
    3,
    'a format-1 value is written as format 3',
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

test('parseCache: an unknown format is refused, naming the versions (B357)', () => {
  // A newer cosmo's: re-running this one's `pull` would write it back down.
  assertThrowsMessage(
    () =>
      parseCache(
        '{ "cacheVersion": 4, "generatedBy": "9.0.0" }',
        'src/models.base.meta.json',
      ),
    `cosmo: src/models.base.meta.json is newer than this cosmo (cache version 4, written by cosmo 9.0.0; cosmo ${VERSION} reads versions 1–3) — upgrade cosmo to the release that wrote it`,
    'format 4, by a release',
  );
  assertThrowsMessage(
    () => parseCache('{ "cacheVersion": 4 }', 'src/models.base.meta.json'),
    'cache version 4, written by a newer cosmo;',
    'format 4, unsigned',
  );
  assertThrowsMessage(
    () => parseCache('{ "cacheVersion": 0 }', 'src/models.base.meta.json'),
    `cosmo: unsupported introspection cache version 0 in src/models.base.meta.json (cosmo ${VERSION} reads versions 1–3) — re-run \`cosmo pull\``,
    'format 0',
  );
  assertThrowsMessage(
    () => parseCache('{ "models": {} }', 'src/models.base.meta.json'),
    'unsupported introspection cache version null in',
    'no version at all',
  );
});

test('renderCache: the cache names the cosmo that wrote it (B357)', () => {
  const text = renderCache({ cacheVersion: 2, enums: {}, models: {} });
  assert(
    text.startsWith(
      `{\n  "cacheVersion": 3,\n  "generatedBy": "${VERSION}",\n`,
    ),
    text,
  );
  assertEq(parseCache(text, 'x').generatedBy, VERSION, 'reads back');
});
