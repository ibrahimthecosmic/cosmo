// Hidden columns e2e (specs/hidden-columns.md): a `Hidden<T>` column is out
// of every default projection — reads, mutation returns, `omit` rows,
// relation defaults, streams — and back in the moment a `select` names it,
// while filters, ordering, aggregates and writes treat it like any column.
// Driven through pull → generate → createClient against the fixture DB; the
// live step pins that a change touching only a hidden column marks nothing.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  fixtureEntrySource,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The fixture entry with three columns hidden: a unique one on the busiest
 * model (composition — Hidden is orthogonal), one behind a relation, and one
 * on the FULL-identity table the live step writes to. */
function hiddenEntrySource(importSource: string): string {
  const base = fixtureEntrySource(importSource);
  const patches: [string, string][] = [
    ['  I18nTable,', '  Hidden,\n  I18nTable,'],
    [
      '  nickname: Nullable<Unique<string, string>>;',
      '  nickname: Nullable<Hidden<Unique<string, string>>>;',
    ],
    [
      'export interface Profile extends ProfilesBase {}',
      'export interface Profile extends ProfilesBase {\n' +
      '  bio: Nullable<Hidden<string>>;\n}',
    ],
    [
      'export interface FriendShip extends FriendShipsBase {}',
      'export interface FriendShip extends FriendShipsBase {\n' +
      '  note: Nullable<Hidden<string>>;\n}',
    ],
  ];
  let source = base;
  for (const [from, to] of patches) {
    if (!source.includes(from)) {
      throw new Error(`fixture entry drifted: ${from}`);
    }
    source = source.replace(from, to);
  }
  return source;
}

test('hidden: columns out of every default projection', async (t) => {
  await withDatabase(
    'hidden',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      // The live step needs a hidden column on the FULL-identity table (only
      // FULL gives the matcher a verifiable changed-column set).
      await admin.unsafe('ALTER TABLE friend_ships ADD COLUMN note text');
      const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
        url,
        hiddenEntrySource,
      );
      const setup = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--publication',
        'cosmo',
        '--metadata',
        metadataPath,
      ]);
      assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
            mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
          },
        },
        place: {
          expressions: {
            distance: { sql: (s: Loose) => s`0` },
            nameLength: { sql: (s: Loose) => s`length(name)` },
          },
        },
      };
      const sql = postgres(url, { max: 2, publications: 'cosmo' });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      } as never);

      try {
        await t.step('generate records the tag per column', () => {
          assertSame(
            metadata.models.user.columns.nickname.hidden,
            true,
            'the tagged column carries the flag',
          );
          assertSame(
            metadata.models.profile.columns.bio.hidden,
            true,
            'so does the one behind a relation',
          );
          assertSame(
            metadata.models.user.columns.name.hidden,
            undefined,
            'untagged columns say nothing',
          );
          // The tag rides beside the column's other facts, not instead of
          // them: nickname is still the unique the DB never declared.
          assertSame(
            metadata.models.user.uniques.nickname,
            ['nickname'],
            'Hidden<Unique<…>> keeps the unique group',
          );
        });

        await t.step(
          'reads: default rows drop it, select brings it',
          async () => {
            const alice = await client.user.findOne({ where: { id: 1 } });
            assert(alice !== null, 'alice reads back');
            assert(
              !('nickname' in alice),
              `default row carries no hidden column, got ${
                Object.keys(alice).join(',')
              }`,
            );
            assert(
              'name' in alice && 'email' in alice,
              'the rest is untouched',
            );
            const named = await client.user.findOne({
              where: { id: 1 },
              select: { id: true, nickname: true },
            });
            assertSame(named, { id: 1, nickname: 'ally' }, 'select reaches it');
            // `omit` narrows the default row; hidden is already out of it.
            const omitted = await client.user.findOne({
              where: { id: 1 },
              omit: { name: true },
            });
            assert(
              !('nickname' in omitted) && !('name' in omitted),
              'omit rows drop both',
            );
            const many = await client.user.findMany({ orderBy: { id: 'asc' } });
            assert(
              many.every((row: Loose) => !('nickname' in row)),
              'findMany agrees',
            );
            // A raw row source projects through the same plan.
            const raw = await client.user.$raw((s: Loose) =>
              s`select * from users where id = 1`
            );
            assert(!('nickname' in raw[0]), '$raw rows agree');
            // …and so does a stream.
            for await (const row of client.user.findMany({ stream: true })) {
              assert(!('nickname' in row), 'streamed rows agree');
              break;
            }
          },
        );

        await t.step('relations: the default shape drops it too', async () => {
          const included = await client.user.findOne({
            where: { id: 1 },
            include: { Profiles: true },
          });
          assert(included.Profiles !== null, 'the profile is there');
          assert(
            !('bio' in included.Profiles),
            `relation default drops its hidden column, got ${
              Object.keys(included.Profiles).join(',')
            }`,
          );
          const selected = await client.user.findOne({
            where: { id: 1 },
            select: { id: true, Profiles: { select: { bio: true } } },
          });
          assertSame(
            selected,
            { id: 1, Profiles: { bio: 'hi there' } },
            'selecting through the relation reaches it',
          );
        });

        await t.step('filters, ordering and aggregates keep it', async () => {
          const byNickname = await client.user.findOne({
            where: { nickname: 'ally' },
            select: { id: true },
          });
          assertSame(byNickname, { id: 1 }, 'a hidden column filters');
          const sorted = await client.user.findMany({
            where: { nickname: { isNull: false } },
            orderBy: { nickname: 'asc' },
            select: { id: true },
          });
          assertSame(sorted, [{ id: 1 }], 'and sorts');
          const counted = await client.user.aggregate({
            _count: { nickname: true },
          });
          assertSame(counted._count.nickname, 1, 'and aggregates');
          const grouped = await client.user.groupBy({
            by: ['nickname'],
            _count: true,
            orderBy: { nickname: 'asc' },
          });
          assertSame(grouped.length, 2, 'and groups (one null bucket)');
        });

        await t.step(
          'writes: created and updated, never returned',
          async () => {
            const created = await client.user.create({
              data: {
                name: 'Dana',
                email: 'dana@example.com',
                tags: [],
                settings: {},
                nickname: 'dan',
              },
            });
            assert(
              !('nickname' in created),
              'the create row drops it like any read',
            );
            const readBack = await client.user.findOne({
              where: { id: created.id },
              select: { nickname: true },
            });
            assertSame(readBack, { nickname: 'dan' }, 'but it was written');
            const updated = await client.user.update({
              where: { id: created.id },
              data: { nickname: 'dana' },
            });
            assert(!('nickname' in updated), 'the update row drops it');
            const deleted = await client.user.delete({
              where: { id: created.id },
              force: true,
            });
            assert(!('nickname' in deleted), 'so does the delete row');
          },
        );

        await t.step('live: a hidden-only change marks nothing', async () => {
          const events: Loose[] = [];
          const sub = client.friendShip.findMany({
            where: { userId: 1 },
            orderBy: { friendId: 'asc' },
            subscribe: true,
          });
          sub.on('data', (rows: Loose) => events.push(rows));
          // Wait for the first emission, then for the transport to be live —
          // a write only marks once the replication stream is consuming.
          for (let n = 0; events.length === 0; n++) {
            assert(n < 200, 'no initial data');
            await sleep(50);
          }
          assert(
            !('note' in events[0].data[0]),
            'live rows drop the hidden column',
          );
          // A real change to a projected column: under FULL identity the
          // matcher compares images, so `created_at = created_at` would be
          // deduped as verifiably unchanged (specs/subscriptions.md).
          for (let n = 0; events.length === 1; n++) {
            await admin`update friend_ships
                        set created_at = created_at + interval '1 second'
                        where user_id = 1 and friend_id = 2`;
            await sleep(250);
            assert(n < 40, 'the stream never went live');
          }
          await sleep(500); // drain the window
          const settled = events.length;
          const marks = client.$metrics().live.marks;
          await admin`update friend_ships set note = 'shh'
                      where user_id = 1 and friend_id = 2`;
          await sleep(1500);
          assertSame(
            events.length,
            settled,
            'a change to only the hidden column refreshes nothing',
          );
          assertSame(
            client.$metrics().live.marks - marks,
            0,
            'it never even marks the subscription',
          );
          // Selecting it puts the column in the statement's read set, so the
          // same write does refresh that subscription.
          const watching = client.friendShip.findMany({
            where: { userId: 1 },
            orderBy: { friendId: 'asc' },
            select: { friendId: true, note: true },
            subscribe: true,
          });
          const seen: Loose[] = [];
          watching.on('data', (rows: Loose) => seen.push(rows));
          for (let n = 0; seen.length === 0; n++) {
            assert(n < 200, 'no initial data for the watching subscription');
            await sleep(50);
          }
          assertSame(
            seen[0].data[0].note,
            'shh',
            'it reads the column it selected',
          );
          await admin`update friend_ships set note = 'louder'
                      where user_id = 1 and friend_id = 2`;
          for (let n = 0; seen.length === 1; n++) {
            assert(n < 100, 'the selecting subscription never refreshed');
            await sleep(50);
          }
          assertSame(
            seen[1].data[0].note,
            'louder',
            'and refreshes on its change',
          );
          assertSame(
            events.length,
            settled,
            'the default subscription still slept through it',
          );
          sub.destroy();
          watching.destroy();
        });
      } finally {
        // $disconnect never ends a caller-supplied instance
        // (specs/client-lifecycle.md) — and the scratch database cannot drop
        // while its replication slot is still attached.
        await client.$disconnect();
        await sleep(50);
        await sql.end();
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
