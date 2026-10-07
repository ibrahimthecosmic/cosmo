// M2 read path (plans/history/implementation-plan.md §M2): findOne /
// findMany / count / aggregate / groupBy against the seeded fixture DB, driven through
// the full pipeline (pull → generate → createClient). Every operation is
// also checked to execute exactly ONE statement (the query-compilation.md
// contract) via the driver's debug hook.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, JsonNull } from '../../src/mod.ts';
import { ARTIFACT_FORMAT } from '../../src/client/schema.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';

// The generated Models type only exists inside the scratch project dir, so
// the runtime suite drives the client untyped — the type layer has its own
// regression suite (tests/type-tests.ts).
// deno-lint-ignore no-explicit-any
type Loose = any;

function show(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (typeof entry === 'bigint') return `${entry}n`;
    if (entry instanceof Uint8Array) return `bytes:${Array.from(entry)}`;
    return entry;
  });
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date &&
      a.getTime() === b.getTime();
  }
  if (typeof a === 'bigint' || typeof b === 'bigint') return a === b;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array &&
      a.length === b.length && a.every((byte, index) => byte === b[index]);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((entry, index) => sameValue(entry, b[index]));
  }
  if (
    typeof a === 'object' && typeof b === 'object' && a !== null && b !== null
  ) {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    return sameValue(aKeys, bKeys) &&
      aKeys.every((key) =>
        sameValue(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        )
      );
  }
  return Object.is(a, b);
}

function assertSame(actual: unknown, expected: unknown, label: string): void {
  if (!sameValue(actual, expected)) {
    throw new Error(
      `${label}:\n  actual:   ${show(actual)}\n  expected: ${show(expected)}`,
    );
  }
}

async function assertThrows(
  run: () => unknown | Promise<unknown>,
  fragment: string,
  label: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    const message = (error as Error).message;
    assert(
      message.includes(fragment),
      `${label}: expected error containing ${
        JSON.stringify(fragment)
      }, got: ${message}`,
    );
    return;
  }
  throw new Error(`${label}: expected an error, got none`);
}

test('M2 read path', async (t) => {
  await withDatabase(
    'read',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      let statements = 0;
      // One pinned connection: the driver's one-time array-type catalog
      // fetch happens per connection and must not pollute the
      // statement-count assertions (warmed up below).
      const captured: string[] = [];
      let capture = false;
      const sql = postgres(url, {
        max: 1,
        debug: (_conn: number, query: string) => {
          statements++;
          if (capture) captured.push(query);
        },
      });

      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) =>
                rows.map((row) => row.id * 10),
            },
            mutualFriends: {
              deps: {
                UsersViaFriendShipsUser: { select: { id: true } },
                name: true,
                unused: undefined,
              },
              resolve: (
                rows: {
                  id: number;
                  name: string;
                  UsersViaFriendShipsUser: { id: number }[];
                }[],
                args: { withUserId: number },
              ) =>
                rows.map((row) =>
                  row.UsersViaFriendShipsUser.length * 100 + args.withUserId +
                  row.name.length * 0
                ),
            },
          },
        },
        place: {
          expressions: {
            distance: {
              sql: (sql_: Loose, args: { from: unknown }) =>
                sql_`ST_Distance(location, ST_SetSRID(ST_GeomFromGeoJSON(${
                  JSON.stringify(args.from)
                }), 4326)::geography)`,
            },
            nameLength: { sql: (sql_: Loose) => sql_`char_length(name)` },
          },
        },
      };

      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
      }) as Loose;

      /** Run one operation and assert it cost exactly one statement. */
      async function one(run: () => Promise<Loose>): Promise<Loose> {
        const before = statements;
        const result = await run();
        const used = statements - before;
        assert(used === 1, `expected 1 statement, saw ${used}`);
        return result;
      }

      try {
        await sql`select 1 as warmup`;

        await t.step(
          'findMany: defaults, decode families, soft-delete',
          async () => {
            const users = await one(() =>
              client.user.findMany({ orderBy: { id: 'asc' } })
            );
            // Carol is soft-deleted: excluded by default.
            assertSame(users.length, 2, 'live users');
            const alice = users[0];
            assertSame(alice.id, 1, 'id');
            assertSame(alice.name, 'Alice', 'name');
            assertSame(alice.tags, ['a', 'b'], 'text[]');
            assertSame(alice.scores, [1, 2], 'int[]');
            assertSame(alice.bigScores, [9007199254740993n], 'bigint[]');
            assertSame(alice.flags, [true], 'bool[]');
            assertSame(alice.ratio, 0.5, 'float8');
            assertSame(alice.tiny, 3, 'int2');
            assertSame(alice.approx, 1.5, 'real');
            assertSame(
              alice.settings,
              {
                theme: 'dark',
                level: 3,
                features: ['x', 'y'],
                profile: { public: true },
              },
              'jsonb',
            );
            assertSame(alice.plainJson, { a: 1 }, 'json');
            assertSame(alice.nickname, 'ally', 'varchar');
            assertSame(alice.countryCode, 'US', 'char(2)');
            assertSame(alice.balance, '12.34', 'domain numeric carrier');
            // Types with no family pass through as their text form
            // (specs/extensible-scalars.md): xml, and an array of a type
            // ScalarList does not carry.
            assertSame(alice.legacyBlob, '<x/>', 'opaque xml');
            assertSame(
              alice.legacyTimes,
              '{"2026-01-01 00:00:00+00"}',
              'opaque timestamptz[] (array literal text)',
            );
            assertSame(
              alice.createdAt,
              new Date('2026-01-01T00:00:00Z'),
              'date',
            );
            assertSame(alice.deletedAt, null, 'deletedAt visible');
            // Custom columns are opt-in: never in a default read.
            assert(!('totalFBFriends' in alice), 'custom column absent');
            assertSame(users[1].name, 'Bob', 'second row');
            assertSame(users[1].scores, null, 'null array');
          },
        );

        await t.step(
          'findOne: shorthand where, miss returns null',
          async () => {
            const bob = await one(() =>
              client.user.findOne({ where: { email: 'bob@example.com' } })
            );
            assertSame(bob.name, 'Bob', 'found by unique');
            const miss = await one(() =>
              client.user.findOne({ where: { id: 999 } })
            );
            assertSame(miss, null, 'miss is null');
            // Soft-deleted rows are invisible to findOne by default…
            const hidden = await one(() =>
              client.user.findOne({ where: { id: 3 } })
            );
            assertSame(hidden, null, 'deleted hidden');
            // …and visible through the flags.
            const carol = await one(() =>
              client.user.findOne({ where: { id: 3 }, withDeleted: true })
            );
            assertSame(carol.name, 'Carol', 'withDeleted');
            const onlyDeleted = await one(() =>
              client.user.findMany({ onlyDeleted: true })
            );
            assertSame(onlyDeleted.length, 1, 'onlyDeleted');
            assertSame(onlyDeleted[0].name, 'Carol', 'onlyDeleted row');
          },
        );

        await t.step('select / omit shape the row', async () => {
          const row = await one(() =>
            client.user.findOne({
              where: { id: 1 },
              select: { id: true, email: true },
            })
          );
          assertSame(row, { id: 1, email: 'alice@example.com' }, 'select');
          const omitted = await one(() =>
            client.user.findOne({ where: { id: 1 }, omit: { settings: true } })
          );
          assert(!('settings' in omitted), 'omitted');
          assertSame(omitted.name, 'Alice', 'others kept');
        });

        await t.step('count', async () => {
          assertSame(await one(() => client.user.count()), 2, 'live count');
          assertSame(
            await one(() => client.user.count({ withDeleted: true })),
            3,
            'withDeleted count',
          );
          assertSame(
            await one(() =>
              client.user.count({ where: { name: { startsWith: 'A' } } })
            ),
            1,
            'filtered count',
          );
        });

        await t.step('where: string/number/logic operators', async () => {
          const like = await one(() =>
            client.user.findMany({
              where: { email: { contains: 'alice' } },
            })
          );
          assertSame(like.length, 1, 'contains');
          // Case-insensitive, and still escaped (B166).
          for (
            const [where, count] of [
              [{ iContains: 'ALICE' }, 1],
              [{ iStartsWith: 'ALICE@' }, 1],
              [{ iEndsWith: 'EXAMPLE.COM' }, undefined],
              [{ iContains: '%' }, 0],
              [{ iContains: '_' }, 0],
              // Equality, case-insensitive and escaped (B217).
              [{ iEq: 'ALICE@EXAMPLE.COM' }, 1],
              [{ iEq: 'alice' }, 0],
              [{ iEq: 'ALICE@EXAMPL_.COM' }, 0],
              [{ iEq: '%' }, 0],
            ] as const
          ) {
            const rows = await one(() =>
              client.user.findMany({ where: { email: where } })
            );
            if (count !== undefined) {
              assertSame(rows.length, count, JSON.stringify(where));
            } else {
              assert(rows.length > 1, `every example.com: ${rows.length}`);
            }
          }
          const ops = await one(() =>
            client.user.findMany({
              where: {
                OR: [
                  { name: { startsWith: 'Al' } },
                  { AND: { id: { gt: 1 }, email: { endsWith: '.com' } } },
                ],
                NOT: { name: { eq: 'Zed' } },
              },
              orderBy: { id: 'asc' },
            })
          );
          assertSame(ops.map((u: Loose) => u.name), ['Alice', 'Bob'], 'logic');
          // Text ordering (B116), by value, by column, and on a relation
          // aggregate: Alice's articles are 'hello' and 'third'.
          const named = async (where: Loose) =>
            (await client.user.findMany({ where, orderBy: { id: 'asc' } }))
              .map((u: Loose) => u.name);
          assertSame(await named({ name: { gte: 'B' } }), ['Bob'], 'gte');
          assertSame(
            await named({ name: { gt: 'Alice', lte: 'Bob' } }),
            ['Bob'],
            'gt + lte',
          );
          assertSame(
            await named({ name: { lt: { $ref: 'email' } } }),
            ['Alice', 'Bob'],
            // Each name is its email's prefix, capitalized: first under C
            // and under a linguistic collation alike.
            'against a column',
          );
          assertSame(
            await named({ Articles: { _min: { slug: { lt: 'i' } } } }),
            ['Alice'],
            'a relation aggregate’s text condition',
          );
          const inList = await one(() =>
            client.user.findMany({ where: { id: { in: [1, 3] } } })
          );
          assertSame(inList.length, 1, 'in (deleted excluded)');
          const none = await one(() =>
            client.user.findMany({ where: { id: { in: [] } } })
          );
          assertSame(none.length, 0, 'empty in');
          const notIn = await one(() =>
            client.user.findMany({
              where: { id: { notIn: [2] }, ratio: { isNull: false } },
            })
          );
          assertSame(notIn.map((u: Loose) => u.id), [1], 'notIn + isNull');
          const lengthOp = await one(() =>
            client.user.findMany({
              where: { name: { length: { eq: 5 } } },
              orderBy: { id: 'asc' },
            })
          );
          assertSame(
            lengthOp.map((u: Loose) => u.name),
            ['Alice', 'Carol'].slice(0, 1),
            'length',
          );
        });

        // specs/query-compilation.md "Logical blocks" (B109): boolean
        // algebra, `{}` as true.
        await t.step('where: empty logical blocks', async () => {
          const ids = async (where: Loose) =>
            (await one(() =>
              client.user.findMany({
                where,
                select: { id: true },
                orderBy: { id: 'asc' },
              })
            )).map((u: Loose) => u.id);
          const every = await ids({});
          assertSame(every, [1, 2], 'no constraint');
          assertSame(await ids({ OR: [] }), [], 'OR [] is false');
          assertSame(await ids({ NOT: {} }), [], 'NOT {} is false');
          assertSame(
            await ids({ OR: [{}, { name: 'Alice' }] }),
            every,
            'an empty entry satisfies the OR',
          );
          await assertThrows(
            () => ids({ OR: [{ name: undefined }, { name: 'Alice' }] }),
            'cosmo: user: `where.OR[0].name` is undefined',
            'an undefined entry is refused, not empty (B132)',
          );
          assertSame(
            await ids({ OR: [{ OR: [] }, { name: 'Alice' }] }),
            [1],
            'a false part drops',
          );
          assertSame(
            await ids({ name: { OR: [] } }),
            [],
            'operator OR [] is false, not a TypeError',
          );
          assertSame(await ids({ name: { NOT: {} } }), [], 'operator NOT {}');
          assertSame(
            await ids({ Articles: { some: { OR: [] } } }),
            [],
            'some over OR []',
          );
          assertSame(
            await ids({ Articles: { every: { NOT: {} } } }),
            [2],
            'every over NOT {}: only the user with no articles',
          );
          assertSame(
            await one(() => client.user.count({ where: { OR: [] } })),
            0,
            'count',
          );
          assertSame(
            await one(() =>
              client.comment.groupBy({
                by: ['articleId'],
                _count: true,
                having: { OR: [] },
              })
            ),
            [],
            'having OR []',
          );
          await assertThrows(
            () =>
              client.user.findMany({
                where: { NOT: [{ name: 'Alice' }] } as never,
              }),
            '`where.NOT` takes one condition object',
            'NOT array',
          );
        });

        await t.step('orderBy: dirs, nulls, pagination', async () => {
          const desc = await one(() =>
            client.user.findMany({ orderBy: { id: 'desc' } })
          );
          assertSame(desc.map((u: Loose) => u.id), [2, 1], 'desc');
          const nulls = await one(() =>
            client.user.findMany({
              orderBy: { ratio: { dir: 'asc', nulls: 'first' } },
            })
          );
          assertSame(nulls.map((u: Loose) => u.id), [2, 1], 'nulls first');
          const paged = await one(() =>
            client.user.findMany({
              orderBy: { id: 'asc' },
              page: 2,
              pageSize: 1,
            })
          );
          assertSame(paged.map((u: Loose) => u.id), [2], 'page 2');
          const sized = await one(() =>
            client.user.findMany({ orderBy: { id: 'asc' }, pageSize: 1 })
          );
          assertSame(sized.map((u: Loose) => u.id), [1], 'pageSize alone');
        });

        await t.step('include: to-one, to-many, nested, throughs', async () => {
          const article = await one(() =>
            client.article.findOne({
              where: { id: 1 },
              include: {
                User: true,
                Comments: {
                  where: { parentId: { isNull: true } },
                  select: { id: true, content: true },
                },
                UserViaAssignments: { select: { id: true, name: true } },
              },
            })
          );
          assertSame(article.User.name, 'Alice', 'belongsTo');
          assertSame(
            article.Comments,
            [{ id: 1, content: 'first comment' }],
            'hasMany filtered embed',
          );
          assertSame(
            article.UserViaAssignments,
            { id: 2, name: 'Bob' },
            'hasOneThrough',
          );
          const user = await one(() =>
            client.user.findOne({
              where: { id: 1 },
              include: {
                Profile: true,
                UsersViaFriendShipsUser: {
                  select: { id: true, name: true },
                  orderBy: { id: 'asc' },
                },
              },
            })
          );
          assertSame(user.Profile.age, 30, 'hasOne');
          // User 1 befriended 2 and 3 (soft-deleted Carol still a row in the
          // through table; target visibility applies).
          assertSame(
            user.UsersViaFriendShipsUser.map((f: Loose) => f.id),
            [2],
            'hasManyThrough excludes soft-deleted target',
          );
          const bob = await one(() =>
            client.user.findOne({
              where: { id: 2 },
              include: { Profile: true },
            })
          );
          assertSame(bob.Profile, null, 'missing to-one is null');
        });

        await t.step('nested embeds: order, page, empty pageSize', async () => {
          const article = await one(() =>
            client.article.findOne({
              where: { id: 1 },
              include: {
                Comments: {
                  select: { id: true },
                  orderBy: { id: 'desc' },
                  pageSize: 1,
                },
              },
            })
          );
          assertSame(article.Comments, [{ id: 2 }], 'embed order + limit');
          const empty = await one(() =>
            client.article.findOne({
              where: { id: 1 },
              include: { Comments: { pageSize: 0 } },
            })
          );
          assertSame(empty.Comments, [], 'pageSize 0 embeds nothing');
        });

        await t.step(
          'relation filters: some/none/every, to-one, null',
          async () => {
            const withReplies = await one(() =>
              client.article.findMany({
                where: { Comments: { some: { parentId: { isNull: false } } } },
              })
            );
            assertSame(withReplies.map((a: Loose) => a.id), [1], 'some');
            const noComments = await one(() =>
              client.article.findMany({
                where: { Comments: { none: {} } },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(noComments.length, 0, 'none over live articles');
            const everyByAlice = await one(() =>
              client.article.findMany({
                where: { Comments: { every: { userId: 1 } } },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(everyByAlice.map((a: Loose) => a.id), [3], 'every');
            // Article 3's one comment has no parent: its condition is NULL,
            // which counts against `every` as it does against `some` (B267)
            // — the article is `none`, not also `every`.
            for (
              const [key, expected] of [['every', []], ['none', [3]]] as const
            ) {
              const rows = await one(() =>
                client.article.findMany({
                  where: { Comments: { [key]: { parentId: { eq: 1 } } } },
                  orderBy: { id: 'asc' },
                })
              );
              assertSame(rows.map((a: Loose) => a.id), expected, `${key} NULL`);
            }
            const byBob = await one(() =>
              client.article.findMany({
                where: { User: { name: 'Alice' } },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(
              byBob.map((a: Loose) => a.id),
              [1, 3],
              'to-one condition',
            );
            const noProfile = await one(() =>
              client.user.findMany({ where: { Profile: null } })
            );
            assertSame(noProfile.map((u: Loose) => u.id), [2], 'to-one null');
          },
        );

        await t.step('relation _count and count ordering', async () => {
          const rows = await one(() =>
            client.article.findMany({
              include: {
                _count: {
                  select: {
                    Comments: true,
                    // The inverse reaches article revisions only (B105).
                    Revisions: true,
                  },
                },
              },
              orderBy: { Comments: { _count: 'desc' } },
            })
          );
          assertSame(
            rows.map((
              a: Loose,
            ) => [a.id, a._count.Comments, a._count.Revisions]),
            [[1, 2, 1], [3, 1, 0]],
            '_count with filter + order by count',
          );
          const shorthand = await one(() =>
            client.user.findOne({
              where: { id: 1 },
              select: { id: true, _count: true },
            })
          );
          assert(
            typeof shorthand._count.Articles === 'number',
            '_count: true covers list relations',
          );
          assertSame(shorthand._count.Articles, 2, 'live articles counted');
        });

        await t.step('to-one relation orderBy', async () => {
          const comments = await one(() =>
            client.comment.findMany({
              select: { id: true },
              orderBy: { User: { name: 'asc' }, id: 'asc' },
            })
          );
          assertSame(
            comments.map((c: Loose) => c.id),
            [2, 3, 1],
            'order via relation',
          );
          // Carol is soft-deleted: a filter and an include see her article's
          // User as absent, and so does the order key — NULL, placed first
          // here (B113). It sorted by her name before.
          const [{ id }] = await sql`
            insert into articles (user_id, slug, tags)
            values (3, 'orphaned', '{}') returning id`;
          try {
            const ordered = await client.article.findMany({
              select: { id: true, User: { select: { name: true } } },
              orderBy: {
                User: { name: { dir: 'asc', nulls: 'first' } },
                id: 'asc',
              },
            });
            assertSame(
              ordered.map((a: Loose) => [a.id, a.User?.name ?? null]),
              [[id, null], [1, 'Alice'], [3, 'Alice']],
              'a soft-deleted target orders as NULL',
            );
          } finally {
            await sql`delete from articles where id = ${id}`;
          }
        });

        await t.step('i18n: fallback chain, filters, ordering', async () => {
          const articles = await one(() =>
            client.article.findMany({ orderBy: { id: 'asc' } })
          );
          // Article 2 is soft-deleted; article 3 has only a bn row, so the
          // chain falls through requested(en) → default(en) → oldest(bn).
          assertSame(
            articles.map((a: Loose) => [a.id, a.title]),
            [[1, 'Hello'], [3, 'Tritiyo']],
            'default lang + fallback',
          );
          assertSame(
            articles[0].meta,
            { description: 'greeting', keywords: ['hi'] },
            'translated json',
          );
          const bn = await one(() =>
            client.article.findMany({ lang: 'bn', orderBy: { id: 'asc' } })
          );
          assertSame(
            bn.map((a: Loose) => a.title),
            ['Halo', 'Tritiyo'],
            'requested lang',
          );
          const es = await one(() =>
            client.article.findOne({ where: { id: 1 }, lang: 'es' })
          );
          assertSame(es.title, 'Hello', 'unknown lang falls to default');
          const filtered = await one(() =>
            client.article.findMany({
              where: { title: { startsWith: 'H' } },
            })
          );
          assertSame(
            filtered.map((a: Loose) => a.id),
            [1],
            'translated filter',
          );
          const ordered = await one(() =>
            client.article.findMany({
              select: { id: true },
              orderBy: { title: 'desc' },
            })
          );
          assertSame(
            ordered.map((a: Loose) => a.id),
            [3, 1],
            'translated order',
          );
          assertSame(
            await one(() =>
              client.article.count({
                where: { content: { contains: 'world' } },
              })
            ),
            1,
            'translated count filter',
          );
          const nested = await one(() =>
            client.user.findOne({
              where: { id: 1 },
              lang: 'bn',
              select: {
                id: true,
                Articles: {
                  select: { id: true, title: true },
                  orderBy: { id: 'asc' },
                },
              },
            })
          );
          assertSame(
            nested.Articles,
            [{ id: 1, title: 'Halo' }, { id: 3, title: 'Tritiyo' }],
            'nested reads inherit lang',
          );
        });

        await t.step('full-text search: query + rank', async () => {
          const sailing = await one(() =>
            client.video.findMany({ where: { search: { query: 'sailing' } } })
          );
          assertSame(sailing.map((v: Loose) => v.id), [1], 'title match');
          const negated = await one(() =>
            client.video.findMany({
              where: { search: { query: 'sailing -boats' } },
            })
          );
          assertSame(negated.length, 0, 'websearch negation');
          const viaMeta = await one(() =>
            client.video.findMany({ where: { search: { query: 'pasta' } } })
          );
          assertSame(
            viaMeta.map((v: Loose) => v.id),
            [2],
            'jsonb source match',
          );
          const ranked = await one(() =>
            client.video.findMany({
              select: { id: true },
              orderBy: { search: { rank: 'sailing', dir: 'desc' } },
            })
          );
          assertSame(ranked.map((v: Loose) => v.id), [1, 2], 'rank order');
          // Translated search rides the shadow table, per lang.
          const en = await one(() =>
            client.article.findMany({ where: { search: { query: 'hello' } } })
          );
          assertSame(en.map((a: Loose) => a.id), [1], 'translated fts (en)');
          const bn = await one(() =>
            client.article.findMany({
              lang: 'bn',
              where: { search: { query: 'bengali' } },
            })
          );
          assertSame(bn.map((a: Loose) => a.id), [1], 'translated fts (bn)');
          // Per-lang regconfig (specs/full-text-search.md): the shadow CASE
          // maps bn → 'simple' and defaults to 'english', so an en query
          // stems ('contents' → 'content') while a bn query stays literal.
          const stemmed = await one(() =>
            client.article.findMany({
              where: { search: { query: 'contents' } },
            })
          );
          assertSame(
            stemmed.map((a: Loose) => a.id),
            [1, 3],
            'resolved lang maps to the english stemmer',
          );
          const bnLiteral = await one(() =>
            client.article.findMany({
              lang: 'bn',
              where: { search: { query: 'contents' } },
            })
          );
          assertSame(bnLiteral.length, 0, "bn maps to 'simple' (no stemming)");
          // No query lang and no defaultLang: the CASE default still rules.
          const bare = createClient({
            cache: CACHE_OPTIONS,
            connection: sql,
            metadata,
            custom: custom as never,
          }) as Loose;
          const noLang = await one(() =>
            bare.article.findMany({ where: { search: { query: 'contents' } } })
          );
          assertSame(
            noLang.map((a: Loose) => a.id),
            [1, 3],
            'config default without any lang',
          );
          const plain = await one(() =>
            client.place.findMany({
              where: { plainSearch: { query: 'hello' } },
            })
          );
          assertSame(
            plain.map((p: Loose) => p.id),
            [1],
            'plain tsvector column',
          );
          const nullSearch = await one(() =>
            client.place.findMany({
              where: { plainSearch: { isNull: true } },
            })
          );
          assertSame(
            nullSearch.map((p: Loose) => p.id),
            [2],
            'tsvector isNull',
          );
        });

        await t.step('scalar families: decode + operators', async () => {
          const payments = await one(() =>
            client.payment.findMany({ orderBy: { paidOn: 'asc' } })
          );
          const p1 = payments[0];
          assertSame(p1.id, '00000000-0000-0000-0000-000000000001', 'uuid');
          assertSame(p1.amount, '12.345', 'decimal carrier');
          assertSame(p1.fee, 9007199254740993n, 'bigint');
          assertSame(
            p1.receipt,
            new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
            'bytea',
          );
          assertSame(p1.processingTime, '01:00:00', 'interval');
          assertSame(p1.settlesAt, '12:30:00', 'time');
          assertSame(p1.settlesAtTz, '12:30:00+00', 'timetz');
          assertSame(p1.paidOn, new Date('2026-03-01'), 'date column');
          assertSame(p1.localTs, new Date('2026-03-01T10:00:00Z'), 'naive ts');
          assertSame(p1.isTest, false, 'boolean');
          assertSame(p1.status, 'settled', 'enum');
          assertSame(p1.userId, 1, 'fk');

          const byOps = async (where: Loose) =>
            (await one(() =>
              client.payment.findMany({ where, select: { paidOn: true } })
            )).map((p: Loose) => p.paidOn.getUTCMonth() + 1);
          assertSame(
            await byOps({
              id: { in: ['00000000-0000-0000-0000-000000000001'] },
            }),
            [3],
            'uuid in',
          );
          assertSame(
            await byOps({
              id: { neq: '00000000-0000-0000-0000-000000000001' },
            }),
            [4],
            'uuid neq',
          );
          assertSame(
            await byOps({ amount: { gt: 10 } }),
            [3],
            'decimal gt num',
          );
          assertSame(
            await byOps({ amount: { gte: '12.345' } }),
            [3],
            'decimal gte str',
          );
          assertSame(await byOps({ amount: '5' }), [4], 'decimal shorthand');
          assertSame(
            await byOps({ fee: { gt: 9007199254740000n } }),
            [3],
            'bigint gt',
          );
          assertSame(
            await byOps({
              receipt: { eq: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) },
            }),
            [3],
            'bytes eq',
          );
          assertSame(
            await byOps({ receipt: { isNull: true } }),
            [4],
            'bytes null',
          );
          assertSame(
            await byOps({ processingTime: { gt: '90 minutes' } }),
            [4],
            'interval gt',
          );
          assertSame(
            await byOps({ settlesAt: { lt: '10:00:00' } }),
            [4],
            'time lt',
          );
          assertSame(await byOps({ status: 'settled' }), [3], 'enum shorthand');
          assertSame(
            await byOps({ status: { in: ['pending', 'failed'] } }),
            [4],
            'enum in',
          );
          assertSame(
            await byOps({ status: { neq: 'pending' } }),
            [3],
            'enum neq',
          );
          assertSame(
            await byOps({ paidOn: { gte: new Date('2026-03-15') } }),
            [4],
            'date gte Date',
          );
          assertSame(
            await byOps({ paidOn: { lt: '2026-03-15' } }),
            [3],
            'date lt str',
          );
          assertSame(await byOps({ isTest: true }), [4], 'bool shorthand');
          assertSame(await byOps({ isTest: { eq: false } }), [3], 'bool eq');
        });

        await t.step('nested reads: JSON transport rehydration', async () => {
          const alice = await one(() =>
            client.user.findOne({
              where: { id: 1 },
              select: {
                id: true,
                Payments: {
                  select: {
                    amount: true,
                    fee: true,
                    receipt: true,
                    processingTime: true,
                    paidOn: true,
                    status: true,
                  },
                },
                Places: { select: { location: true, footprint: true } },
                Bookings: {
                  select: {
                    id: true,
                    period: true,
                    seats: true,
                    price: true,
                    ticketBlock: true,
                  },
                  orderBy: { id: 'asc' },
                },
              },
            })
          );
          assertSame(
            alice.Payments,
            [{
              amount: '12.345',
              fee: 9007199254740993n,
              receipt: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
              processingTime: '01:00:00',
              paidOn: new Date('2026-03-01'),
              status: 'settled',
            }],
            'payment families through jsonb',
          );
          assertSame(
            alice.Places,
            [{
              location: {
                type: 'Point',
                coordinates: [13.4, 52.5],
                srid: 4326,
              },
              footprint: {
                type: 'Polygon',
                coordinates: [[[0, 0], [0, 10], [10, 10], [10, 0], [0, 0]]],
                srid: 3857,
              },
            }],
            'geo through jsonb',
          );
          assertSame(
            alice.Bookings,
            [
              {
                id: 1,
                period: {
                  lower: new Date('2026-01-01T00:00:00Z'),
                  upper: new Date('2026-02-01T00:00:00Z'),
                  bounds: '[)',
                },
                seats: { lower: 1, upper: 5, bounds: '[)' },
                price: { lower: '10.5', upper: '20', bounds: '[)' },
                ticketBlock: { lower: 100n, upper: 200n, bounds: '[)' },
              },
              {
                id: 2,
                period: {
                  lower: new Date('2026-03-01T00:00:00Z'),
                  upper: null,
                  bounds: '[)',
                },
                seats: { empty: true },
                price: null,
                ticketBlock: {
                  lower: 9007199254740000n,
                  upper: 9007199254740993n,
                  bounds: '[)',
                },
              },
            ],
            'ranges through jsonb',
          );
        });

        await t.step('JSON operators', async () => {
          const byJson = async (where: Loose) =>
            (await one(() =>
              client.user.findMany({ where, select: { id: true } })
            )).map((u: Loose) => u.id);
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: { filter: { key: 'theme', condition: { eq: 'dark' } } },
              },
            }),
            [1],
            'string leaf',
          );
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: { filter: { key: 'level', condition: { gt: 2 } } },
              },
            }),
            [1],
            'number leaf',
          );
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: {
                  filter: {
                    key: 'profile',
                    condition: { filter: { key: 'public', condition: true } },
                  },
                },
              },
            }),
            [1],
            'boolean leaf through object',
          );
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: {
                  filter: {
                    key: 'features',
                    condition: { length: { eq: 2 } },
                  },
                },
              },
            }),
            [1],
            'array length',
          );
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: {
                  filter: {
                    key: 'features',
                    condition: {
                      filter: {
                        index: 0,
                        as: 'string',
                        condition: { eq: 'x' },
                      },
                    },
                  },
                },
              },
            }),
            [1],
            'array index filter',
          );
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: { keys: { contains: ['theme', 'level'] } },
              },
            }),
            [1, 2],
            'keys contains',
          );
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: { contains: { theme: 'light' } },
              },
            }),
            [2],
            'jsonb contains',
          );
          assertSame(
            await byJson({
              settings: {
                as: 'object',
                where: { eq: { theme: 'light', level: 1 } },
              },
            }),
            [2],
            'jsonb eq',
          );
          assertSame(
            await byJson({ plainJson: { as: 'object', isNull: true } }),
            [2],
            'json isNull',
          );
          assertSame(
            await byJson({
              plainJson: {
                as: 'object',
                where: { filter: { key: 'a', condition: { eq: 1 } } },
              },
            }),
            [1],
            'plain json column filters via ::jsonb',
          );
          const ordered = await one(() =>
            client.user.findMany({
              select: { id: true },
              orderBy: { settings: { path: '.theme', dir: 'asc' }, id: 'asc' },
            })
          );
          assertSame(
            ordered.map((u: Loose) => u.id),
            [1, 2],
            'json path order',
          );
        });

        await t.step('scalar-list operators', async () => {
          const byList = async (where: Loose) =>
            (await one(() =>
              client.user.findMany({
                where,
                select: { id: true },
                orderBy: { id: 'asc' },
              })
            )).map((u: Loose) => u.id);
          assertSame(
            await byList({ tags: { contains: ['a'] } }),
            [1],
            'contains',
          );
          assertSame(
            await byList({ tags: { overlap: ['c', 'z'] } }),
            [2],
            'overlap',
          );
          assertSame(
            await byList({ tags: { length: { gt: 1 } } }),
            [1, 2],
            'length',
          );
          assertSame(await byList({ tags: { eq: ['a', 'b'] } }), [1], 'eq');
          assertSame(await byList({ tags: { neq: ['a', 'b'] } }), [2], 'neq');
          assertSame(
            await byList({ tags: { containedBy: ['a', 'b', 'c'] } }),
            [1, 2],
            'containedBy',
          );
          assertSame(
            await byList({ tags: { lt: ['b'] } }),
            [1],
            'lexicographic lt',
          );
          assertSame(await byList({ scores: { isNull: true } }), [2], 'isNull');
        });

        await t.step('range operators', async () => {
          const byRange = async (where: Loose) =>
            (await one(() =>
              client.booking.findMany({
                where,
                select: { id: true },
                orderBy: { id: 'asc' },
              })
            )).map((b: Loose) => b.id);
          assertSame(
            await byRange({
              period: {
                overlaps: {
                  lower: new Date('2026-01-15'),
                  upper: new Date('2026-01-20'),
                },
              },
            }),
            [1],
            'overlaps',
          );
          assertSame(
            await byRange({ period: { containsElement: '2026-03-05' } }),
            [2],
            'containsElement (unbounded upper)',
          );
          assertSame(
            await byRange({
              period: { containsElement: new Date('2026-01-15') },
            }),
            [1],
            'containsElement Date',
          );
          assertSame(
            await byRange({ seats: { contains: { lower: 2, upper: 3 } } }),
            [1],
            'contains range',
          );
          assertSame(
            await byRange({ seats: { eq: { empty: true } } }),
            [2],
            'eq empty',
          );
          assertSame(
            await byRange({ seats: { neq: { empty: true } } }),
            [1],
            'neq',
          );
          assertSame(
            await byRange({ seats: { in: [{ empty: true }] } }),
            [2],
            'in',
          );
          assertSame(
            await byRange({
              seats: { notIn: [{ empty: true }], isNull: false },
            }),
            [1],
            'notIn',
          );
          assertSame(
            await byRange({
              ticketBlock: { containsElement: 9007199254740500n },
            }),
            [2],
            'int8 element',
          );
          assertSame(await byRange({ price: { isNull: true } }), [2], 'isNull');
          assertSame(
            await byRange({
              price: { containedBy: { lower: '10', upper: 25 } },
            }),
            [1],
            'containedBy mixed args',
          );
          assertSame(
            await byRange({
              stay: { strictlyLeft: { lower: '2026-02-01', upper: null } },
            }),
            [1],
            'strictlyLeft',
          );
          assertSame(
            await byRange({ seats: { adjacent: { lower: 5, upper: 10 } } }),
            [1],
            'adjacent',
          );
          assertSame(
            await byRange({ seats: { strictlyRight: { lower: 0, upper: 1 } } }),
            [1],
            'strictlyRight',
          );
          assertSame(
            await byRange({
              seats: { notExtendsRight: { lower: 0, upper: 10 } },
            }),
            [1],
            'notExtendsRight',
          );
          assertSame(
            await byRange({
              seats: { notExtendsLeft: { lower: 0, upper: 1 } },
            }),
            [1],
            'notExtendsLeft',
          );
          // Bound comparisons are the positional operators against an
          // open-ended range (ranges.md "Bound filters"): "starts at or after
          // N" is `notExtendsLeft: [N,)`. Booking 1's seats are [1,5); the
          // other booking's are empty, which extends nowhere.
          assertSame(
            await byRange({
              seats: { notExtendsLeft: { lower: 1, upper: null } },
            }),
            [1],
            'lower(seats) >= 1',
          );
          assertSame(
            await byRange({
              seats: { notExtendsLeft: { lower: 2, upper: null } },
            }),
            [],
            'lower(seats) >= 2',
          );
          assertSame(
            await byRange({
              seats: { notExtendsRight: { lower: null, upper: 5 } },
            }),
            [1],
            'upper(seats) <= 5',
          );
        });

        await t.step('PostGIS: decode, operators, distance order', async () => {
          const places = await one(() =>
            client.place.findMany({ orderBy: { id: 'asc' } })
          );
          assertSame(
            places[0].location,
            { type: 'Point', coordinates: [13.4, 52.5], srid: 4326 },
            'geography point',
          );
          assertSame(places[0].footprint.srid, 3857, 'geometry srid');
          assertSame(
            places[0].route,
            {
              type: 'LineString',
              coordinates: [[0, 0], [1, 1]],
              srid: 4326,
            },
            'bare-subtype geometry',
          );
          assertSame(places[1].footprint, null, 'null geometry');

          const byGeo = async (where: Loose) =>
            (await one(() =>
              client.place.findMany({
                where,
                select: { id: true },
                orderBy: { id: 'asc' },
              })
            )).map((p: Loose) => p.id);
          const nearBerlin = { type: 'Point', coordinates: [13.4001, 52.5] };
          const aroundBerlin = {
            type: 'Polygon',
            coordinates: [[[13, 52], [13, 53], [14, 53], [14, 52], [13, 52]]],
          };
          assertSame(
            await byGeo({
              location: { dWithin: { from: nearBerlin, distance: 100 } },
            }),
            [1],
            'geography dWithin meters',
          );
          assertSame(
            await byGeo({ location: { intersects: aroundBerlin } }),
            [1],
            'geography intersects',
          );
          assertSame(
            await byGeo({ location: { coveredBy: aroundBerlin } }),
            [1],
            'geography coveredBy',
          );
          assertSame(
            await byGeo({ location: { bboxIntersects: aroundBerlin } }),
            [1],
            'geography bbox',
          );
          const point55 = { type: 'Point', coordinates: [5, 5] };
          const bigger = {
            type: 'Polygon',
            coordinates: [[[-1, -1], [-1, 11], [11, 11], [11, -1], [-1, -1]]],
          };
          assertSame(
            await byGeo({ footprint: { contains: point55 } }),
            [1],
            'geometry contains (column srid assumed)',
          );
          assertSame(
            await byGeo({
              footprint: { contains: { ...point55, srid: 3857 } },
            }),
            [1],
            'explicit matching srid',
          );
          assertSame(
            await byGeo({ footprint: { within: bigger } }),
            [1],
            'within',
          );
          assertSame(
            await byGeo({ footprint: { covers: point55 } }),
            [1],
            'covers',
          );
          assertSame(
            await byGeo({ footprint: { coveredBy: bigger } }),
            [1],
            'coveredBy',
          );
          assertSame(
            await byGeo({
              footprint: {
                equals: {
                  type: 'Polygon',
                  coordinates: [[[0, 0], [0, 10], [10, 10], [10, 0], [0, 0]]],
                },
              },
            }),
            [1],
            'equals',
          );
          assertSame(
            await byGeo({
              footprint: {
                touches: {
                  type: 'Polygon',
                  coordinates: [[[10, 0], [10, 10], [20, 10], [20, 0], [
                    10,
                    0,
                  ]]],
                },
              },
            }),
            [1],
            'touches',
          );
          assertSame(
            await byGeo({
              footprint: {
                crosses: {
                  type: 'LineString',
                  coordinates: [[5, 5], [15, 5]],
                },
              },
            }),
            [1],
            'crosses',
          );
          assertSame(
            await byGeo({
              footprint: {
                overlaps: {
                  type: 'Polygon',
                  coordinates: [[[5, 5], [5, 15], [15, 15], [15, 5], [5, 5]]],
                },
              },
            }),
            [1],
            'overlaps',
          );
          assertSame(
            await byGeo({
              footprint: {
                disjoint: {
                  type: 'Polygon',
                  coordinates: [[[100, 100], [100, 101], [101, 101], [
                    100,
                    100,
                  ]]],
                },
              },
            }),
            [1],
            'disjoint',
          );
          assertSame(
            await byGeo({
              footprint: {
                bboxIntersects: {
                  type: 'Polygon',
                  coordinates: [[[9, 9], [9, 12], [12, 12], [9, 9]]],
                },
              },
            }),
            [1],
            'geometry bbox',
          );
          assertSame(
            await byGeo({
              route: {
                bboxIntersects: {
                  type: 'Polygon',
                  coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]],
                },
              },
            }),
            [1],
            'bare geometry column op',
          );

          const paris = { type: 'Point', coordinates: [2.35, 48.85] };
          const nearest = await one(() =>
            client.place.findMany({
              select: { id: true },
              orderBy: { location: { distanceFrom: paris, dir: 'asc' } },
            })
          );
          assertSame(nearest.map((p: Loose) => p.id), [2, 1], 'KNN order asc');
          const farthest = await one(() =>
            client.place.findMany({
              select: { id: true },
              orderBy: { location: { distanceFrom: paris, dir: 'desc' } },
            })
          );
          assertSame(
            farthest.map((p: Loose) => p.id),
            [1, 2],
            'KNN order desc',
          );
        });

        await t.step('CustomSql: select, where, orderBy', async () => {
          const paris = { type: 'Point', coordinates: [2.35, 48.85] };
          const rows = await one(() =>
            client.place.findMany({
              select: {
                id: true,
                nameLength: true,
                distance: { args: { from: paris } },
              },
              orderBy: { id: 'asc' },
            })
          );
          assertSame(
            rows.map((p: Loose) => [p.id, p.nameLength]),
            [[1, 6], [2, 5]],
            'expression select',
          );
          assert(rows[0].distance > 800_000, 'computed distance value');
          assertSame(rows[1].distance, 0, 'zero distance');
          const near = await one(() =>
            client.place.findMany({
              where: { distance: { args: { from: paris }, lt: 1000 } },
              select: { id: true },
            })
          );
          assertSame(near.map((p: Loose) => p.id), [2], 'expression where');
          const short = await one(() =>
            client.place.findMany({
              where: { nameLength: { eq: 5 } },
              select: { id: true },
            })
          );
          assertSame(
            short.map((p: Loose) => p.id),
            [2],
            'argless expression where',
          );
          const byDistance = await one(() =>
            client.place.findMany({
              select: { id: true },
              orderBy: { distance: { args: { from: paris }, dir: 'desc' } },
            })
          );
          assertSame(
            byDistance.map((p: Loose) => p.id),
            [1, 2],
            'expression order',
          );
          const byLength = await one(() =>
            client.place.findMany({
              select: { id: true },
              orderBy: { nameLength: 'asc' },
            })
          );
          assertSame(
            byLength.map((p: Loose) => p.id),
            [2, 1],
            'argless expression order',
          );
          // App resolvers never reach SQL (specs/custom-columns.md).
          await assertThrows(
            () =>
              client.user.findMany({ where: { totalFBFriends: { gt: 1 } } }),
            'cannot appear in SQL',
            'app resolver in where',
          );
          await assertThrows(
            () => client.user.findMany({ orderBy: { totalFBFriends: 'asc' } }),
            'cannot appear in SQL',
            'app resolver in orderBy',
          );
        });

        await t.step('polymorphic BelongsTo: include + where', async () => {
          const revisions = await one(() =>
            client.revision.findMany({
              include: { Record: true },
              orderBy: { id: 'asc' },
            })
          );
          assertSame(revisions.length, 4, 'all revisions');
          assertSame(revisions[0].entity, 'Article', 'arm 1 disc');
          assertSame(revisions[0].Record.slug, 'hello', 'article arm fields');
          assertSame(revisions[0].Record.title, 'Hello', 'arm i18n resolution');
          assertSame(revisions[1].Record.url, 'https://v/1', 'video arm');
          assertSame(revisions[2].Record.content, 'a reply', 'comment arm');
          assertSame(
            revisions[3].Record.content,
            'first comment',
            'value-mapped arm (legacy-note → comment)',
          );
          assert(!('__arm' in revisions[0].Record), 'arm marker stripped');
          const narrow = await one(() =>
            client.revision.findMany({
              select: { id: true, Record: { select: { id: true } } },
              orderBy: { id: 'asc' },
            })
          );
          assertSame(
            narrow.map((r: Loose) => r.Record.id),
            [1, 1, 2, 1],
            'narrowed arm select',
          );
          const targeting = await one(() =>
            client.revision.findMany({
              where: { Record: { id: 1 } },
              select: { id: true },
              orderBy: { id: 'asc' },
            })
          );
          assertSame(
            targeting.map((r: Loose) => r.id),
            [1, 2, 4],
            'polymorphic where gates arms',
          );
          const none = await one(() =>
            client.revision.findMany({ where: { Record: null } })
          );
          assertSame(none.length, 0, 'polymorphic null filter');
        });

        await t.step(
          'polymorphic inverse: each owner reaches its arm (B105)',
          async () => {
            // Revisions (entity, record_id): 1 (Article, 1), 2 (Video, 1),
            // 3 (Comment, 2), 4 (legacy-note, 1) — record_id 1 names article
            // 1, video 1 and comment 1 alike.
            const reach = async (model: 'article' | 'video' | 'comment') =>
              (await one(() =>
                (client[model] as Loose).findMany({
                  select: {
                    id: true,
                    Revisions: { select: { id: true }, orderBy: { id: 'asc' } },
                    _count: { select: { Revisions: true } },
                    _max: { select: { Revisions: { id: true } } },
                  },
                  orderBy: { id: 'asc' },
                })
              )).map((row: Loose) => [
                row.id,
                row.Revisions.map((r: Loose) => r.id),
                row._count.Revisions,
                row._max.Revisions.id,
              ]);
            assertSame(
              await reach('article'),
              [[1, [1], 1, 1], [3, [], 0, null]],
              "article: its own revision, not video 1's or the legacy note",
            );
            assertSame(
              await reach('video'),
              [[1, [2], 1, 2], [2, [], 0, null]],
              'video',
            );
            assertSame(
              await reach('comment'),
              [[1, [4], 1, 4], [2, [3], 1, 3], [3, [], 0, null]],
              'comment: both of its values',
            );
            const filtered = async (where: Loose) =>
              (await one(() =>
                client.article.findMany({
                  where,
                  select: { id: true },
                  orderBy: { id: 'asc' },
                })
              )).map((row: Loose) => row.id);
            assertSame(
              await filtered({ Revisions: { some: {} } }),
              [1],
              'some',
            );
            assertSame(
              await filtered({ Revisions: { every: { id: 1 } } }),
              [1, 3],
              "every: video 1's revision is not article 1's",
            );
            assertSame(
              await filtered({ Revisions: { none: { id: 2 } } }),
              [1, 3],
              'none',
            );
            assertSame(
              await filtered({ Revisions: { _count: { gte: 2 } } }),
              [],
              '_count in where',
            );
            const ordered = await one(() =>
              client.video.findMany({
                select: { id: true },
                orderBy: { Revisions: { _count: 'desc' }, id: 'desc' },
              })
            );
            assertSame(
              ordered.map((row: Loose) => row.id),
              [1, 2],
              'ordering by _count',
            );
            // Through: taggings (topic, type, id) = (1, Article, 1),
            // (1, Video, 1), (2, Video, 1), (2, Article, 3).
            const through = async (
              model: 'topic' | 'article' | 'video',
              relation: string,
            ) =>
              (await one(() =>
                (client[model] as Loose).findMany({
                  select: {
                    id: true,
                    [relation]: {
                      select: { id: true },
                      orderBy: { id: 'asc' },
                    },
                    _count: { select: { [relation]: true } },
                  },
                  orderBy: { id: 'asc' },
                })
              )).map((row: Loose) => [
                row.id,
                row[relation].map((r: Loose) => r.id),
                row._count[relation],
              ]);
            assertSame(
              await through('topic', 'Articles'),
              [[1, [1], 1], [2, [3], 1]],
              'the far arm: a topic reaches the articles it tags',
            );
            assertSame(
              await through('topic', 'Videos'),
              [[1, [1], 1], [2, [1], 1]],
              'the far arm: and the videos',
            );
            assertSame(
              await through('article', 'Topics'),
              [[1, [1], 1], [3, [2], 1]],
              'the near arm: an article reaches its own taggings',
            );
            assertSame(
              await through('video', 'Topics'),
              [[1, [1, 2], 2], [2, [], 0]],
              'the near arm: a video too',
            );
          },
        );

        await t.step(
          'Custom app resolvers: batching, deps, nesting',
          async () => {
            const direct = await one(() =>
              client.user.findMany({
                select: { id: true, totalFBFriends: true },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(
              direct,
              [{ id: 1, totalFBFriends: 10 }, { id: 2, totalFBFriends: 20 }],
              'argless resolver values',
            );
            const noPk = await one(() =>
              client.user.findMany({
                select: { name: true, totalFBFriends: true },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(
              noPk,
              [
                { name: 'Alice', totalFBFriends: 10 },
                { name: 'Bob', totalFBFriends: 20 },
              ],
              'internal PK fetch stripped',
            );
            const withArgs = await one(() =>
              client.user.findMany({
                select: {
                  id: true,
                  mutualFriends: { args: { withUserId: 7 } },
                },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(
              withArgs,
              [{ id: 1, mutualFriends: 107 }, { id: 2, mutualFriends: 107 }],
              'args + relation deps (dep rows stripped)',
            );
            const nested = await one(() =>
              client.article.findMany({
                select: {
                  id: true,
                  User: { select: { id: true, totalFBFriends: true } },
                },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(
              nested.map((a: Loose) => a.User.totalFBFriends),
              [10, 10],
              'nested resolver, batched per level',
            );
          },
        );

        await t.step('aggregate', async () => {
          const users = await one(() =>
            client.user.aggregate({
              _count: true,
              _avg: { ratio: true },
              _sum: { tiny: true, ratio: true },
              _min: { createdAt: true },
              _max: { name: true },
            })
          );
          assertSame(
            users,
            {
              _count: 2,
              _avg: { ratio: 0.5 },
              _sum: { tiny: 3, ratio: 0.5 },
              _min: { createdAt: new Date('2026-01-01T00:00:00Z') },
              _max: { name: 'Bob' },
            },
            'user aggregates',
          );
          const payments = await one(() =>
            client.payment.aggregate({
              _count: { _all: true, receipt: true },
              _avg: { amount: true, fee: true },
              _sum: { fee: true, amount: true },
              _min: { paidOn: true },
            })
          );
          assertSame(
            payments,
            {
              _count: { _all: 2, receipt: 1 },
              _avg: { amount: '8.6725000000000000', fee: 4503599627370497 },
              _sum: { fee: 9007199254740994n, amount: '17.345' },
              _min: { paidOn: new Date('2026-03-01') },
            },
            'decimal/bigint aggregate carriers',
          );
          const empty = await one(() =>
            client.user.aggregate({
              where: { id: 999 },
              _count: { _all: true },
              _avg: { ratio: true },
              _sum: { tiny: true },
              _min: { name: true },
              _max: { createdAt: true },
            })
          );
          assertSame(
            empty,
            {
              _count: { _all: 0 },
              _avg: { ratio: null },
              _sum: { tiny: null },
              _min: { name: null },
              _max: { createdAt: null },
            },
            'empty set nulls',
          );
          const translated = await one(() =>
            client.article.aggregate({ _min: { title: true } })
          );
          assertSame(
            translated,
            { _min: { title: 'Hello' } },
            'aggregate over translated column',
          );
        });

        await t.step('groupBy', async () => {
          const groups = await one(() =>
            client.comment.groupBy({
              by: ['articleId'],
              _count: true,
              _max: { createdAt: true },
              orderBy: { articleId: 'asc' },
            })
          );
          assertSame(
            groups,
            [
              {
                articleId: 1,
                _count: 2,
                _max: { createdAt: new Date('2026-01-11T00:00:00Z') },
              },
              {
                articleId: 3,
                _count: 1,
                _max: { createdAt: new Date('2026-01-12T00:00:00Z') },
              },
            ],
            'grouped counts + max',
          );
          const having = await one(() =>
            client.comment.groupBy({
              by: ['articleId'],
              _count: true,
              having: { _count: { _all: { gt: 1 } } },
            })
          );
          assertSame(
            having.map((g: Loose) => g.articleId),
            [1],
            'having on aggregate',
          );
          const havingBy = await one(() =>
            client.comment.groupBy({
              by: ['articleId'],
              _count: true,
              having: {
                articleId: { gt: 1 },
                _min: { createdAt: { lt: new Date('2027-01-01') } },
                _avg: { userId: { gte: 1 } },
              },
            })
          );
          assertSame(
            havingBy.map((g: Loose) => g.articleId),
            [3],
            'having on by-column + blocks',
          );
          const havingLogic = await one(() =>
            client.comment.groupBy({
              by: ['articleId'],
              _count: true,
              having: {
                OR: [{ articleId: { eq: 1 } }, { articleId: { eq: 3 } }],
                NOT: { _count: { _all: { gt: 5 } } },
                AND: [{ _sum: { userId: { gte: 1 } } }],
              },
              orderBy: { _count: { _all: 'desc' } },
            })
          );
          assertSame(
            havingLogic.map((g: Loose) => g.articleId),
            [1, 3],
            'having closers + aggregate order',
          );
          const views = await one(() =>
            client.pageView.groupBy({
              by: ['path'],
              _count: { userId: true, _all: true },
              orderBy: { path: 'asc' },
            })
          );
          assertSame(
            views,
            [
              { path: '/a', _count: { userId: 2, _all: 2 } },
              { path: '/b', _count: { userId: 0, _all: 1 } },
            ],
            'count(col) vs count(*)',
          );
          const paged = await one(() =>
            client.comment.groupBy({
              by: ['articleId'],
              _count: true,
              orderBy: { articleId: 'asc' },
              page: 2,
              pageSize: 1,
            })
          );
          assertSame(
            paged.map((g: Loose) => g.articleId),
            [3],
            'grouped paging',
          );
        });

        await t.step('cursor pagination', async () => {
          const select = { id: true };
          const forward = await one(() =>
            client.comment.findMany({
              cursor: { id: 1 },
              take: 2,
              orderBy: { id: 'asc' },
              select,
            })
          );
          assertSame(
            forward.map((c: Loose) => c.id),
            [1, 2],
            'inclusive anchor',
          );
          const skipped = await one(() =>
            client.comment.findMany({
              cursor: { id: 1 },
              take: 2,
              skip: 1,
              orderBy: { id: 'asc' },
              select,
            })
          );
          assertSame(
            skipped.map((c: Loose) => c.id),
            [2, 3],
            'skip walks past',
          );
          const backward = await one(() =>
            client.comment.findMany({
              cursor: { id: 3 },
              take: -2,
              orderBy: { id: 'asc' },
              select,
            })
          );
          assertSame(backward.map((c: Loose) => c.id), [2, 3], 'negative take');
          const backSkip = await one(() =>
            client.comment.findMany({
              cursor: { id: 3 },
              take: -1,
              skip: 1,
              orderBy: { id: 'asc' },
              select,
            })
          );
          assertSame(backSkip.map((c: Loose) => c.id), [2], 'backward skip');
          const missing = await one(() =>
            client.comment.findMany({
              cursor: { id: 999 },
              take: 2,
              orderBy: { id: 'asc' },
              select,
            })
          );
          assertSame(missing, [], 'missing anchor yields nothing');
          // Article 2 is soft-deleted; 1 and 3 are live. A page anchored on
          // an invisible row starts at its position, and `skip: 1` (the
          // `endCursor` idiom) has nothing to step past (B112).
          const page = (cursor: number, skip: number, where: Loose = {}) =>
            client.article.findMany({
              cursor: { id: cursor },
              take: 3,
              skip,
              where,
              orderBy: { id: 'asc' },
              select,
            }).then((rows: Loose[]) => rows.map((a: Loose) => a.id));
          assertSame(await page(2, 0), [3], 'a soft-deleted anchor, skip 0');
          assertSame(await page(2, 1), [3], 'a soft-deleted anchor, skip 1');
          assertSame(await page(2, 2), [], '…and skip 2 steps past 3');
          assertSame(
            await page(1, 1, { slug: { neq: 'hello' } }),
            [3],
            'an anchor its where filters out',
          );
          assertSame(await page(1, 1), [3], 'a visible anchor is skipped');
          const multiKey = await one(() =>
            client.comment.findMany({
              cursor: { id: 2 },
              take: 2,
              orderBy: { createdAt: 'asc', id: 'asc' },
              select,
            })
          );
          assertSame(
            multiKey.map((c: Loose) => c.id),
            [2, 3],
            'compound keyset',
          );
          await assertThrows(
            () =>
              client.comment.findMany({
                cursor: { id: 1 },
                take: 0,
                orderBy: { id: 'asc' },
              }),
            'non-zero integer',
            'take: 0 rejected',
          );
        });

        await t.step('distinct', async () => {
          const perUser = await one(() =>
            client.comment.findMany({
              distinct: ['userId'],
              orderBy: { id: 'asc' },
              select: { id: true, userId: true },
            })
          );
          assertSame(
            perUser,
            [{ id: 1, userId: 2 }, { id: 2, userId: 1 }],
            'first row per user',
          );
          const limited = await one(() =>
            client.comment.findMany({
              distinct: ['userId'],
              orderBy: { id: 'asc' },
              select: { id: true },
              pageSize: 1,
            })
          );
          assertSame(limited.map((c: Loose) => c.id), [1], 'limit after dedup');
          const authors = await one(() =>
            client.article.findMany({
              distinct: ['userId'],
              select: { userId: true },
            })
          );
          assertSame(authors.length, 1, 'distinct without order');
          const embedded = await one(() =>
            client.article.findOne({
              where: { id: 1 },
              include: {
                Comments: {
                  distinct: ['userId'],
                  orderBy: { id: 'desc' },
                  select: { id: true },
                },
              },
            })
          );
          assertSame(
            embedded.Comments.map((c: Loose) => c.id),
            [2, 1],
            'distinct inside an embed',
          );
        });

        await t.step('views and materialized views', async () => {
          const stats = await one(() =>
            client.articleStats.findMany({ orderBy: { articleId: 'asc' } })
          );
          // Views have no DeletedAt tag: the soft-deleted article 2 shows.
          assertSame(
            stats.map((s: Loose) => [s.articleId, s.slug, s.commentCount]),
            [[1, 'hello', 2n], [2, 'bye', 0n], [3, 'third', 1n]],
            'view rows (bigint count decode)',
          );
          const busy = await one(() =>
            client.articleStats.findMany({
              where: { commentCount: { gt: 0n } },
              select: { articleId: true },
              orderBy: { articleId: 'asc' },
            })
          );
          assertSame(
            busy.map((s: Loose) => s.articleId),
            [1, 3],
            'view filter',
          );
          const trending = await one(() =>
            client.trendingArticle.findMany({ orderBy: { articleId: 'asc' } })
          );
          assertSame(trending.length, 3, 'matview rows');
          await client.trendingArticle.$refresh();
          await assertThrows(
            () => client.trendingArticle.$refresh({ concurrently: true }),
            'concurrently',
            'concurrent refresh needs a unique index',
          );
          await sql`create unique index trending_articles_pk
            on trending_articles (article_id)`;
          await client.trendingArticle.$refresh({ concurrently: true });
        });

        await t.step('parity with naive multi-query reads', async () => {
          const viaClient = await one(() =>
            client.article.findMany({
              include: {
                User: { select: { name: true } },
                Comments: { select: { id: true }, orderBy: { id: 'asc' } },
              },
              orderBy: { id: 'asc' },
            })
          );
          const naive = [];
          for (
            const article of await sql`
              select id, slug, user_id from articles
              where deleted_at is null order by id`
          ) {
            const [user] = await sql`
              select name from users where id = ${article.user_id}`;
            const comments = await sql`
              select id from comments where article_id = ${article.id} order by id`;
            naive.push({
              id: article.id,
              slug: article.slug,
              user: user.name,
              comments: comments.map((c) => c.id),
            });
          }
          assertSame(
            viaClient.map((a: Loose) => ({
              id: a.id,
              slug: a.slug,
              user: a.User.name,
              comments: a.Comments.map((c: Loose) => c.id),
            })),
            naive,
            'single statement matches naive reference',
          );
        });

        await t.step(
          'compilation is deterministic per query shape',
          async () => {
            // The alias counter is per statement, so one query shape always
            // yields one SQL text — the property that lets the driver's
            // prepared-statement cache do the caching
            // (specs/query-compilation.md runtime notes).
            const run = (id: number, name: string) =>
              one(() =>
                client.user.findMany({
                  where: { id: { gt: id }, name: { startsWith: name } },
                  include: {
                    Articles: {
                      select: { slug: true },
                      where: { tags: { contains: ['t1'] } },
                      orderBy: { createdAt: 'desc' },
                    },
                  },
                  orderBy: { id: 'asc' },
                  page: 1,
                  pageSize: 10,
                })
              );
            capture = true;
            await run(0, 'A');
            const first = captured.splice(0);
            await run(5, 'B');
            const second = captured.splice(0);
            capture = false;
            assertSame(first.length, 1, 'one captured statement per run');
            assertSame(
              first,
              second,
              'identical SQL text across parameter values',
            );
          },
        );

        await t.step('surface presence follows the model', () => {
          assert(
            client.payment.restore === undefined,
            'restore absent on untagged models',
          );
          assert(
            client.user.$translations === undefined,
            '$translations absent on untranslated models',
          );
          assert(
            client.article.$refresh === undefined,
            '$refresh absent off matviews',
          );
          assert(
            typeof client.$execute === 'function',
            '$execute is the sql tag',
          );
        });

        await t.step('misuse errors', async () => {
          await assertThrows(
            () => client.user.findMany({ where: { bogus: 1 } }),
            'unknown column user.bogus',
            'unknown column',
          );
          await assertThrows(
            () => client.user.findMany({ where: { name: { frobnicate: 1 } } }),
            "unknown operator 'frobnicate'",
            'unknown operator',
          );
          await assertThrows(
            () =>
              client.article.findMany({
                where: { Comments: { sometimes: {} } },
              }),
            "unknown relation filter 'sometimes'",
            'unknown relation filter',
          );
          await assertThrows(
            () =>
              client.article.findMany({
                include: { _count: { select: { User: true } } },
              }),
            '_count needs a list relation',
            'to-one _count',
          );
          await assertThrows(
            () =>
              client.apiKey.findMany({
                cursor: { token: 'tok' },
                take: 1,
                orderBy: { token: 'asc' },
              }),
            'has no primary key',
            'cursor pagination without row identity',
          );
          await assertThrows(
            () => client.user.findMany({ page: 2 }),
            '`page` requires `pageSize`',
            'page without pageSize',
          );
          await assertThrows(
            () =>
              client.comment.groupBy({
                by: ['articleId'],
                _count: true,
                page: 2,
              }),
            '`page` requires `pageSize`',
            'groupBy page without pageSize',
          );
          await assertThrows(
            () => client.user.aggregate({ where: { id: 1 } }),
            'at least one aggregate block',
            'empty aggregate',
          );
          await assertThrows(
            () => client.user.findMany({ orderBy: { id: 'sideways' } }),
            "`orderBy.id` must be 'asc', 'desc' or { dir, nulls }",
            'bad sort dir',
          );
          await assertThrows(
            () =>
              client.user.findMany({
                where: { settings: { as: 'object', where: {} } },
              }),
            'empty JSON filter condition',
            'empty json filter',
          );
          await assertThrows(
            () => client.user.findMany({ where: { settings: { frob: 1 } } }),
            "unknown JSON operator 'frob'",
            'unknown json operator',
          );
        });

        await t.step(
          'resolver misconfiguration surfaces at the query',
          async () => {
            const bad = createClient({
              cache: CACHE_OPTIONS,
              connection: sql,
              metadata,
              custom: {
                user: {
                  resolvers: {
                    totalFBFriends: { resolve: () => [] },
                    mutualFriends: { resolve: () => [] },
                  },
                },
                place: custom.place,
              } as never,
              defaultLang: 'en',
            }) as Loose;
            await assertThrows(
              () =>
                bad.user.findMany({
                  select: { id: true, totalFBFriends: true },
                }),
              'returned 0 values for 2 rows',
              'length mismatch',
            );

            // Custom columns need row identity: a PK-less model rejects them.
            const doctored = structuredClone(metadata) as Loose;
            doctored.models.articleStats.columns.fake = {
              column: 'fake',
              pgType: 'integer',
              decode: 'number',
              nullable: true,
              auto: false,
              generated: false,
              custom: 'app',
            };
            const pkless = createClient({
              cache: CACHE_OPTIONS,
              connection: sql,
              metadata: doctored,
              custom: {
                ...custom,
                articleStats: { resolvers: { fake: { resolve: () => [] } } },
              } as never,
              defaultLang: 'en',
            }) as Loose;
            await assertThrows(
              () => pkless.articleStats.findMany({ select: { fake: true } }),
              'has no primary key',
              'custom without row identity',
            );
          },
        );

        await t.step('createClient validates the artifact', async () => {
          const attempt = (
            mutate: (doctored: Loose) => void,
            fragment: string,
            label: string,
            customConfig: unknown = custom,
          ) => {
            const doctored = structuredClone(metadata) as Loose;
            mutate(doctored);
            return assertThrows(
              () =>
                createClient({
                  cache: CACHE_OPTIONS,
                  connection: sql,
                  metadata: doctored,
                  custom: customConfig as never,
                  defaultLang: 'en',
                }),
              fragment,
              label,
            );
          };
          await attempt(
            (doctored) =>
              (doctored as { version: number }).version = ARTIFACT_FORMAT + 1,
            'unsupported metadata version',
            'version gate',
          );
          await attempt(
            (doctored) =>
              doctored.models.user.relations.Bogus = {
                kind: 'hasMany',
                target: 'nope',
                pairs: [['id', 'id']],
              },
            "targets unknown model 'nope'",
            'dangling relation target',
          );
          await attempt(
            (doctored) =>
              doctored.models.user.relations.Bogus = {
                kind: 'hasManyThrough',
                target: 'user',
                through: 'nope',
                pairs: [['id', 'id']],
                targetPairs: [['id', 'id']],
              },
            "through unknown model 'nope'",
            'dangling through',
          );
          await attempt(
            (doctored) =>
              doctored.models.revision.relations.Record.discriminator.map = {
                Article: 'nope',
              },
            "discriminator maps to unknown model 'nope'",
            'dangling discriminator target',
          );
          await attempt(
            (doctored) => delete doctored.enums.paymentStatus,
            'references unknown enum:paymentStatus',
            'dangling enum reference',
          );
          await attempt(
            (doctored) =>
              doctored.models.article.i18n.columns = ['title', 'bogus'],
            'article.bogus is not a declared column',
            'i18n column check',
          );
          await attempt(
            (doctored) =>
              doctored.models.article.columns.search.sources = [
                'title',
                'slug',
              ],
            'mixes translated and untranslated sources',
            'mixed tsvector sources',
          );
          // A decode family this library does not know used to be loud only
          // where an operator looked for its roster: a plain read decoded
          // the column as text and said nothing (backlog B70).
          await attempt(
            (doctored) => doctored.models.user.columns.name.decode = 'martian',
            'user.name.decode is not a decode family this library knows',
            'unknown decode family',
          );
          await attempt(
            (doctored) => doctored.models.user.primaryKey = ['nope'],
            'user.primaryKey names "nope", which the model does not declare',
            'a primary key naming a column the artifact does not declare',
          );
          await attempt(
            (doctored) => {
              doctored.models.article.schema = doctored.models.user.schema;
              doctored.models.article.table = doctored.models.user.table;
            },
            'a table belongs to one model',
            'two models on one table',
          );
          await attempt(
            () => {},
            'Custom column user.totalFBFriends has no resolver',
            'missing resolver config',
            { place: custom.place },
          );
          await attempt(
            () => {},
            'CustomSql column place.distance has no expression',
            'missing expression config',
            { user: custom.user },
          );
        });

        await t.step('edge coverage: skips, empties, inference', async () => {
          const skip = await one(() =>
            client.user.findMany({
              where: { id: { lte: 2 } },
              orderBy: { name: undefined, id: 'asc' },
              select: { id: true, name: undefined },
            })
          );
          assertSame(skip, [{ id: 1 }, { id: 2 }], 'undefined keys skipped');
          const skipInclude = await one(() =>
            client.user.findOne({
              where: { id: 1 },
              include: { Profile: undefined },
            })
          );
          assert(!('Profile' in skipInclude), 'undefined include skipped');
          assertSame(
            (await one(() =>
              client.user.findMany({ where: { id: { notIn: [] } } })
            )).length,
            2,
            'empty notIn matches all',
          );
          assertSame(
            (await one(() => client.user.findMany({ where: { name: {} } })))
              .length,
            2,
            'empty operator object is a no-op',
          );
          const nullShorthand = await one(() =>
            client.user.findMany({
              where: { ratio: null },
              select: { id: true },
            })
          );
          assertSame(
            nullShorthand,
            [{ id: 2 }],
            'null condition means IS NULL',
          );
          const closers = await one(() =>
            client.user.findMany({
              where: {
                name: {
                  NOT: { eq: 'Zed' },
                  AND: [{ startsWith: 'A' }, { endsWith: 'e' }],
                  OR: { contains: 'li' },
                },
              },
              select: { id: true },
            })
          );
          assertSame(closers, [{ id: 1 }], 'field-level logical closers');
          assertSame(
            await one(() => client.user.findMany({ select: {} })),
            [{}, {}],
            'empty select',
          );
          const emptyEmbed = await one(() =>
            client.article.findOne({
              where: { id: 1 },
              include: { Comments: { select: {} } },
            })
          );
          assertSame(emptyEmbed.Comments, [{}, {}], 'empty embed select');
        });

        await t.step(
          'edge coverage: nested relations, counts, i18n',
          async () => {
            const nested = await one(() =>
              client.user.findOne({
                where: { id: 1 },
                select: {
                  id: true,
                  Articles: {
                    select: {
                      id: true,
                      Comments: {
                        select: { id: true },
                        orderBy: { id: 'asc' },
                      },
                      _count: { select: { Comments: true } },
                    },
                    orderBy: { id: 'asc' },
                  },
                },
              })
            );
            assertSame(
              nested.Articles,
              [
                {
                  id: 1,
                  Comments: [{ id: 1 }, { id: 2 }],
                  _count: { Comments: 2 },
                },
                { id: 3, Comments: [{ id: 3 }], _count: { Comments: 1 } },
              ],
              'relation + _count inside an embed',
            );
            const translatedCount = await one(() =>
              client.user.findOne({
                where: { id: 1 },
                select: {
                  id: true,
                  _count: {
                    select: {
                      Articles: { where: { title: { startsWith: 'H' } } },
                    },
                  },
                },
              })
            );
            assertSame(
              translatedCount._count.Articles,
              1,
              'count over translated filter',
            );
            const deletedCount = await one(() =>
              client.user.findOne({
                where: { id: 2 },
                select: {
                  id: true,
                  _count: {
                    select: { Articles: { where: {}, onlyDeleted: true } },
                  },
                },
              })
            );
            assertSame(
              deletedCount._count.Articles,
              1,
              'count with visibility flags',
            );
            const everyEmpty = await one(() =>
              client.article.findMany({
                where: { Comments: { every: {} } },
                select: { id: true },
                orderBy: { id: 'asc' },
              })
            );
            assertSame(
              everyEmpty,
              [{ id: 1 }, { id: 3 }],
              'every {}',
            );
            assertSame(
              (await one(() =>
                client.article.findMany({ where: { Comments: {} } })
              )).length,
              2,
              'empty relation filter',
            );
            const translatedRelation = await one(() =>
              client.user.findMany({
                where: { Articles: { some: { title: { startsWith: 'H' } } } },
                select: { id: true },
              })
            );
            assertSame(translatedRelation, [{ id: 1 }], 'i18n inside EXISTS');
            const byCount = await one(() =>
              client.user.findMany({
                select: { id: true },
                orderBy: { Articles: { _count: 'desc' }, id: 'asc' },
              })
            );
            assertSame(
              byCount,
              [{ id: 1 }, { id: 2 }],
              'order by soft-deletable count',
            );
            const byTranslated = await one(() =>
              client.comment.findMany({
                select: { id: true },
                orderBy: { Article: { title: 'asc' }, id: 'asc' },
              })
            );
            assertSame(
              byTranslated,
              [{ id: 1 }, { id: 2 }, { id: 3 }],
              'order via translated to-one leaf',
            );
            const nestedDeps = await one(() =>
              client.article.findOne({
                where: { id: 1 },
                select: {
                  id: true,
                  User: {
                    select: {
                      id: true,
                      mutualFriends: { args: { withUserId: 5 } },
                    },
                  },
                },
              })
            );
            assertSame(
              nestedDeps.User.mutualFriends,
              105,
              'nested resolver deps',
            );
          },
        );

        await t.step('edge coverage: geo, ranges, json inference', async () => {
          const geomOrder = await one(() =>
            client.place.findMany({
              select: { id: true },
              orderBy: {
                footprint: {
                  distanceFrom: {
                    type: 'Point',
                    coordinates: [1, 1],
                    srid: 3857,
                  },
                  dir: 'asc',
                },
              },
            })
          );
          assertSame(geomOrder.length, 2, 'geometry KNN with explicit srid');
          const bounds = await one(() =>
            client.booking.findMany({
              where: {
                seats: { contains: { lower: 1, upper: 4, bounds: '[]' } },
              },
              select: { id: true },
            })
          );
          assertSame(bounds, [{ id: 1 }], 'explicit bounds argument');
          const openLower = await one(() =>
            client.booking.findMany({
              where: {
                period: { overlaps: { lower: null, upper: '2026-01-15' } },
              },
              select: { id: true },
            })
          );
          assertSame(openLower, [{ id: 1 }], 'unbounded argument lower');
          const decoded = await one(() =>
            client.booking.findMany({
              select: { id: true, stay: true, localWindow: true },
              orderBy: { id: 'asc' },
            })
          );
          assertSame(
            decoded[0].stay,
            {
              lower: new Date('2026-01-01'),
              upper: new Date('2026-01-06'),
              bounds: '[)',
            },
            'daterange decode (canonicalized)',
          );
          assertSame(
            decoded[0].localWindow,
            {
              lower: new Date('2026-01-01T10:00:00Z'),
              upper: new Date('2026-01-01T12:00:00Z'),
              bounds: '[)',
            },
            'tsrange decode (UTC wall clock)',
          );

          const j = async (where: Loose) =>
            (await one(() =>
              client.user.findMany({ where, select: { id: true } })
            )).map((u: Loose) => u.id);
          const inObject = (condition: Loose, key = 'profile') => ({
            settings: {
              as: 'object',
              where: { filter: { key, condition } },
            },
          });
          assertSame(
            await j(inObject({ keys: { contains: ['public'] } })),
            [1],
            'keys inference',
          );
          assertSame(
            await j(inObject({ contains: 'ar' }, 'theme')),
            [1],
            'string-op inference',
          );
          assertSame(
            await j(
              inObject({ filter: { key: 'public', condition: { eq: true } } }),
            ),
            [1],
            'boolean sample inference',
          );
          assertSame(
            await j(inObject({ eq: ['x', 'y'] }, 'features')),
            [1],
            'array sample inference',
          );
          assertSame(
            await j(inObject({ eq: { public: true } })),
            [1],
            'object sample inference',
          );
          assertSame(
            await j(inObject({ contains: { public: true } })),
            [1],
            'contains-object inference',
          );
          assertSame(
            await j(inObject({ in: [3, 4] }, 'level')),
            [1],
            'in-sample inference',
          );
          assertSame(
            await j(inObject({ notIn: [99] }, 'level')),
            [1, 2],
            'notIn-sample inference',
          );
          assertSame(
            await j(inObject({ length: { gte: 2 } }, 'features')),
            [1],
            'length inference',
          );
          assertSame(
            await j({
              settings: {
                as: 'object',
                where: { neq: { theme: 'light', level: 1 } },
              },
            }),
            [1],
            'json neq',
          );
          assertSame(
            await j({
              settings: {
                as: 'object',
                isNull: false,
                NOT: { where: { contains: { theme: 'light' } } },
                AND: { where: { keys: { contains: ['theme'] } } },
                OR: [
                  { where: { contains: { theme: 'dark' } } },
                  { where: { contains: { theme: 'sepia' } } },
                ],
              },
            }),
            [1],
            'json logical closers',
          );
          assertSame(
            (await j({ settings: { as: 'object' } })).length,
            2,
            '`as` alone is a no-op',
          );
        });

        await t.step(
          'edge coverage: aggregates, cursor flips, clients',
          async () => {
            const aggSkip = await one(() =>
              client.user.aggregate({
                _min: { name: undefined, createdAt: true },
                _count: undefined,
              })
            );
            assertSame(
              aggSkip,
              { _min: { createdAt: new Date('2026-01-01T00:00:00Z') } },
              'undefined aggregate picks skipped',
            );
            const grouped = await one(() =>
              client.article.groupBy({
                by: ['userId'],
                _count: true,
                where: { slug: { neq: 'nope' } },
                having: {
                  AND: { _count: { _all: { gte: 1 } } },
                },
                orderBy: {
                  userId: 'asc',
                  _sum: undefined,
                  _count: { _all: undefined },
                },
              })
            );
            assertSame(
              grouped,
              [{ userId: 1, _count: 2 }],
              'groupBy soft-delete + where + skipped members',
            );
            const groupedTitle = await one(() =>
              client.article.groupBy({
                by: ['title'],
                _count: true,
                orderBy: { title: 'asc' },
              })
            );
            assertSame(
              groupedTitle,
              [{ title: 'Hello', _count: 1 }, { title: 'Tritiyo', _count: 1 }],
              'groupBy over a translated column',
            );
            const groupedIds = await one(() =>
              client.pageView.groupBy({
                by: ['id'],
                _count: true,
                orderBy: { id: 'asc' },
                pageSize: 2,
              })
            );
            assertSame(
              groupedIds.map((g: Loose) => g.id),
              [1n, 2n],
              'by-column decode (bigint)',
            );

            const flip = await one(() =>
              client.user.findMany({
                cursor: { id: 2 },
                take: -2,
                orderBy: { ratio: { dir: 'desc', nulls: 'last' }, id: 'desc' },
                select: { id: true },
              })
            );
            assertSame(flip, [{ id: 1 }, { id: 2 }], 'flipped dir + nulls');
            const flipAsc = await one(() =>
              client.user.findMany({
                cursor: { id: 1 },
                take: -2,
                orderBy: { ratio: { dir: 'asc', nulls: 'first' }, id: 'asc' },
                select: { id: true },
              })
            );
            // asc nulls-first order: bob(null), alice — anchored at alice.
            assertSame(
              flipAsc,
              [{ id: 2 }, { id: 1 }],
              'flipped asc + nulls first',
            );
            const flipRelation = await one(() =>
              client.article.findMany({
                cursor: { id: 3 },
                take: -2,
                orderBy: { Comments: { _count: 'desc' }, id: 'asc' },
                select: { id: true },
              })
            );
            assertSame(
              flipRelation,
              [{ id: 1 }, { id: 3 }],
              'flipped relation order',
            );
            const cursorTranslated = await one(() =>
              client.article.findMany({
                cursor: { id: 1 },
                take: 2,
                orderBy: { title: 'asc' },
                select: { id: true },
              })
            );
            assertSame(
              cursorTranslated,
              [{ id: 1 }, { id: 3 }],
              'cursor anchored on a translated order',
            );

            // QueryPromise surface: catch/finally dispatch too.
            let ranFinally = false;
            await client.user.findOne({ where: { id: 1 } })
              .finally(() => ranFinally = true);
            assert(ranFinally, 'finally dispatches');
            const caught = await client.user
              .findMany({ where: { bogus: 1 } })
              .catch((error: Error) => error.message);
            assertSame(
              caught.split(' — ')[0],
              'cosmo: unknown column user.bogus',
              'catch dispatches',
            );

            // No lang config at all: the chain is just "oldest" (lang asc).
            const langless = createClient({
              cache: CACHE_OPTIONS,
              connection: sql,
              metadata,
              custom: custom as never,
            }) as Loose;
            const oldest = await langless.article.findOne({
              where: { id: 1 },
              select: { title: true },
            });
            assertSame(oldest.title, 'Halo', 'chain without langs: oldest row');

            // URL connection string + no custom option (metadata without
            // custom columns).
            const stripped = structuredClone(metadata) as Loose;
            delete stripped.models.user.columns.totalFBFriends;
            delete stripped.models.user.columns.mutualFriends;
            delete stripped.models.place.columns.distance;
            delete stripped.models.place.columns.nameLength;
            const viaUrl = createClient({
              cache: CACHE_OPTIONS,
              connection: url,
              metadata: stripped,
            }) as Loose;
            try {
              assertSame(
                await viaUrl.user.findOne({
                  where: { id: 1 },
                  select: { id: true },
                }),
                { id: 1 },
                'URL connection',
              );
            } finally {
              await viaUrl.$execute.end();
            }

            // Explicit-but-false refresh options.
            await client.trendingArticle.$refresh({});
            await client.trendingArticle.$refresh({ concurrently: false });
          },
        );

        await t.step(
          'JSON null and SQL NULL are two tests (B222)',
          async () => {
            // Bob holds the JSON value null, everyone else something or SQL
            // NULL; restored afterwards.
            const [{ id: bob }] =
              await sql`select id from users where name = 'Bob'`;
            const before =
              await sql`select id, plain_json::text as v from users`;
            await sql`update users set plain_json = 'null'::json where id = ${bob}`;
            try {
              const ids = async (plainJson: Loose) =>
                (await client.user.findMany({
                  where: { plainJson },
                  withDeleted: true,
                  select: { id: true },
                  orderBy: { id: 'asc' },
                })).map((row: Loose) => row.id);
              const sqlNull = before.filter((row) =>
                row.v === null && row.id !== bob
              ).map((row) => row.id).sort((a, b) => a - b);
              assertSame(await ids({ isJsonNull: true }), [bob], 'JSON null');
              assertSame(await ids({ isNull: true }), sqlNull, 'SQL NULL only');
              assert(
                !(await ids({ isJsonNull: false })).includes(bob),
                'not JSON null',
              );
              await assertThrows(
                () =>
                  client.user.findMany({
                    where: { plainJson: { isJsonNull: 'yes' } },
                  }),
                'true or false',
                'a boolean',
              );
            } finally {
              for (const row of before) {
                await sql`update users set plain_json = ${row.v}::json where id = ${row.id}`;
              }
            }
          },
        );

        await t.step(
          'JsonNull writes the JSON null document (B360)',
          async () => {
            const [{ id: bob }] =
              await sql`select id from users where name = 'Bob'`;
            const [{ v: before }] =
              await sql`select plain_json::text as v from users where id = ${bob}`;
            const typeOf = async (id: number) =>
              (await sql`select json_typeof(plain_json) as t, plain_json is null as n
              from users where id = ${id}`)[0];
            try {
              await client.user.update({
                where: { id: bob },
                data: { plainJson: JsonNull },
              });
              assertSame(
                await typeOf(bob),
                { t: 'null', n: false },
                'the document null, not SQL NULL',
              );
              const read = await client.user.findOne({
                where: { id: bob },
                withDeleted: true,
                select: { plainJson: true },
              });
              assertSame(read.plainJson, null, 'reads as null');
              await client.user.updateMany({
                where: { id: bob },
                data: { plainJson: null },
              });
              assertSame(
                await typeOf(bob),
                { t: null, n: true },
                'null is SQL NULL',
              );
              // The batch path: a NOT NULL jsonb column holds the document.
              await client.user.createMany({
                data: ['jn1', 'jn2'].map((name, index) => ({
                  name,
                  email: `${name}@x.com`,
                  tags: [],
                  settings: index === 0 ? JsonNull : { theme: 'x' },
                })),
              });
              const made = await sql`select name, jsonb_typeof(settings) as t
              from users where name in ('jn1', 'jn2') order by name`;
              assertSame(
                made.map((row) => [row.name, row.t]),
                [['jn1', 'null'], ['jn2', 'object']],
                'createMany',
              );
            } finally {
              await sql`delete from users where name in ('jn1', 'jn2')`;
              await sql`update users set plain_json = ${before}::json where id = ${bob}`;
            }
          },
        );

        await t.step(
          'a row with no translation warns once per model (B339)',
          async () => {
            // `create` always writes a translation row, so a required
            // translated column types `string`; a row inserted another way
            // read null under it with nothing said.
            const warnings: Loose[] = [];
            const watched = createClient({
              cache: CACHE_OPTIONS,
              connection: sql,
              metadata,
              custom: custom as never,
              defaultLang: 'en',
              onWarning: (warning: Loose) => void warnings.push(warning),
            }) as Loose;
            // Translated rows say nothing.
            await watched.article.findMany({ select: { title: true } });
            assertSame(warnings.length, 0, 'every seeded row has one');
            await sql`insert into articles (id, user_id, slug, tags)
                      values (900, 1, 'b339-no-translation', '{}')`;
            try {
              const row = await watched.article.findOne({
                where: { id: 900 },
                select: { id: true, title: true, meta: true },
              });
              assertSame(row, { id: 900, title: null, meta: null }, 'null');
              assertSame(warnings.length, 1, 'one warning');
              assertSame(warnings[0].code, 'missing-translation', 'its code');
              assert(
                warnings[0].message.startsWith(
                  'cosmo: article.title read null, but it is a required translated column and its row has no translation row',
                ),
                warnings[0].message,
              );
              // Once per model: again, nested, and at another lang.
              await watched.user.findOne({
                where: { id: 1 },
                include: { Articles: { select: { title: true } } },
              });
              await watched.article.findMany({
                lang: 'bn',
                where: { id: 900 },
              });
              assertSame(warnings.length, 1, 'still one');
            } finally {
              await sql`delete from articles where id = 900`;
            }
          },
        );
      } finally {
        await sql.end();
        rmSync(dir, { recursive: true });
      }
    },
  );
});
