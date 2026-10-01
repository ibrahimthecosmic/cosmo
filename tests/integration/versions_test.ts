// UpdatedAt / Version e2e (specs/timestamps-versions.md): the owned columns
// on create, the bump on every update-kind verb (update, translation-only
// update, soft delete, restore, bulk), `ifVersion` on the singular verbs
// (success, conflict, not-found, upsert's branch choice), the typed error,
// toSQL and transactions — through pull → generate → createClient against
// the fixture DB.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import {
  CosmoError,
  createClient,
  NotFoundError,
  VersionConflictError,
} from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

/** Run `fn`, return what it threw (fail when it did not throw). */
async function thrown(fn: () => Promise<unknown>): Promise<Loose> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error, got none');
}

test('versions: UpdatedAt / Version columns and ifVersion', async (t) => {
  await withDatabase(
    'versions',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      assertSame(
        [metadata.models.article.updatedAt, metadata.models.article.version],
        ['updatedAt', 'version'],
        'generate records the owned columns',
      );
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
      let statements = 0;
      const texts: string[] = [];
      const sql = postgres(url, {
        max: 1,
        debug: (_connection: number, query: string) => {
          statements++;
          texts.push(query);
        },
      });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
      } as never);
      await client.user.findOne({ where: { id: 1 } }); // warm the connection
      const one = async (run: () => Promise<Loose>): Promise<Loose> => {
        const before = statements;
        const result = await run();
        assert(
          statements - before === 1,
          `expected 1 statement, saw ${statements - before}`,
        );
        return result;
      };
      const pick = { id: true, slug: true, version: true, updatedAt: true };

      try {
        let stamp: Date;
        await t.step('create: version 1 and a fresh stamp', async () => {
          const created = await one(() =>
            client.article.create({
              data: {
                userId: 1,
                slug: 'versioned',
                tags: [],
                title: 'V',
                meta: { description: '', keywords: [] },
                content: 'c',
              },
              select: pick,
            })
          );
          assertSame(
            [created.version, created.updatedAt instanceof Date],
            [1, true],
            'born at 1',
          );
          stamp = created.updatedAt;
        });

        await t.step(
          'update: bumps the counter and advances the stamp',
          async () => {
            const next = await one(() =>
              client.article.update({
                where: { slug: 'versioned' },
                data: { tags: { push: 'x' } },
                select: pick,
              })
            );
            assert(next.version === 2, `version ${next.version}`);
            assert(
              next.updatedAt.getTime() >= stamp.getTime(),
              'stamp advanced',
            );
            // A translations-only update still writes the parent row.
            const translated = await one(() =>
              client.article.update({
                where: { slug: 'versioned' },
                data: { title: 'V2' },
                lang: 'bn',
                select: { version: true, title: true },
              })
            );
            assertSame(translated, { version: 3, title: 'V2' }, 'i18n bump');
          },
        );

        await t.step(
          'ifVersion: matching guard passes, stale guard conflicts',
          async () => {
            const guarded = await one(() =>
              client.article.update({
                where: { slug: 'versioned' },
                ifVersion: 3,
                data: { tags: { push: 'y' } },
                select: { version: true },
              })
            );
            assertSame(guarded, { version: 4 }, 'guarded update');
            const error = await thrown(() =>
              client.article.update({
                where: { slug: 'versioned' },
                ifVersion: 3,
                data: { tags: { push: 'z' } },
              })
            );
            assert(error instanceof VersionConflictError, 'class');
            assert(error instanceof CosmoError, 'CosmoError');
            assert(!(error instanceof NotFoundError), 'not NotFound');
            assertSame(
              [error.model, error.verb, error.expected],
              ['article', 'update', 3],
              'fields',
            );
            assert(
              error.message.includes('expected version 3'),
              error.message,
            );
            const unchanged = await client.article.findOne({
              where: { slug: 'versioned' },
              select: { version: true, tags: true },
            });
            assertSame(unchanged, { version: 4, tags: ['x', 'y'] }, 'no write');
            // A missing row is still not-found, guard or no guard.
            const missing = await thrown(() =>
              client.article.update({
                where: { slug: 'nope' },
                ifVersion: 1,
                data: { tags: [] },
              })
            );
            assert(missing instanceof NotFoundError, 'missing → NotFoundError');
          },
        );

        await t.step(
          'soft delete and restore bump; ifVersion follows visibility',
          async () => {
            const deleted = await one(() =>
              client.article.delete({
                where: { slug: 'versioned' },
                ifVersion: 4,
                select: { version: true, deletedAt: true },
              })
            );
            assert(deleted.version === 5, `deleted version ${deleted.version}`);
            assert(deleted.deletedAt instanceof Date, 'soft-deleted');
            // Hidden by visibility: the guard never speaks, the verb says
            // not-found.
            const hidden = await thrown(() =>
              client.article.update({
                where: { slug: 'versioned' },
                ifVersion: 1,
                data: { tags: [] },
              })
            );
            assert(hidden instanceof NotFoundError, 'hidden → NotFoundError');
            // withDeleted makes it present again — and a stale guard conflicts.
            const stale = await thrown(() =>
              client.article.update({
                where: { slug: 'versioned' },
                withDeleted: true,
                ifVersion: 1,
                data: { tags: [] },
              })
            );
            assert(
              stale instanceof VersionConflictError,
              'withDeleted conflict',
            );
            const restoreStale = await thrown(() =>
              client.article.restore({
                where: { slug: 'versioned' },
                ifVersion: 4,
              })
            );
            assert(
              restoreStale instanceof VersionConflictError,
              'restore stale',
            );
            const restored = await one(() =>
              client.article.restore({
                where: { slug: 'versioned' },
                ifVersion: 5,
                select: { version: true, deletedAt: true },
              })
            );
            assertSame(restored, { version: 6, deletedAt: null }, 'restored');
            // Restore addresses deleted rows only: a live row is not present.
            const live = await thrown(() =>
              client.article.restore({
                where: { slug: 'versioned' },
                ifVersion: 6,
              })
            );
            assert(
              live instanceof NotFoundError,
              `live row → NotFoundError, got ${live?.name}: ${live?.message}`,
            );
          },
        );

        await t.step(
          'upsert: ifVersion picks the branch on presence',
          async () => {
            const before = await client.article.count();
            const conflict = await thrown(() =>
              client.article.upsert({
                where: { slug: 'versioned' },
                ifVersion: 1,
                update: { tags: [] },
                create: {
                  userId: 1,
                  slug: 'versioned',
                  tags: [],
                  title: 'X',
                  meta: { description: '', keywords: [] },
                  content: 'c',
                },
              })
            );
            assert(conflict instanceof VersionConflictError, 'present, stale');
            assert(await client.article.count() === before, 'nothing created');
            const updated = await one(() =>
              client.article.upsert({
                where: { slug: 'versioned' },
                ifVersion: 6,
                update: { tags: ['u'] },
                create: {
                  userId: 1,
                  slug: 'versioned',
                  tags: [],
                  title: 'X',
                  meta: { description: '', keywords: [] },
                  content: 'c',
                },
                select: { version: true, tags: true },
              })
            );
            assertSame(updated, { version: 7, tags: ['u'] }, 'matched update');
            const created = await one(() =>
              client.article.upsert({
                where: { slug: 'fresh' },
                ifVersion: 9,
                update: { tags: [] },
                create: {
                  userId: 1,
                  slug: 'fresh',
                  tags: ['n'],
                  title: 'F',
                  meta: { description: '', keywords: [] },
                  content: 'c',
                },
                select: { slug: true, version: true },
              })
            );
            assertSame(
              created,
              { slug: 'fresh', version: 1 },
              'absent → create',
            );
          },
        );

        await t.step(
          'bulk verbs bump; where.version is the bulk spelling',
          async () => {
            const bumped = await one(() =>
              client.article.updateMany({
                where: { slug: { in: ['versioned', 'fresh'] } },
                data: { tags: { push: 'b' } },
              })
            );
            assertSame(bumped, 2, 'two rows');
            const versions = await client.article.findMany({
              where: { slug: { in: ['versioned', 'fresh'] } },
              orderBy: { slug: 'asc' },
              select: { slug: true, version: true },
            });
            assertSame(
              versions,
              [{ slug: 'fresh', version: 2 }, {
                slug: 'versioned',
                version: 8,
              }],
              'bulk bump',
            );
            const guardedBulk = await client.article.updateMany({
              where: { slug: 'fresh', version: 1 },
              data: { tags: [] },
            });
            assertSame(guardedBulk, 0, 'stale bulk guard matches nothing');
            const soft = await client.article.deleteMany({
              where: { slug: 'fresh' },
            });
            assertSame(soft, 1, 'soft-deleted');
            const afterDelete = await client.article.findOne({
              where: { slug: 'fresh' },
              onlyDeleted: true,
              select: { version: true },
            });
            assertSame(afterDelete, { version: 3 }, 'deleteMany bump');
            const restored = await client.article.restoreMany({
              where: { slug: 'fresh' },
            });
            assertSame(restored, 1, 'restored');
            const afterRestore = await client.article.findOne({
              where: { slug: 'fresh' },
              select: { version: true },
            });
            assertSame(afterRestore, { version: 4 }, 'restoreMany bump');
          },
        );

        await t.step(
          'toSQL, transactions and the untagged-model guard',
          async () => {
            const described = await client.article.update({
              where: { slug: 'versioned' },
              ifVersion: 8,
              data: { tags: [] },
            }).toSQL();
            assert(described.text.includes('as __present'), described.text);
            assert(described.text.includes('"version" = '), 'guard predicate');
            // A conflict inside a transaction surfaces to the caller and rolls
            // the transaction back.
            const error = await thrown(() =>
              client.$transaction(async (tx: Loose) => {
                await tx.article.update({
                  where: { slug: 'versioned' },
                  data: { tags: ['tx'] },
                });
                await tx.article.update({
                  where: { slug: 'versioned' },
                  ifVersion: 1,
                  data: { tags: ['never'] },
                });
              })
            );
            assert(error instanceof VersionConflictError, 'tx conflict');
            const after = await client.article.findOne({
              where: { slug: 'versioned' },
              select: { version: true, tags: true },
            });
            assertSame(after, { version: 8, tags: ['u', 'b'] }, 'rolled back');
            // The type layer never-blocks this; the runtime says why.
            await assertThrows(
              () =>
                client.user.update({
                  where: { id: 1 },
                  ifVersion: 1,
                  data: { name: 'x' },
                }),
              'user has no Version column',
              'untagged model',
            );
          },
        );
        await t.step('an empty payload is a read (B218)', async () => {
          const before = await client.article.findOne({
            where: { slug: 'versioned' },
            select: pick,
          });
          const writes = () =>
            texts.filter((text) => /\bupdate "public"\."articles"/.test(text))
              .length;
          const written = writes();
          assert(written > 0, 'the log sees the earlier updates');
          const read = await one(() =>
            client.article.update({
              where: { slug: 'versioned' },
              data: {},
              select: pick,
            })
          );
          assertSame(
            read,
            before,
            'update({ data: {} }) returns the row as is',
          );
          // Find-or-create: the update branch is a lookup.
          const found = await one(() =>
            client.article.upsert({
              where: { slug: 'versioned' },
              create: {
                userId: 1,
                slug: 'versioned',
                tags: [],
                title: 'never',
                meta: { description: '', keywords: [] },
                content: 'c',
              },
              update: {},
              select: pick,
            })
          );
          assertSame(found, before, 'upsert({ update: {} })');
          assertSame(
            await client.article.updateMany({
              where: { slug: 'versioned' },
              data: {},
            }),
            1,
            'updateMany counts the match',
          );
          // ifVersion still checks, and does not bump.
          assertSame(
            (await client.article.update({
              where: { slug: 'versioned' },
              ifVersion: before.version,
              data: {},
              select: pick,
            })).version,
            before.version,
            'a matching guard',
          );
          assert(
            (await thrown(() =>
              client.article.update({
                where: { slug: 'versioned' },
                ifVersion: before.version - 1,
                data: {},
              })
            )) instanceof VersionConflictError,
            'a stale guard still conflicts',
          );
          assertSame(writes(), written, 'no UPDATE reached the server');
          assert(
            (await thrown(() =>
              client.article.update({ where: { slug: 'nope' }, data: {} })
            )).name === 'NotFoundError',
            'a miss is still NotFoundError',
          );
          assertSame(
            await client.article.findOne({
              where: { slug: 'versioned' },
              select: pick,
            }),
            before,
            'nothing changed',
          );
        });
      } finally {
        await sql.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
