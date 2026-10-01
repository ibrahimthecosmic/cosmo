// The server's own settings (assessment 2026-09-28, third round): every other
// e2e file runs against a database with Postgres's defaults. This one sets
// each non-default the assessment found harmful on its scratch database
// (`ALTER DATABASE … SET`, picked up by every session opened after it) and
// checks what cosmo reads, writes and matches under it:
//
// - B138: a `TimeZone` other than UTC — `date` and naive `timestamp` values
//   bind as zone-free text, so writes store and filters match what a `Date`'s
//   UTC wall clock (or a string's own) says. This is the suite's one run on a
//   non-UTC server.
// - B140: `DateStyle`/`IntervalStyle` pinned on pools cosmo opens, refused on
//   an instance it did not; `bytea_output`/`extra_float_digits` reported by
//   `$verify()`.
// - B141: `NaN` and `-Infinity` in float columns over the JSON transport (an
//   include and a live query).
// - B142: an empty `search_path` and one that reaches a same-named enum first.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { CosmoError, SchemaMismatchError } from '../../src/client/errors.ts';
import {
  assert,
  CACHE_OPTIONS,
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

const CUSTOM: Loose = {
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

const SEEDED = '00000000-0000-0000-0000-000000000001';

async function rejects(
  run: () => Promise<unknown>,
  check: (error: unknown) => boolean,
  label: string,
): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    assert(check(error), `${label}: wrong error ${String(error)}`);
    return error;
  }
  throw new Error(`${label}: resolved`);
}

test('the server settings cosmo reads under (B138, B140, B141, B142)', async (t) => {
  await withDatabase(
    'server_settings',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false, onnotice: () => {} });
      const database = new URL(url).pathname.slice(1);
      const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
        url,
      );
      const open = (connection: Loose): Loose =>
        createClient({
          cache: CACHE_OPTIONS,
          connection,
          metadata,
          custom: CUSTOM,
          defaultLang: 'en',
          subscribe: { throttle: 20 },
        } as never);
      /** Run `body` on a client opened under `settings`, then reset them. */
      const under = async (
        settings: Record<string, string>,
        body: (client: Loose) => Promise<void>,
      ) => {
        for (const [name, value] of Object.entries(settings)) {
          await admin.unsafe(
            `ALTER DATABASE ${database} SET ${name} = ${value}`,
          );
        }
        const client = open(url);
        try {
          await body(client);
        } finally {
          await client.$disconnect();
          await admin.unsafe(`ALTER DATABASE ${database} RESET ALL`);
        }
      };

      // Baselines under the defaults.
      const base = open(url);
      const baseline = {
        payment: await base.payment.findOne({ where: { id: SEEDED } }),
        user: await base.user.findOne({ where: { id: 1 } }),
        places: await base.place.findMany({ orderBy: { id: 'asc' } }),
        stay: await base.booking.count({
          where: {
            stay: { containsElement: new Date('2026-01-02T00:00:00Z') },
          },
        }),
      };
      await base.$disconnect();
      assert(baseline.stay > 0, 'the daterange baseline matches a booking');

      try {
        for (
          const zone of [`'America/St_Johns'`, `'Asia/Kathmandu'`]
        ) {
          await t.step(`B138: dates are zone-free under ${zone}`, async () => {
            await under({ TimeZone: zone }, async (client) => {
              const session = postgres(url, { max: 1 });
              const [{ TimeZone: shown }] = await session.unsafe(
                'show timezone',
              );
              await session.end();
              assertSame(`'${shown}'`, zone, 'the setting took');
              const id = crypto.randomUUID();
              const stored = async () =>
                (await admin`
                  select paid_on::text as "paidOn", local_ts::text as "localTs"
                  from payments where id = ${id}`)[0];
              const payment = (paymentId: string, extra: Loose) => ({
                id: paymentId,
                amount: '1',
                fee: 1n,
                processingTime: '00:00:01',
                settlesAt: '00:00',
                status: 'settled',
                userId: 1,
                ...extra,
              });
              await client.payment.create({
                data: payment(id, {
                  paidOn: new Date('2026-07-01T00:00:00Z'),
                  localTs: new Date('2026-07-01T12:00:00Z'),
                }),
              });
              assertSame(
                await stored(),
                { paidOn: '2026-07-01', localTs: '2026-07-01 12:00:00' },
                'a Date stores its UTC wall clock',
              );
              const row = await client.payment.findOne({ where: { id } });
              assertSame(
                [row.paidOn, row.localTs],
                [
                  new Date('2026-07-01T00:00:00Z'),
                  new Date('2026-07-01T12:00:00Z'),
                ],
                'and reads back as written',
              );
              const ids = async (where: Loose) =>
                (await client.payment.findMany({
                  where: { id, ...where },
                  select: { id: true },
                })).map((found: Loose) => found.id);
              for (
                const [label, where] of [
                  ['date eq', { paidOn: row.paidOn }],
                  ['date in', { paidOn: { in: [row.paidOn] } }],
                  ['date gte', { paidOn: { gte: row.paidOn } }],
                  ['naive eq', { localTs: row.localTs }],
                  ['naive lte', { localTs: { lte: row.localTs } }],
                  ['date string', { paidOn: '2026-07-01' }],
                ] as const
              ) {
                assertSame(await ids(where), [id], label);
              }
              assertSame(
                await client.user.count({
                  where: {
                    id: 1,
                    Payments: { some: { id, paidOn: row.paidOn } },
                  },
                }),
                1,
                'a relation filter from the read value',
              );
              await client.payment.updateMany({
                where: { id },
                data: { paidOn: new Date('2026-08-01T00:00:00Z') },
              });
              assertSame(
                (await stored()).paidOn,
                '2026-08-01',
                'updateMany stores the UTC day',
              );
              // An offset-less string is the wall clock it spells, on any
              // host (Postgres's own reading).
              await client.payment.update({
                where: { id },
                data: { paidOn: '2026-09-01', localTs: '2026-09-01T08:30:00' },
              });
              assertSame(
                await stored(),
                { paidOn: '2026-09-01', localTs: '2026-09-01 08:30:00' },
                'strings store verbatim',
              );
              // createMany's batch path binds the same text.
              const batch = crypto.randomUUID();
              await client.payment.createMany({
                data: [
                  payment(batch, {
                    paidOn: new Date('2026-07-01T00:00:00Z'),
                    localTs: new Date('2026-07-01T12:00:00Z'),
                  }),
                ],
              });
              assertSame(
                (await admin`
                  select paid_on::text as "paidOn", local_ts::text as "localTs"
                  from payments where id = ${batch}`)[0],
                { paidOn: '2026-07-01', localTs: '2026-07-01 12:00:00' },
                'createMany',
              );
              assertSame(
                await client.booking.count({
                  where: {
                    stay: {
                      containsElement: new Date('2026-01-02T00:00:00Z'),
                    },
                  },
                }),
                baseline.stay,
                'a daterange element',
              );
            });
          });
        }

        await t.step('B140: DateStyle and IntervalStyle', async () => {
          await under(
            {
              DateStyle: `'SQL, DMY'`,
              IntervalStyle: `'sql_standard'`,
            },
            async (client) => {
              // A pool cosmo opened pins both: every value reads as it
              // does under the defaults.
              assertSame(
                await client.payment.findOne({ where: { id: SEEDED } }),
                baseline.payment,
                'a payment (date, naive, interval)',
              );
              assertSame(
                (await client.user.findOne({ where: { id: 1 } })).createdAt,
                baseline.user.createdAt,
                'a timestamptz',
              );
              // An instance cosmo did not open is refused, from its first
              // statement on.
              const own = postgres(url, { max: 1 });
              const foreign = open(own);
              try {
                const error = await rejects(
                  () => foreign.payment.findOne({ where: { id: SEEDED } }),
                  (error) => error instanceof CosmoError,
                  'a foreign instance',
                );
                const message = (error as Error).message;
                assert(
                  message.includes(`DateStyle is "SQL, DMY"`) &&
                    message.includes(`DateStyle: 'ISO, MDY'`),
                  message,
                );
                await rejects(
                  () => foreign.payment.count(),
                  (error) => error instanceof CosmoError,
                  'and every statement after',
                );
              } finally {
                await foreign.$disconnect();
                await own.end();
              }
            },
          );
        });

        await t.step('B140: $verify reports the output settings', async () => {
          await under(
            { bytea_output: `'escape'`, extra_float_digits: '0' },
            async (client) => {
              const error = await rejects(
                () => client.$verify(),
                (error) => error instanceof SchemaMismatchError,
                '$verify',
              ) as SchemaMismatchError;
              assertSame(
                error.differences.map((d) => [d.kind, d.column, d.actual]),
                [
                  ['setting', 'bytea_output', 'escape'],
                  ['setting', 'extra_float_digits', '0'],
                ],
                'both settings, nothing else',
              );
            },
          );
          const client = open(url);
          try {
            await client.$verify();
          } finally {
            await client.$disconnect();
          }
          // A qualified cast the database does not have (B142): an artifact
          // from another database, or a type dropped since `pull`.
          const payment = metadata.models.payment;
          const moved = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata: {
              ...metadata,
              models: {
                ...metadata.models,
                payment: {
                  ...payment,
                  columns: {
                    ...payment.columns,
                    status: {
                      ...payment.columns.status,
                      cast: 'public.no_such_status',
                    },
                  },
                },
              },
            },
            custom: CUSTOM,
            defaultLang: 'en',
          } as never) as Loose;
          try {
            const error = await rejects(
              () => moved.$verify(),
              (error) => error instanceof SchemaMismatchError,
              'an unresolved cast',
            ) as SchemaMismatchError;
            assertSame(
              error.differences.map((
                d,
              ) => [d.kind, d.relation, d.prop, d.actual]),
              [['type', 'public.payments', 'status', 'missing']],
              'named by its first column',
            );
            assert(
              error.differences[0].message.includes(
                'the database has no type public.no_such_status',
              ),
              error.differences[0].message,
            );
          } finally {
            await moved.$disconnect();
          }
        });

        await t.step('B142: an empty search_path', async () => {
          await under({ search_path: `''` }, async (client) => {
            assertSame(
              await client.place.findMany({ orderBy: { id: 'asc' } }),
              baseline.places,
              'PostGIS projection',
            );
            assertSame(
              (await client.place.findMany({
                where: {
                  location: {
                    dWithin: {
                      from: { type: 'Point', coordinates: [13.4, 52.5] },
                      distance: 1000,
                    },
                  },
                },
                select: { name: true },
              })).map((place: Loose) => place.name),
              ['Berlin'],
              'a PostGIS filter',
            );
            assertSame(
              (await client.document.findMany({
                where: { handle: 'README' },
                select: { handle: true },
              })).map((doc: Loose) => doc.handle),
              ['Readme'],
              'citext equality is its own, case-insensitive',
            );
            assertSame(
              await client.document.count({
                where: { path: { in: ['docs.api', 'misc'] } },
              }),
              2,
              'ltree in',
            );
            assertSame(
              (await client.document.findMany({
                where: { embedding: { isNull: false } },
                orderBy: { embedding: { distanceFrom: [0, 1, 0], dir: 'asc' } },
                select: { handle: true },
              })).map((doc: Loose) => doc.handle),
              ['Api', 'Readme'],
              'a vector distance',
            );
            const id = crypto.randomUUID();
            await client.payment.create({
              data: {
                id,
                amount: '1',
                fee: 1n,
                processingTime: '00:00:01',
                settlesAt: '00:00',
                paidOn: '2026-07-01',
                localTs: '2026-07-01 00:00',
                status: 'pending',
                User: { connect: { where: { id: 1 } } },
              },
            });
            assertSame(
              await client.payment.count({
                where: { id, status: { in: ['pending'] } },
              }),
              1,
              'an enum write and an in filter',
            );
            await client.user.update({
              where: { id: 1 },
              data: { balance: '99.50' },
            });
            assertSame(
              (await client.user.findOne({ where: { id: 1 } })).balance,
              '99.50',
              'a domain write',
            );
            await client.$verify();
          });
        });

        await t.step(
          'B142: a path that reaches a same-named enum first',
          async () => {
            await under({ search_path: 'auth, public' }, async (client) => {
              const created = await client.revision.create({
                data: { entity: 'Video', recordId: 9, data: {} },
              });
              assertSame(created.entity, 'Video', 'create');
              assertSame(
                await client.revision.updateMany({
                  where: { recordId: 9 },
                  data: { entity: 'Comment' },
                }),
                1,
                'updateMany',
              );
              assertSame(
                await client.revision.count({
                  where: { entity: { in: ['Comment'] }, recordId: 9 },
                }),
                1,
                'an in filter',
              );
              assertSame(
                await client.authUser.count({ where: { level: 'grant' } }),
                1,
                "the other schema's enum still reads its own",
              );
            });
          },
        );

        await t.step(
          'B141: non-finite floats over the JSON transport',
          async () => {
            await admin`
            update users set ratio = 'NaN', approx = '-Infinity' where id = 1`;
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
            const client = open(url);
            try {
              const article = await client.article.findOne({
                where: { slug: 'hello' },
                include: { User: true },
              });
              assert(Number.isNaN(article.User.ratio), 'include: NaN');
              assertSame(article.User.approx, -Infinity, 'include: -Infinity');
              const events: Loose[] = [];
              const errors: unknown[] = [];
              const sub = client.user.findOne({
                where: { id: 1 },
                include: { Articles: true },
                subscribe: true,
              });
              sub.on('data', (event: Loose) => events.push(event));
              sub.on('error', (error: unknown) => errors.push(error));
              for (let n = 0; events.length === 0 && errors.length === 0; n++) {
                assert(n < 200, 'no initial data');
                await sleep(50);
              }
              assertSame(errors, [], 'no decode error');
              assert(Number.isNaN(events[0].ratio), 'live: NaN');
              assertSame(events[0].approx, -Infinity, 'live: -Infinity');
              sub.destroy();
            } finally {
              await client.$disconnect();
            }
          },
        );

        // Last: it retypes the articles' stamps, which no step above reads.
        await t.step(
          'B212: cosmo stamps a naive UpdatedAt / DeletedAt in UTC',
          async () => {
            await admin.unsafe(`
              ALTER TABLE articles
                ALTER updated_at TYPE timestamp(3)
                  USING updated_at AT TIME ZONE 'UTC',
                ALTER deleted_at TYPE timestamp(3)
                  USING deleted_at AT TIME ZONE 'UTC',
                ALTER updated_at SET DEFAULT (now() AT TIME ZONE 'UTC')`);
            const naive = await generateFixtureArtifacts(url);
            await admin.unsafe(
              `ALTER DATABASE ${database} SET TimeZone = 'America/New_York'`,
            );
            const client: Loose = createClient({
              cache: CACHE_OPTIONS,
              connection: url,
              metadata: naive.metadata,
              custom: CUSTOM,
              defaultLang: 'en',
            } as never);
            /** A stamp written within the step reads back within a minute of
             * now; the zone's offset is four hours. */
            const fresh = (stamp: Date, label: string) =>
              assert(
                Math.abs(stamp.getTime() - Date.now()) < 60_000,
                `${label}: ${stamp.toISOString()} is not now`,
              );
            try {
              const updated = await client.article.update({
                where: { id: 1 },
                data: { title: 'stamped' },
              });
              fresh(updated.updatedAt, 'update');
              await client.article.updateMany({
                where: { id: 1 },
                data: { slug: 'stamped-many' },
              });
              fresh(
                (await client.article.findOne({ where: { id: 1 } })).updatedAt,
                'updateMany',
              );
              const created = await client.article.create({
                data: {
                  slug: 'b212',
                  tags: [],
                  title: 'B212',
                  meta: { description: 'd', keywords: [] },
                  content: 'c',
                  User: { connect: { where: { id: 1 } } },
                },
              });
              fresh(created.updatedAt, 'create');
              await client.article.delete({ where: { id: created.id } });
              const deleted = await client.article.findOne({
                where: { id: created.id },
                withDeleted: true,
              });
              fresh(deleted.deletedAt, 'soft delete');
              // The SQL says so: a timestamptz column keeps now().
              assert(
                client.article.update({
                  where: { id: 1 },
                  data: { title: 'x' },
                })
                  .toSQL().text.includes(`(now() at time zone 'UTC')`),
                'the naive stamp is UTC',
              );
            } finally {
              await client.$disconnect();
              await admin.unsafe(`ALTER DATABASE ${database} RESET ALL`);
              rmSync(naive.dir, { recursive: true, force: true });
            }
          },
        );
      } finally {
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
