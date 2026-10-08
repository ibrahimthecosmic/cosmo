// Extensible scalars e2e (specs/extensible-scalars.md): `pull` spells types
// with no family as Opaque and pgvector columns as Vector, `generate`
// records the families (and vector dims), `--classes` emits the carriers,
// and the client round-trips Opaque values through a registered codec (or as
// text), filters by identity (citext's own equality), and runs vector
// distance filters and ordering — on the native and the jsonb transport.
import { test } from '../runtime.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { createClient, DataError } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  fixtureEntrySource,
  importSourceFor,
  makeProjectDir,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

function same(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  assert(a === b, `${label}:\n  actual:   ${a}\n  expected: ${b}`);
}

async function rejects(
  run: () => Promise<unknown>,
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

const LTREE = {
  parse: (text: string) => text.split('.'),
  serialize: (path: string[]) => path.join('.'),
};

test('extensible scalars: Opaque pass-through and Vector, pull → generate → client', async (t) => {
  await withDatabase(
    'scalars',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const dir = makeProjectDir();
      const importSource = importSourceFor(dir);
      const base = join(dir, 'models.base.ts');
      const entry = join(dir, 'models.ts');
      const metadataPath = join(dir, 'cosmo.metadata.ts');
      const classesPath = join(dir, 'models.classes.ts');
      const flags = [
        '--url',
        url,
        '--base',
        base,
        '--entry',
        entry,
        '--import',
        importSource,
      ];
      const pull = await runCli(['pull', ...flags, '--no-scaffold']);
      assert(pull.code === 0, `pull failed: ${pull.err}\n${pull.out}`);
      writeFileSync(entry, fixtureEntrySource(importSource));
      const generate = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
        '--classes',
        classesPath,
      ]);
      assert(generate.code === 0, `generate: ${generate.err}\n${generate.out}`);
      const metadata = (await import(`file://${metadataPath}`)).metadata;

      await t.step('pull spells Opaque and Vector; nothing is unknown', () => {
        const text = readFileSync(base, 'utf8');
        assertContains(text, "handle: Unique<Opaque<'citext'>>;");
        assertContains(text, "path: Opaque<'ltree'>;");
        // A citext[] is a list of its text (B368).
        assertContains(text, 'aliases: Nullable<ScalarList<string>>;');
        assertContains(text, 'embedding: Nullable<Vector<3>>;');
        assertContains(text, 'anyVec: Vector;');
        // The fixture's xml column, previously `unknown` + comment.
        assertContains(text, "legacyBlob: Nullable<Opaque<'xml'>>;");
        assert(!text.includes('unknown'), 'no unknown column');
        assert(!text.includes('unmapped'), 'no unmapped comment');
        assertContains(text, '  Opaque,\n');
        assertContains(text, '  Vector,\n');
      });

      await t.step(
        'generate records the families, dims, and the narrowing',
        () => {
          const columns = metadata.models.document.columns;
          assert(columns.handle.decode === 'opaque', 'citext decode');
          assert(columns.handle.pgType === 'citext', 'citext pgType');
          assert(
            columns.aliases.decode === 'scalarList:string',
            'citext[] decode',
          );
          assert(columns.aliases.pgType === 'citext[]', 'citext[] pgType');
          // Narrowed to Opaque<'ltree', string[]> in the entry: still opaque.
          assert(columns.path.decode === 'opaque', 'ltree stays opaque');
          assert(
            columns.embedding.decode === 'vector' &&
              columns.embedding.dims === 3,
            'vector(3) decode + dims',
          );
          assert(
            columns.anyVec.decode === 'vector' &&
              columns.anyVec.dims === undefined,
            'bare vector has no dims',
          );
          assert(
            metadata.models.user.columns.legacyBlob.decode === 'opaque',
            'xml stays opaque',
          );
          assert(
            metadata.models.document.uniques.handle !== undefined,
            'unique',
          );
        },
      );

      await t.step(
        '--classes emits unknown for Opaque, number[] for Vector',
        () => {
          const text = readFileSync(classesPath, 'utf8');
          assertContains(text, 'declare handle: unknown;');
          assertContains(text, 'declare path: unknown;');
          assertContains(text, 'declare embedding: number[] | null;');
          assertContains(text, 'declare anyVec: number[];');
        },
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
            distance: { sql: (sql_: Loose) => sql_`0` },
            nameLength: { sql: (sql_: Loose) => sql_`0` },
          },
        },
      };
      const sql = postgres(url, { max: 2 });
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        scalars: { ltree: LTREE },
      } as never) as Loose;

      try {
        await t.step(
          'createClient rejects a codec for a type no column carries',
          () => {
            let message = '';
            try {
              createClient({
                connection: sql,
                metadata,
                custom: custom as never,
                scalars: { hstore: LTREE },
              } as never);
            } catch (error) {
              message = (error as Error).message;
            }
            assertContains(
              message,
              "scalars['hstore'] matches no Opaque column",
            );
          },
        );

        await t.step(
          'a malformed ltree from a request is a DataError (B388)',
          async () => {
            // The input function says "syntax error" (42601), with no position
            // in the statement: the value's fault, not cosmo's SQL.
            const caught = await client.document
              .findMany({ where: { path: { eq: ['docs', ''] } } })
              .catch((error: unknown) => error);
            assert(caught instanceof DataError, `a DataError: ${caught}`);
            assertContains(caught.message, 'ltree syntax error');
            same(caught.code, '42601', 'the code kept');
          },
        );

        await t.step(
          'reads: codec carriers, text pass-through, vectors',
          async () => {
            const docs = await client.document.findMany({
              orderBy: { id: 'asc' },
            });
            same(
              docs.map((d: Loose) => d.path),
              [['docs', 'guide', 'intro'], ['docs', 'api'], ['misc']],
              'ltree through the codec',
            );
            same(
              docs.map((d: Loose) => d.handle),
              ['Readme', 'Api', 'Orphan'],
              'citext as text',
            );
            same(docs[0].aliases, ['README', 'Read-Me'], 'citext[] as a list');
            same(
              docs.map((d: Loose) => d.embedding),
              [[1, 0, 0], [0, 1, 0], null],
              'vectors as number[]',
            );
            same(docs[1].anyVec, [1, 2], 'bare vector');
            // The jsonb transport (include) carries the same shapes.
            const alice = await client.user.findOne({
              where: { id: 1 },
              include: { Documents: { orderBy: { id: 'asc' } } },
            });
            same(
              alice.Documents.map((
                d: Loose,
              ) => [d.path, d.embedding, d.handle]),
              [
                [['docs', 'guide', 'intro'], [1, 0, 0], 'Readme'],
                [['docs', 'api'], [0, 1, 0], 'Api'],
              ],
              'nested rows decode alike',
            );
          },
        );

        await t.step(
          'filters: identity through the codec, citext equality',
          async () => {
            const byPath = await client.document.findMany({
              where: { path: { eq: ['docs', 'api'] } },
            });
            same(byPath.map((d: Loose) => d.handle), ['Api'], 'codec eq');
            const inPaths = await client.document.findMany({
              where: { path: { in: [['misc'], ['docs', 'api']] } },
              orderBy: { id: 'asc' },
            });
            same(inPaths.map((d: Loose) => d.handle), ['Api', 'Orphan'], 'in');
            // citext: the database's own equality is case-insensitive.
            const readme = await client.document.findMany({
              where: { handle: 'readme' },
            });
            same(readme.map((d: Loose) => d.id), [1], 'citext eq ignores case');
            const notReadme = await client.document.count({
              where: { handle: { notIn: ['README', 'API'] } },
            });
            same(notReadme, 1, 'notIn');
            const nulls = await client.document.count({
              where: { aliases: { isNull: true } },
            });
            same(nulls, 2, 'isNull');
            // The type's own operators are `where.$sql` (the contrib-zoo
            // closure, specs/extensible-scalars.md): an ltree ancestor test,
            // and citext's LIKE, which is case-insensitive like its `=`.
            const underDocs = await client.document.findMany({
              where: {
                $sql: (col: Loose, s: Loose) =>
                  s`${col('path')} <@ ${'docs'}::ltree`,
              },
              orderBy: { id: 'asc' },
              select: { handle: true },
            });
            same(
              underDocs.map((d: Loose) => d.handle),
              ['Readme', 'Api'],
              'ltree ancestor through $sql',
            );
            const likeRe = await client.document.findMany({
              where: {
                $sql: (col: Loose, s: Loose) =>
                  s`${col('handle')} like ${'re%'}`,
              },
              select: { handle: true },
            });
            same(
              likeRe.map((d: Loose) => d.handle),
              ['Readme'],
              'citext like ignores case',
            );
          },
        );

        await t.step(
          'groupBy on opaque columns: grouped and ordered by the column (B302)',
          async () => {
            // orderBy on a grouped opaque column named an ungrouped one: a
            // 42803 for each of citext, ltree and citext[].
            const byHandle = await client.document.groupBy({
              by: ['handle'],
              orderBy: { handle: 'desc' },
              _count: true,
            });
            same(
              byHandle.map((g: Loose) => g.handle),
              ['Readme', 'Orphan', 'Api'],
              'citext ordered by the column',
            );
            const byPath = await client.document.groupBy({
              by: ['path'],
              orderBy: { path: 'asc' },
              having: { path: { in: [['docs', 'api'], ['misc']] } },
              _count: true,
            });
            same(
              byPath.map((g: Loose) => g.path),
              [['docs', 'api'], ['misc']],
              'ltree through the codec, grouped, ordered, having',
            );
            // Values the type deems equal make one group, as `distinct`
            // makes one row: citext[] compares case-insensitively.
            await sql`insert into documents (handle, path, aliases, any_vec)
              values ('g1', 'g', '{Alice}', '[1]'), ('g2', 'g', '{alice}', '[1]'),
                     ('g3', 'g', '{ALICE}', '[1]')`;
            try {
              const groups = await client.document.groupBy({
                by: ['aliases'],
                where: { path: { eq: ['g'] } },
                orderBy: { aliases: 'asc' },
                _count: true,
              });
              same(groups.length, 1, 'one citext group');
              same(groups[0]._count, 3, 'holding all three');
              const distinct = await client.document.findMany({
                where: { path: { eq: ['g'] } },
                distinct: ['aliases'],
                select: { id: true },
              });
              same(distinct.length, 1, 'distinct agrees');
            } finally {
              await sql`delete from documents where path = 'g'`;
            }
          },
        );

        await t.step(
          'vectors: dWithin per metric, distance ordering, dims',
          async () => {
            const near = await client.document.findMany({
              where: {
                embedding: { dWithin: { from: [1, 0, 0], distance: 1 } },
              },
              select: { handle: true },
            });
            same(near.map((d: Loose) => d.handle), ['Readme'], 'l2 radius');
            const cosine = await client.document.findMany({
              where: {
                embedding: {
                  dWithin: {
                    from: [0, 2, 0],
                    distance: 0.01,
                    metric: 'cosine',
                  },
                },
              },
              select: { handle: true },
            });
            same(cosine.map((d: Loose) => d.handle), ['Api'], 'cosine radius');
            const nearest = await client.document.findMany({
              where: { embedding: { isNull: false } },
              orderBy: {
                embedding: { distanceFrom: [0.9, 0.1, 0], dir: 'asc' },
              },
              select: { handle: true },
            });
            same(nearest.map((d: Loose) => d.handle), ['Readme', 'Api'], 'knn');
            const farthest = await client.document.findMany({
              where: { embedding: { isNull: false } },
              orderBy: {
                embedding: {
                  distanceFrom: [0.9, 0.1, 0],
                  dir: 'desc',
                  metric: 'innerProduct',
                },
              },
              select: { handle: true },
            });
            // `<#>` is the negative inner product: desc puts the LEAST
            // similar first.
            same(farthest.map((d: Loose) => d.handle), ['Api', 'Readme'], 'ip');
            await rejects(
              () =>
                client.document.findMany({
                  where: {
                    embedding: { dWithin: { from: [1, 0], distance: 1 } },
                  },
                }),
              "column 'embedding' expects 3 dimensions, got 2",
              'dims check on a filter',
            );
          },
        );

        await t.step(
          'writes: codec text and vector literals round-trip',
          async () => {
            const created = await client.document.create({
              data: {
                handle: 'Guide',
                path: ['docs', 'guide'],
                embedding: [0, 0, 1],
                anyVec: [3, 4, 5, 6],
                User: { connect: { where: { id: 2 } } },
              },
            });
            same(created.path, ['docs', 'guide'], 'created path');
            same(created.embedding, [0, 0, 1], 'created embedding');
            same(created.anyVec, [3, 4, 5, 6], 'dimensionless vector');
            const updated = await client.document.update({
              where: { id: created.id },
              data: {
                path: ['docs', 'howto'],
                embedding: null,
                aliases: ['g', 'h'],
              },
            });
            same(updated.path, ['docs', 'howto'], 'updated path');
            same(updated.embedding, null, 'nulled vector');
            same(
              updated.aliases,
              ['g', 'h'],
              'a citext list written as a list',
            );
            await rejects(
              () =>
                client.document.create({
                  data: {
                    handle: 'Bad',
                    path: ['x'],
                    embedding: [1],
                    anyVec: [1],
                  },
                }),
              "column 'embedding' expects 3 dimensions, got 1",
              'dims check on a write',
            );
            // citext uniqueness is case-insensitive: a typed unique violation.
            await rejects(
              () =>
                client.document.create({
                  data: { handle: 'README', path: ['x'], anyVec: [1] },
                }),
              'unique',
              'citext unique violation',
            );
            const [{ count }] = await sql`select count(*)::int from documents`;
            same(count, 4, 'four rows');
          },
        );

        await t.step(
          'live: a vector-ordered subscription refreshes on a write',
          async () => {
            const setup = await runCli([
              'subscription-setup',
              '--url',
              url,
              '--publication',
              'cosmo',
              '--metadata',
              metadataPath,
            ]);
            assert(setup.code === 0, `subscription-setup: ${setup.err}`);
            const live = postgres(url, { max: 1, publications: 'cosmo' });
            const liveClient = createClient({
              cache: CACHE_OPTIONS,
              connection: live,
              metadata,
              custom: custom as never,
              scalars: { ltree: LTREE },
              subscribe: { throttle: 20 },
            } as never) as Loose;
            try {
              const sub = liveClient.document.findMany({
                where: { embedding: { isNull: false } },
                orderBy: { embedding: { distanceFrom: [0, 0, 1], dir: 'asc' } },
                select: { handle: true, path: true },
                subscribe: true,
              });
              const events: string[] = [];
              const waiters: ((data: Loose) => void)[] = [];
              for (const type of ['data', 'error', 'loading', 'destroy']) {
                sub.on(type, (...args: Loose[]) => {
                  events.push(type);
                  if (type !== 'data') return;
                  for (const waiter of waiters.splice(0)) waiter(args[0]);
                });
              }
              const next = () =>
                new Promise<Loose>((resolve, reject) => {
                  const timer = setTimeout(
                    () =>
                      reject(
                        new Error(`no data event (saw: ${events.join(',')})`),
                      ),
                    8000,
                  );
                  waiters.push((data) => {
                    clearTimeout(timer);
                    resolve(data);
                  });
                });
              const initial = await next();
              same(
                initial.data.map((d: Loose) => d.handle),
                ['Readme', 'Api'],
                'initial (Guide has a null vector now)',
              );
              // A commit is streamed only once the transport's slot exists;
              // the initial answer does not wait for it. Write after the
              // slot is active so the change is on the stream.
              for (let attempt = 0;; attempt++) {
                const [{ active }] = await sql`
                  select count(*)::int as active from pg_replication_slots
                  where active and database = current_database()`;
                if (active > 0) break;
                assert(attempt < 100, 'replication slot never became active');
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              const pending = next();
              await client.document.update({
                where: { handle: 'Guide' },
                data: { embedding: [0, 0, 0.9] },
              });
              const refreshed = await pending;
              same(
                refreshed.data.map((d: Loose) => [d.handle, d.path]),
                [
                  ['Guide', ['docs', 'howto']],
                  ['Readme', ['docs', 'guide', 'intro']],
                  ['Api', ['docs', 'api']],
                ],
                'refreshed order, codec applied on the live path',
              );
              sub.destroy();
            } finally {
              // `$disconnect` never ends the caller's own instance
              // (specs/client-lifecycle.md) — end it here so the scratch database
              // can be dropped.
              await liveClient.$disconnect();
              await live.end();
            }
          },
        );
      } finally {
        await client.$disconnect();
        await sql.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
