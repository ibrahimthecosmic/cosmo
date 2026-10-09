// M3 mutations (plans/history/implementation-plan.md §M3): create / update /
// upsert / delete / restore, their bulk forms, nested writes as data-modifying CTE
// chains, payload ops (numeric / ScalarList / JSON patch), soft-delete
// rewriting, i18n write semantics, and MutationStream — driven through the
// full pipeline (pull → generate → createClient) against the fixture DB.
// Every non-stream operation is asserted to execute exactly ONE statement
// (specs/query-compilation.md "Writes") via the driver's debug hook.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, UniqueViolationError } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  importSourceFor,
  makeProjectDir,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';
import { join } from 'node:path';
import { assertSame, assertThrows, sameValue, show } from './asserts.ts';
import { PER_ROW_CHUNK } from '../../src/client/mutate.ts';

// The generated Models type only exists inside the scratch project dir, so
// the runtime suite drives the client untyped — the type layer has its own
// regression suite (tests/type-tests.ts).
// deno-lint-ignore no-explicit-any
type Loose = any;

test('M3 mutations', async (t) => {
  await withDatabase(
    'mutation',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      let statements = 0;
      // One pinned connection: the driver's one-time array-type catalog
      // fetch happens per connection and must not pollute the
      // statement-count assertions (warmed up below).
      const sql = postgres(url, { max: 1, debug: () => statements++ });
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) =>
                rows.map((row) => row.id * 10),
            },
            mutualFriends: {
              resolve: (rows: { id: number }[]) => rows.map(() => 0),
            },
          },
        },
        place: {
          expressions: {
            distance: { sql: (s: Loose) => s`0` },
            nameLength: { sql: (s: Loose) => s`length(name)` },
          },
        },
      };
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: custom as Loose,
      });
      // No defaultLang: the lang-required error surface.
      const bare: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as Loose,
      });
      await client.user.findOne({ where: { id: 1 } }); // warm the connection

      /** Run one operation and assert it was exactly one statement. */
      const one = async (run: () => Promise<Loose>): Promise<Loose> => {
        const before = statements;
        const result = await run();
        const used = statements - before;
        assert(used === 1, `expected 1 statement, saw ${used}`);
        return result;
      };

      // ---------------- singular create ----------------

      await t.step('create: returning projection, one statement', async () => {
        const profile = await one(() =>
          client.profile.create({
            data: { id: 2, age: 40, bio: 'bob bio' },
            select: { id: true, age: true },
          })
        );
        assertSame(profile, { id: 2, age: 40 }, 'projected create');
        const counter = await one(() => client.counter.create({ data: {} }));
        assertSame(counter, { id: 1 }, 'all-defaults create');
      });

      await t.step('create: every scalar family round-trips', async () => {
        const payment = await one(() =>
          client.payment.create({
            data: {
              id: '00000000-0000-0000-0000-00000000aa01',
              amount: '99.500',
              fee: 9007199254740995n,
              receipt: Uint8Array.from([1, 2, 255]),
              processingTime: '03:30:00',
              settlesAt: '09:15:00',
              settlesAtTz: null,
              paidOn: new Date('2026-06-01T00:00:00Z'),
              localTs: new Date('2026-06-01T09:15:00Z'),
              status: 'disputed',
              User: { connect: { where: { email: 'bob@example.com' } } },
            },
          })
        );
        const reread = await client.payment.findOne({
          where: { id: '00000000-0000-0000-0000-00000000aa01' },
        });
        assertSame(payment, reread, 'create read-back matches findOne');
        assert(payment.fee === 9007199254740995n, 'bigint round-trip');
        assert(payment.status === 'disputed', 'enum round-trip');
        assert(payment.userId === 2, 'connected FK resolved');

        const booking = await one(() =>
          client.booking.create({
            data: {
              userId: 1,
              period: {
                lower: new Date('2026-07-01T00:00:00Z'),
                upper: null,
                bounds: '[)',
              },
              seats: { empty: true },
              price: null,
              stay: {
                lower: new Date('2026-07-01T00:00:00Z'),
                upper: new Date('2026-07-05T00:00:00Z'),
                bounds: '[)',
              },
              ticketBlock: { lower: 1n, upper: 5n, bounds: '[)' },
              localWindow: {
                lower: new Date('2026-07-01T10:00:00Z'),
                upper: new Date('2026-07-01T12:00:00Z'),
                bounds: '[)',
              },
            },
            select: { id: true, seats: true, price: true, ticketBlock: true },
          })
        );
        assertSame(booking.seats, { empty: true }, 'empty range round-trip');
        assertSame(booking.price, null, 'null range');
        assertSame(
          booking.ticketBlock,
          { lower: 1n, upper: 5n, bounds: '[)' },
          'int8range round-trip',
        );

        const place = await one(() =>
          client.place.create({
            data: {
              userId: 1,
              name: 'Made',
              location: { type: 'Point', coordinates: [10, 20] },
              footprint: {
                type: 'Polygon',
                coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]],
              },
              route: {
                type: 'LineString',
                coordinates: [[0, 0], [2, 2]],
                srid: 4326,
              },
              anyGeom: null,
            },
            select: { id: true, location: true, footprint: true, route: true },
          })
        );
        assertSame(
          place.location,
          { type: 'Point', coordinates: [10, 20], srid: 4326 },
          'geography round-trip',
        );
        assert(place.footprint.srid === 3857, 'column SRID pinned');
        assertSame(
          place.route,
          { type: 'LineString', coordinates: [[0, 0], [2, 2]], srid: 4326 },
          'explicit srid carrier',
        );

        const user = await one(() =>
          client.user.create({
            lang: 'en',
            data: {
              name: 'Dave',
              email: 'dave@example.com',
              tags: ['d1', 'd2'],
              scores: [7],
              bigScores: [123n],
              flags: [true, false],
              legacyTimes: [new Date('2026-01-01T00:00:00Z')],
              settings: { theme: 'mono', level: 9 },
              plainJson: { a: [1, 2] },
              nickname: 'dv',
            },
            select: {
              id: true,
              tags: true,
              scores: true,
              bigScores: true,
              flags: true,
              legacyTimes: true,
              settings: true,
              plainJson: true,
            },
          })
        );
        assertSame(user.tags, ['d1', 'd2'], 'text[] round-trip');
        assertSame(user.bigScores, [123n], 'bigint[] round-trip');
        // A timestamptz[]: a list of Dates both ways (B368).
        assertSame(
          user.legacyTimes,
          [new Date('2026-01-01T00:00:00Z')],
          'timestamptz[] round-trip as Dates',
        );
        assertSame(user.settings, { theme: 'mono', level: 9 }, 'jsonb');
        assertSame(user.plainJson, { a: [1, 2] }, 'json');
      });

      await t.step('create: nested writes, one statement', async () => {
        // belongsTo create + hasMany create + i18n shadow row + read-back
        // that must see the chain's own rows.
        const article = await one(() =>
          client.article.create({
            lang: 'bn',
            data: {
              slug: 'nested-1',
              tags: ['n'],
              title: 'Nested BN',
              meta: { description: 'bn d', keywords: ['k'] },
              content: 'bn content',
              User: {
                create: {
                  name: 'Erin',
                  email: 'erin@example.com',
                  tags: [],
                  settings: {},
                },
              },
              Comments: {
                create: {
                  data: [
                    {
                      content: 'nested c1',
                      User: { connect: { where: { id: 1 } } },
                    },
                    {
                      content: 'nested c2',
                      User: { connect: { where: { id: 2 } } },
                    },
                  ],
                },
              },
            },
            include: {
              User: { select: { name: true } },
              Comments: { select: { content: true }, orderBy: { id: 'asc' } },
            },
          })
        );
        assert(article.title === 'Nested BN', 'i18n row written and read');
        assertSame(article.User, { name: 'Erin' }, 'belongsTo-created parent');
        assertSame(
          article.Comments,
          [{ content: 'nested c1' }, { content: 'nested c2' }],
          'read-back sees chain-created children',
        );
        const parity = await client.article.findOne({
          lang: 'bn',
          where: { slug: 'nested-1' },
          include: {
            User: { select: { name: true } },
            Comments: { select: { content: true }, orderBy: { id: 'asc' } },
          },
        });
        assert(
          sameValue(
            {
              title: article.title,
              User: article.User,
              Comments: article.Comments,
            },
            {
              title: parity.title,
              User: parity.User,
              Comments: parity.Comments,
            },
          ),
          `read-back parity: ${show(parity)}`,
        );
      });

      await t.step('create: connects, or-create, through kinds', async () => {
        // belongsTo connect-or-create: found …
        const c1 = await one(() =>
          client.comment.create({
            data: {
              content: 'oc found',
              Article: { connect: { where: { slug: 'hello' } } },
              User: {
                connect: {
                  where: { email: 'erin@example.com' },
                  create: {
                    name: 'never',
                    email: 'erin@example.com',
                    tags: [],
                    settings: {},
                  },
                },
              },
            },
            include: { User: { select: { name: true } } },
          })
        );
        assertSame(c1.User, { name: 'Erin' }, 'or-create found existing');
        // … and created.
        const c2 = await one(() =>
          client.comment.create({
            data: {
              content: 'oc created',
              Article: { connect: { where: { slug: 'hello' } } },
              User: {
                connect: {
                  where: { email: 'frank@example.com' },
                  create: {
                    name: 'Frank',
                    email: 'frank@example.com',
                    tags: [],
                    settings: {},
                  },
                },
              },
            },
            include: { User: { select: { name: true } } },
          })
        );
        assertSame(c2.User, { name: 'Frank' }, 'or-create inserted');

        // hasOne create; hasMany connect (attach by FK update).
        const grace = await one(() =>
          client.user.create({
            data: {
              name: 'Grace',
              email: 'grace@example.com',
              tags: [],
              settings: {},
              Profile: { create: { age: 21 } },
              Payments: {
                connect: {
                  where: [{ id: '00000000-0000-0000-0000-000000000002' }],
                },
              },
            },
            include: {
              Profile: { select: { age: true } },
              Payments: { select: { id: true } },
            },
          })
        );
        assertSame(grace.Profile, { age: 21 }, 'hasOne created');
        assertSame(
          grace.Payments,
          [{ id: '00000000-0000-0000-0000-000000000002' }],
          'hasMany connect re-pointed the FK',
        );

        // hasManyThrough create + connect (join rows), with join payload.
        const throughArticle = await one(() =>
          client.article.create({
            lang: 'en',
            data: {
              slug: 'through-1',
              tags: [],
              title: 'Through',
              meta: { description: '', keywords: [] },
              content: 'through content',
              userId: 1,
              LabelsViaArticleLabels: {
                create: { data: [{ relation: { name: 'fresh' } }] },
                connect: { where: [{ name: 'idle' }] },
              },
            },
            include: {
              LabelsViaArticleLabels: {
                select: { name: true },
                orderBy: { name: 'asc' },
              },
            },
          })
        );
        assertSame(
          throughArticle.LabelsViaArticleLabels,
          [{ name: 'fresh' }, { name: 'idle' }],
          'through create + connect',
        );

        // hasOneThrough create with a join payload (assignments.note).
        const edited = await one(() =>
          client.article.create({
            lang: 'en',
            data: {
              slug: 'edited-1',
              tags: [],
              title: 'Edited',
              meta: { description: '', keywords: [] },
              content: 'edited content',
              userId: 1,
              UserViaAssignments: {
                create: {
                  relation: {
                    name: 'Heidi',
                    email: 'heidi@example.com',
                    tags: [],
                    settings: {},
                  },
                  join: { note: 'welcome' },
                },
              },
            },
            include: { UserViaAssignments: { select: { name: true } } },
          })
        );
        assertSame(
          edited.UserViaAssignments,
          { name: 'Heidi' },
          'hasOneThrough created',
        );
        const note = await client.assignment.findOne({
          where: { articleId: edited.id },
          select: { note: true },
        });
        assertSame(note, { note: 'welcome' }, 'join payload landed');

        // hasOneThrough connect (existing target).
        const edited2 = await one(() =>
          client.article.create({
            lang: 'en',
            data: {
              slug: 'edited-2',
              tags: [],
              title: 'Edited 2',
              meta: { description: '', keywords: [] },
              content: 'x',
              userId: 1,
              UserViaAssignments: {
                connect: { where: { email: 'heidi@example.com' } },
              },
            },
            include: { UserViaAssignments: { select: { name: true } } },
          })
        );
        assertSame(
          edited2.UserViaAssignments,
          { name: 'Heidi' },
          'hasOneThrough connected',
        );

        // hasManyThrough connect-or-create (pairwise) on the self-join.
        const ivan = await one(() =>
          client.user.create({
            data: {
              name: 'Ivan',
              email: 'ivan@example.com',
              tags: [],
              settings: {},
              UsersViaFriendShipsUser: {
                connect: {
                  where: [
                    { email: 'grace@example.com' },
                    { email: 'judy@example.com' },
                  ],
                  create: [
                    undefined,
                    {
                      relation: {
                        name: 'Judy',
                        email: 'judy@example.com',
                        tags: [],
                        settings: {},
                      },
                    },
                  ] as Loose,
                },
              },
            },
            include: {
              UsersViaFriendShipsUser: {
                select: { name: true },
                orderBy: { name: 'asc' },
              },
            },
          })
        );
        assertSame(
          ivan.UsersViaFriendShipsUser,
          [{ name: 'Grace' }, { name: 'Judy' }],
          'through connect-or-create pairwise',
        );
      });

      await t.step('create: misuse and not-found are atomic', async () => {
        await assertThrows(
          () =>
            client.comment.create({
              data: {
                content: 'x',
                Article: { connect: { where: { slug: 'hello' } } },
                User: {
                  create: { name: 'a', email: 'a@a', tags: [], settings: {} },
                  connect: { where: { id: 1 } },
                },
              },
            }),
          'both `create` and `connect`',
          'create+connect ambiguity',
        );
        await assertThrows(
          () =>
            client.comment.create({
              data: {
                content: 'x',
                Article: { connect: { where: { slug: 'hello' } } },
                User: {},
              },
            }),
          'needs `create` or `connect`',
          'empty belongsTo op',
        );
        await assertThrows(
          () =>
            client.revision.create({
              data: { data: {}, Record: { connect: { where: { id: 1 } } } },
            }),
          'polymorphic',
          'polymorphic nested write',
        );
        await assertThrows(
          () =>
            client.comment.create({
              data: {
                content: 'x',
                userId: 1,
                Article: { connect: { where: { slug: 'hello' } } },
                User: { connect: { where: { id: 2 } } },
              },
            }),
          "sets column 'user_id' both directly and through a relation",
          'raw FK + connect',
        );
        await assertThrows(
          () =>
            client.article.create({
              lang: 'en',
              data: {
                slug: 'dup-fk',
                tags: [],
                title: 't',
                meta: { description: '', keywords: [] },
                content: 'c',
                userId: 1,
                Comments: {
                  create: { data: [{ content: 'c', userId: 1, articleId: 1 }] },
                },
              },
            }),
          "sets column 'article_id' both directly and through its parent",
          'child payload sets the parent FK',
        );
        await assertThrows(
          () =>
            client.user.create({
              data: {
                name: 'x',
                email: 'x@x',
                tags: [],
                settings: {},
                totalFBFriends: 1,
              },
            }),
          'Custom column',
          'custom column write',
        );
        await assertThrows(
          () =>
            client.user.create({
              data: {
                name: 'x',
                email: 'x@x',
                tags: [],
                settings: {},
                nope: 1,
              },
            }),
          'unknown column user.nope',
          'unknown payload key',
        );

        // A failed strict connect gates the whole chain — nothing persists.
        const before = await client.comment.count({});
        await assertThrows(
          () =>
            client.comment.create({
              data: {
                content: 'ghost',
                Article: { connect: { where: { slug: 'hello' } } },
                User: { connect: { where: { email: 'carol@example.com' } } },
              },
            }),
          'matched no row',
          'connect to a soft-deleted target',
        );
        assert(
          (await client.comment.count({})) === before,
          'gated insert left nothing behind',
        );

        // Nested failure mid-chain rolls the whole statement back without an
        // explicit transaction (the M3 acceptance test).
        const videos = await client.video.count({});
        const users = await client.user.count({});
        await assertThrows(
          () =>
            client.user.create({
              data: {
                name: 'X',
                email: 'atomic@example.com',
                tags: [],
                settings: {},
                Videos: {
                  create: {
                    data: [
                      { title: 'same', url: 'u1', meta: {} },
                      { title: 'same', url: 'u2', meta: {} },
                    ],
                  },
                },
              },
            }),
          'video.authorId, video.title must be unique together',
          'nested unique violation',
        );
        assert(
          (await client.video.count({})) === videos &&
            (await client.user.count({})) === users,
          'nested failure persisted nothing',
        );
      });

      await t.step('createMany: counts, skipDuplicates, streams', async () => {
        const inserted = await one(() =>
          client.comment.createMany({
            data: [
              { content: 'bulk 1', userId: 1, articleId: 1 },
              { content: 'bulk 2', userId: 2, articleId: 1 },
            ],
          })
        );
        assert(inserted === 2, `bulk insert count ${inserted}`);
        assert(
          (await one(() => client.comment.createMany({ data: [] }))) === 0,
          'empty bulk data is a zero-count no-op',
        );
        const skipped = await one(() =>
          client.video.createMany({
            data: [
              { title: 'Sailing boats', url: 'dup', meta: {}, authorId: 1 },
              { title: 'Bulk vid', url: 'new', meta: {}, authorId: 1 },
            ],
            skipDuplicates: true,
          })
        );
        assert(skipped === 1, `skipDuplicates counted ${skipped}`);
      });

      // specs/mutations.md "`createMany` at scale" (B108).
      await t.step(
        'createMany at scale: the batch path writes what create writes',
        async () => {
          // Each model's rows go through createMany (a batch insert per
          // column set, one statement) and then one `create` at a time; the
          // two re-reads agree column for column.
          const differential = async (
            model: string,
            rows: Loose[],
            vary: (row: Loose, index: number) => Loose,
            key: string,
            drop: string[],
          ) => {
            const read = async (values: unknown[]) =>
              (await client[model].findMany({
                where: { [key]: { in: values } },
                orderBy: { [key]: 'asc' },
              })).map((row: Loose) => {
                const out = { ...row };
                for (const prop of [key, ...drop]) delete out[prop];
                return out;
              });
            const counted = await one(() =>
              client[model].createMany({ data: rows })
            );
            assert(counted === rows.length, `${model}: counted ${counted}`);
            const varied = rows.map(vary);
            for (const row of varied) await client[model].create({ data: row });
            const batched = await read(rows.map((row) => row[key]));
            const single = await read(varied.map((row) => row[key]));
            assert(batched.length === rows.length, `${model}: rows back`);
            assertSame(batched, single, `${model}: batch vs create`);
          };
          const localTs = new Date('2026-06-01T09:15:00.123Z');
          await differential(
            'payment',
            [
              {
                id: '00000000-0000-0000-0000-000000b1a001',
                userId: 1,
                amount: '12.340',
                fee: 9007199254740995n,
                receipt: Uint8Array.from([0, 92, 34, 255]),
                processingTime: '1 day 02:03:04',
                settlesAt: '12:00:00',
                settlesAtTz: '12:00:00+02',
                paidOn: new Date('2026-06-01T00:00:00Z'),
                localTs,
                isTest: true,
                status: 'disputed',
              },
              {
                id: '00000000-0000-0000-0000-000000b1a002',
                userId: null,
                amount: '-0.5',
                fee: -1n,
                receipt: null,
                processingTime: '00:00:01',
                settlesAt: '23:59:59.999999',
                settlesAtTz: null,
                paidOn: new Date('1999-12-31T00:00:00Z'),
                localTs: new Date('1970-01-01T00:00:00Z'),
                isTest: false,
                status: 'disputed',
              },
              // Omits the optional columns: its own column set.
              {
                id: '00000000-0000-0000-0000-000000b1a003',
                amount: '1',
                fee: 0n,
                processingTime: '00:00:00',
                settlesAt: '00:00',
                paidOn: new Date('2026-01-01T00:00:00Z'),
                localTs,
                status: 'disputed',
              },
            ],
            (row) => ({ ...row, id: row.id.replace('b1a', 'b1b') }),
            'id',
            [],
          );
          const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
          // Bookings have no unique column: both passes are read back by
          // insertion order, past the highest id before them.
          const sinceBooking = (await client.booking.aggregate({
            _max: { id: true },
          }))._max.id;
          const bookings: Loose[] = [
            {
              userId: 1,
              period: { lower: day('2026-07-01'), upper: null, bounds: '[)' },
              seats: { empty: true },
              price: { lower: '1.5', upper: '2', bounds: '[]' },
              stay: {
                lower: day('2026-07-01'),
                upper: day('2026-07-05'),
                bounds: '[)',
              },
              ticketBlock: { lower: 1n, upper: 5n, bounds: '[)' },
              localWindow: {
                lower: new Date('2026-07-01T10:00:00Z'),
                upper: new Date('2026-07-01T12:00:00Z'),
                bounds: '[)',
              },
            },
            {
              userId: 2,
              period: {
                lower: null,
                upper: new Date('2026-07-01T10:00:00.5Z'),
                bounds: '(]',
              },
              seats: { lower: 1, upper: 3, bounds: '[]' },
              price: null,
              stay: { lower: day('2026-01-01'), upper: null, bounds: '[)' },
              ticketBlock: { empty: true },
              localWindow: { empty: true },
            },
          ];
          assert(
            (await one(() => client.booking.createMany({ data: bookings }))) ===
              2,
            'booking: counted',
          );
          for (const row of bookings) {
            await client.booking.create({ data: row });
          }
          const booked = (await client.booking.findMany({
            where: { id: { gt: sinceBooking } },
            orderBy: { id: 'asc' },
          })).map((row: Loose) => {
            const out = { ...row };
            delete out.id;
            return out;
          });
          assert(booked.length === 4, `booking rows ${booked.length}`);
          assertSame(
            booked.slice(0, 2),
            booked.slice(2),
            'booking: batch vs create',
          );
          await differential(
            'user',
            [
              {
                name: 'B108 "q" \\',
                email: 'b108-1@example.com',
                tags: ['a', 'b,c', 'd"e', '{}', 'NULL'],
                scores: [1, null, -7],
                bigScores: [9007199254740995n],
                flags: [true, false],
                ratio: 0.1,
                tiny: -3,
                approx: 0.25,
                settings: { s: 'x"\\y', n: 1.5, a: [null, { b: 'c' }] },
                plainJson: [1, 'two'],
                nickname: 'nick',
                countryCode: 'US',
                balance: '12.34',
                legacyTimes: [new Date('2026-01-01T00:00:00Z'), null],
                createdAt: new Date('2026-02-03T04:05:06.789Z'),
              },
              {
                name: '',
                email: 'b108-2@example.com',
                tags: [],
                scores: null,
                bigScores: null,
                flags: null,
                ratio: null,
                tiny: null,
                approx: null,
                settings: 'a JSON string',
                plainJson: null,
                nickname: null,
                countryCode: null,
                balance: null,
                legacyTimes: null,
                createdAt: new Date('1970-01-01T00:00:00Z'),
              },
            ],
            (row) => ({ ...row, email: row.email.replace('b108', 'b108v') }),
            'email',
            ['id', 'updatedAt'],
          );
          await differential(
            'document',
            [
              {
                userId: 1,
                handle: 'B108-Doc',
                path: 'a.b_c',
                aliases: ['x', 'y z'],
                embedding: [1, 2.5, -3],
                anyVec: [0.1],
              },
              {
                userId: null,
                handle: 'b108-other',
                path: 'top',
                aliases: null,
                embedding: null,
                anyVec: [1, 2, 3, 4],
              },
            ],
            (row) => ({ ...row, handle: `${row.handle}-v` }),
            'handle',
            ['id'],
          );
        },
      );

      await t.step(
        'createMany at scale: per-row elements chunk atomically',
        async () => {
          const comment = (content: string, userId = 1) => ({
            content,
            User: { connect: { where: { id: userId } } },
            Article: { connect: { where: { id: 1 } } },
          });
          const batch = (prefix: string, length: number) =>
            Array.from({ length }, (_, index) => comment(`${prefix}${index}`));
          const counted = (prefix: string) =>
            client.comment.count({
              where: { content: { startsWith: prefix } },
            });

          // PER_ROW_CHUNK + 1 elements with nested writes, plus batch rows:
          // two statements inside one transaction of the call's own.
          const before = statements;
          const mixed = await client.comment.createMany({
            data: [
              ...batch('b108-chunk-', PER_ROW_CHUNK + 1),
              { content: 'b108-chunk-flat', userId: 2, articleId: 1 },
            ],
          });
          assert(mixed === PER_ROW_CHUNK + 2, `chunked count ${mixed}`);
          assert(
            statements - before === 4,
            `begin + two slices + commit (saw ${statements - before})`,
          );
          assert(
            (await counted('b108-chunk-')) === PER_ROW_CHUNK + 2,
            'every row landed',
          );

          // A failure in the second slice rolls the first back with it.
          await assertThrows(
            () =>
              client.comment.createMany({
                data: [
                  ...batch('b108-rb-', PER_ROW_CHUNK),
                  comment('b108-rb-last', 999_999),
                ],
              }),
            'matched no row',
            'second slice fails',
          );
          assert((await counted('b108-rb-')) === 0, 'rolled back as one');

          // Inside a caller's transaction the slices ride it: its rollback
          // takes them too, and nothing opens a nested BEGIN.
          await assertThrows(
            () =>
              client.$transaction(async (tx: Loose) => {
                const n = await tx.comment.createMany({
                  data: batch('b108-tx-', PER_ROW_CHUNK + 1),
                });
                assert(n === PER_ROW_CHUNK + 1, `in-transaction count ${n}`);
                throw new Error('b108 abort');
              }),
            'b108 abort',
            'caller rollback',
          );
          assert((await counted('b108-tx-')) === 0, 'caller rolled back');
          const [adopted] = await client.$transaction([
            client.comment.createMany({
              data: batch('b108-adopt-', PER_ROW_CHUNK + 1),
            }),
          ]);
          assert(
            adopted === PER_ROW_CHUNK + 1,
            `batch $transaction ${adopted}`,
          );

          // toSQL describes the first slice's statement.
          const described = client.comment.createMany({
            data: batch('b108-sql-', PER_ROW_CHUNK + 1),
          }).toSQL();
          assert(
            described.params.includes('b108-sql-0') &&
              !described.params.includes(`b108-sql-${PER_ROW_CHUNK}`),
            'first slice only',
          );
          // A long logical list is flat in JS and in SQL: 10,000 `OR`
          // entries run (the old fold overflowed at 5,000), and 70,000 (past
          // the parameter ceiling) meet the driver's own refusal instead of a
          // stack overflow.
          const ors = (length: number) =>
            Array.from(
              { length },
              (_, index) => ({ content: `b108-or-${index}` }),
            );
          assert(
            (await client.comment.count({ where: { OR: ors(10_000) } })) === 0,
            '10,000 OR entries',
          );
          await assertThrows(
            () => client.comment.count({ where: { OR: ors(70_000) } }),
            'cosmo: the statement binds more than 65,533 values',
            '70,000 OR entries',
          );
          await client.comment.deleteMany({
            where: { content: { startsWith: 'b108-' } },
          });
        },
      );

      // ---------------- singular update ----------------

      await t.step('update: payload ops, one statement', async () => {
        const numeric = await one(() =>
          client.profile.update({
            where: { id: 2 },
            data: {
              age: { increment: 10, decrement: 2, multiply: 4, divide: 8 },
            },
            select: { age: true },
          })
        );
        // ((40 + 10 − 2) × 4) ÷ 8, integer division.
        assertSame(numeric, { age: 24 }, 'numeric ops fold in fixed order');

        const lists = await one(() =>
          client.user.update({
            where: { email: 'dave@example.com' },
            data: {
              tags: { remove: 'd1', push: ['d3', 'd1'] },
              scores: { set: [1, 2, 1], remove: [1] },
              flags: { push: true },
            },
            select: { tags: true, scores: true, flags: true },
          })
        );
        assertSame(lists.tags, ['d2', 'd3', 'd1'], 'remove before push');
        assertSame(lists.scores, [2], 'set then remove all occurrences');
        assertSame(lists.flags, [true, false, true], 'push single');

        const nulls = await one(() =>
          client.user.update({
            where: { email: 'dave@example.com' },
            data: { bigScores: { remove: 99n } },
            select: { bigScores: true },
          })
        );
        assertSame(nulls.bigScores, [123n], 'remove leaves list intact');
        const nullList = await one(() =>
          client.user.update({
            where: { email: 'bob@example.com' },
            data: { scores: { remove: 1 }, flags: { push: false } },
            select: { scores: true, flags: true },
          })
        );
        assertSame(nullList.scores, null, 'remove on NULL stays NULL');
        assertSame(nullList.flags, [false], 'push on NULL coalesces');

        const patched = await one(() =>
          client.user.update({
            where: { email: 'dave@example.com' },
            data: {
              settings: {
                patch: [
                  { path: '.theme', value: 'dark' },
                  { path: '.profile', value: { public: false } },
                  { path: '.profile.public', value: true },
                ],
              },
              plainJson: { patch: [{ path: '.a.0', value: 5 }] },
            },
            select: { settings: true, plainJson: true },
          })
        );
        assertSame(
          patched.settings,
          { theme: 'dark', level: 9, profile: { public: true } },
          'ordered jsonb_set chain',
        );
        assertSame(patched.plainJson, { a: [5, 2] }, 'json column via jsonb');

        const replaced = await one(() =>
          client.user.update({
            where: { email: 'dave@example.com' },
            data: {
              settings: { theme: 'light' },
              plainJson: null,
              nickname: null,
            },
            select: { settings: true, plainJson: true, nickname: true },
          })
        );
        assertSame(
          replaced,
          { settings: { theme: 'light' }, plainJson: null, nickname: null },
          'whole replacement + null set',
        );
      });

      await t.step('update: visibility, not-found, unique forms', async () => {
        await assertThrows(
          () => client.user.update({ where: { id: 999 }, data: { name: 'x' } }),
          'matched no row',
          'update not-found',
        );
        // Soft-deleted rows are invisible to update by default …
        await assertThrows(
          () =>
            client.user.update({
              where: { email: 'carol@example.com' },
              data: { name: 'Carol2' },
            }),
          'matched no row',
          'update hidden by soft-delete',
        );
        // … and reachable with withDeleted.
        const carol = await one(() =>
          client.user.update({
            where: { email: 'carol@example.com' },
            data: { name: 'Carol2' },
            withDeleted: true,
            select: { name: true, deletedAt: true },
          })
        );
        assert(
          carol.name === 'Carol2' && carol.deletedAt instanceof Date,
          'withDeleted reaches archived rows',
        );
        // Compound PK (partitioned table) and PK-less unique-group targets.
        const view = await client.pageView.findOne({
          where: { path: { eq: '/a' } },
        });
        const moved = await one(() =>
          client.pageView.update({
            where: { id: view.id, occurredAt: view.occurredAt },
            data: { path: '/moved' },
            select: { path: true },
          })
        );
        assertSame(moved, { path: '/moved' }, 'compound-PK update');
        const key = await one(() =>
          client.apiKey.update({
            where: { token: 'k-alpha' },
            data: { label: 'renamed' },
          })
        );
        assertSame(
          key,
          { token: 'k-alpha', label: 'renamed' },
          'PK-less unique addressing',
        );
        await assertThrows(
          () => client.apiKey.update({ where: {}, data: { label: 'x' } }),
          'cannot be empty',
          'empty unique where',
        );
      });

      await t.step('update: nested relation ops', async () => {
        // belongsTo connect re-points the root FK; bare payload updates the
        // related row.
        const repointed = await one(() =>
          client.comment.update({
            where: { id: 1 },
            data: { Article: { connect: { where: { slug: 'third' } } } },
            select: { articleId: true },
          })
        );
        const third = await client.article.findOne({
          where: { slug: 'third' },
          select: { id: true },
        });
        assertSame(repointed, { articleId: third.id }, 'belongsTo connect');
        const bare = await one(() =>
          client.comment.update({
            where: { id: 1 },
            data: { User: { name: 'Bob Renamed' } },
            include: { User: { select: { name: true } } },
          })
        );
        assertSame(bare.User, { name: 'Bob Renamed' }, 'bare belongsTo update');

        // hasMany: create, update-scoped, connect, disconnect, set, delete.
        const withKids = await one(() =>
          client.article.update({
            where: { slug: 'third' },
            data: {
              Comments: {
                create: { data: [{ content: 'kid a', userId: 1 }] },
                update: {
                  where: { content: { eq: 'on third' } },
                  data: { content: 'on third!' },
                },
              },
            },
            include: {
              Comments: { select: { content: true }, orderBy: { id: 'asc' } },
            },
          })
        );
        assert(
          withKids.Comments.some((c: Loose) => c.content === 'kid a') &&
            withKids.Comments.some((c: Loose) => c.content === 'on third!'),
          `hasMany create+update: ${show(withKids.Comments)}`,
        );

        const detached = await one(() =>
          client.user.update({
            where: { id: 2 },
            data: { Payments: { disconnect: { isTest: { eq: false } } } },
            select: { _count: { select: { Payments: true } } },
          })
        );
        assertSame(detached._count, { Payments: 0 }, 'hasMany disconnect');
        const setBack = await one(() =>
          client.user.update({
            where: { id: 2 },
            data: {
              Payments: {
                set: [{ id: '00000000-0000-0000-0000-000000000002' }],
              },
            },
            include: { Payments: { select: { id: true } } },
          })
        );
        assertSame(
          setBack.Payments,
          [{ id: '00000000-0000-0000-0000-000000000002' }],
          'hasMany set attaches the membership list',
        );
        const cleared = await one(() =>
          client.user.update({
            where: { id: 2 },
            data: { Payments: { set: [] } },
            select: { _count: { select: { Payments: true } } },
          })
        );
        assertSame(cleared._count, { Payments: 0 }, 'set [] disconnects all');
        const orCreated = await one(() =>
          client.user.update({
            where: { id: 2 },
            data: {
              Videos: {
                connect: {
                  where: [{ authorId: 1, title: 'Bulk vid' }],
                },
                create: {
                  data: [{ title: 'Mine now', url: 'm', meta: {} }],
                },
              },
            },
            include: {
              Videos: { select: { title: true }, orderBy: { title: 'asc' } },
            },
          })
        );
        assert(
          orCreated.Videos.some((v: Loose) => v.title === 'Bulk vid') &&
            orCreated.Videos.some((v: Loose) => v.title === 'Mine now'),
          `hasMany connect + create: ${show(orCreated.Videos)}`,
        );
        const pruned = await one(() =>
          client.article.update({
            where: { slug: 'third' },
            data: { Comments: { delete: { content: { eq: 'kid a' } } } },
            select: { _count: { select: { Comments: true } } },
          })
        );
        assert(pruned._count.Comments >= 1, 'hard-delete nested children');

        // hasOne: update, connect, create.
        const aged = await one(() =>
          client.user.update({
            where: { id: 2 },
            data: { Profile: { update: { age: { increment: 1 } } } },
            include: { Profile: { select: { age: true } } },
          })
        );
        assertSame(aged.Profile, { age: 25 }, 'hasOne nested update');

        // soft-deletable nested delete: articles soft-delete, comments stay.
        const softKids = await one(() =>
          client.user.update({
            where: { email: 'erin@example.com' },
            data: { Articles: { delete: { slug: { eq: 'nested-1' } } } },
            select: { _count: { select: { Articles: true } } },
          })
        );
        assertSame(softKids._count, { Articles: 0 }, 'nested soft delete');
        assert(
          (await client.article.findOne({
            where: { slug: 'nested-1' },
            onlyDeleted: true,
            select: { id: true },
          })) !== null,
          'nested delete was soft (row still there)',
        );
      });

      await t.step('update: through relation ops', async () => {
        // hasManyThrough on labels: connect / create / update (+join +
        // fallback create) / disconnect / set / delete.
        const linked = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            data: {
              LabelsViaArticleLabels: {
                connect: { where: [{ name: 'idle' }] },
                create: { data: [{ relation: { name: 'hot' } }] },
              },
            },
            include: {
              LabelsViaArticleLabels: {
                select: { name: true },
                orderBy: { name: 'asc' },
              },
            },
          })
        );
        assertSame(
          linked.LabelsViaArticleLabels,
          [{ name: 'hot' }, { name: 'idle' }, { name: 'news' }, {
            name: 'tech',
          }],
          'through connect + create',
        );
        const renamed = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            data: {
              LabelsViaArticleLabels: {
                update: {
                  where: { name: { eq: 'hot' } },
                  data: { relation: { name: 'hot2' } },
                },
              },
            },
            include: {
              LabelsViaArticleLabels: {
                select: { name: true },
                orderBy: { name: 'asc' },
              },
            },
          })
        );
        assert(
          renamed.LabelsViaArticleLabels.some((l: Loose) => l.name === 'hot2'),
          'through-target update',
        );
        // Upsert-flavored nested update: no match → create the fallback.
        const fallback = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            data: {
              LabelsViaArticleLabels: {
                update: {
                  where: { name: { eq: 'absent' } },
                  data: { relation: { name: 'never' } },
                  create: [{ name: 'fallback' }],
                },
              },
            },
            include: {
              LabelsViaArticleLabels: {
                select: { name: true },
                orderBy: { name: 'asc' },
              },
            },
          })
        );
        assert(
          fallback.LabelsViaArticleLabels.some((l: Loose) =>
            l.name === 'fallback'
          ),
          'nested update fallback create',
        );
        const detached = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            data: {
              LabelsViaArticleLabels: { disconnect: { name: { eq: 'idle' } } },
            },
            select: { _count: { select: { LabelsViaArticleLabels: true } } },
          })
        );
        assert(
          detached._count.LabelsViaArticleLabels === 4,
          'through disconnect removed the join row',
        );
        assert(
          (await client.label.count({ where: { name: { eq: 'idle' } } })) === 1,
          'disconnect kept the target row',
        );
        const membership = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            data: {
              LabelsViaArticleLabels: {
                set: [{ name: 'news' }, { name: 'tech' }],
              },
            },
            include: {
              LabelsViaArticleLabels: {
                select: { name: true },
                orderBy: { name: 'asc' },
              },
            },
          })
        );
        assertSame(
          membership.LabelsViaArticleLabels,
          [{ name: 'news' }, { name: 'tech' }],
          'through set replaces membership',
        );
        const dropped = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            data: {
              LabelsViaArticleLabels: { delete: { name: { eq: 'tech' } } },
            },
            select: { _count: { select: { LabelsViaArticleLabels: true } } },
          })
        );
        assertSame(
          dropped._count,
          { LabelsViaArticleLabels: 1 },
          'through delete removed join row + target',
        );
        assert(
          (await client.label.count({ where: { name: { eq: 'tech' } } })) === 0,
          'untagged through-target hard-deleted',
        );

        // Soft-deletable through target: friendships soft-delete the user,
        // keep the join row (no cascade in either direction).
        await one(() =>
          client.user.update({
            where: { id: 1 },
            data: {
              UsersViaFriendShipsUser: {
                connect: { where: [{ email: 'dave@example.com' }] },
                delete: { email: { eq: 'kim@example.com' } },
              },
            },
            select: { id: true },
          })
        );
        assert(
          (await client.user.findOne({
            where: { email: 'kim@example.com' },
            onlyDeleted: true,
          })) === null,
          'through delete only touches reachable targets',
        );
        const dave = await one(() =>
          client.user.update({
            where: { id: 1 },
            data: {
              UsersViaFriendShipsUser: {
                delete: { email: { eq: 'dave@example.com' } },
              },
            },
            select: { id: true },
          })
        );
        void dave;
        const daveRow = await client.user.findOne({
          where: { email: 'dave@example.com' },
          onlyDeleted: true,
          select: { id: true },
        });
        assert(daveRow !== null, 'through delete soft-deleted the target');
        assert(
          (await client.friendShip.count({
            where: { userId: { eq: daveRow.id } },
          })) === 1,
          'join row survives the soft delete',
        );

        // hasOneThrough: update / connect / create / disconnect on the
        // article editor.
        const throughOne = await one(() =>
          client.article.update({
            where: { slug: 'edited-1' },
            data: {
              UserViaAssignments: { update: { name: 'Heidi Prime' } },
            },
            include: { UserViaAssignments: { select: { name: true } } },
          })
        );
        assertSame(
          throughOne.UserViaAssignments,
          { name: 'Heidi Prime' },
          'hasOneThrough nested update',
        );
        const swapped = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            data: {
              UserViaAssignments: {
                disconnect: {},
                connect: { where: { email: 'heidi@example.com' } },
              },
            },
            include: { UserViaAssignments: { select: { name: true } } },
          })
        );
        assertSame(
          swapped.UserViaAssignments,
          { name: 'Heidi Prime' },
          'hasOneThrough disconnect + connect',
        );
        const throughCreate = await one(() =>
          client.article.update({
            where: { slug: 'third' },
            data: {
              UserViaAssignments: {
                create: {
                  relation: {
                    name: 'Kim',
                    email: 'kim@example.com',
                    tags: [],
                    settings: {},
                  },
                  join: { note: 'third editor' },
                },
              },
            },
            include: { UserViaAssignments: { select: { name: true } } },
          })
        );
        assertSame(
          throughCreate.UserViaAssignments,
          { name: 'Kim' },
          'hasOneThrough nested create',
        );
      });

      await t.step(
        'update: the inverse of a polymorphic belongsTo (B105)',
        async () => {
          const revision = async (id: number) =>
            (await sql<{ entity: string; record: number }[]>`
            select entity::text as entity, record_id as record
            from revisions where id = ${id}
          `).map((row) => [row.entity, row.record])[0];
          const inserted = async (entity: string, record: number) =>
            (await sql<{ id: number }[]>`
            insert into revisions (entity, record_id, data)
            values (${entity}, ${record}, '{"comment":"b105"}') returning id
          `)[0].id;

          // A create stamps the one value of the owner's arm.
          const stamped = await one(() =>
            client.article.update({
              where: { id: 1 },
              data: {
                Revisions: {
                  create: { data: [{ data: { comment: 'stamp' } }] },
                },
              },
              select: {
                Revisions: {
                  select: { id: true, entity: true },
                  orderBy: { id: 'desc' },
                  pageSize: 1,
                },
              },
            })
          );
          assertSame(
            stamped.Revisions.map((r: Loose) => r.entity),
            ['Article'],
            'the discriminator is written for the caller',
          );
          assertSame(
            await revision(stamped.Revisions[0].id),
            ['Article', 1],
            'stored in the arm',
          );
          // Several values: the caller chooses, within the arm.
          const legacy = await one(() =>
            client.comment.update({
              where: { id: 3 },
              data: {
                Revisions: {
                  create: {
                    data: [{
                      entity: 'legacy-note',
                      data: { comment: 'pick' },
                    }],
                  },
                },
              },
              select: {
                Revisions: {
                  select: { id: true, entity: true },
                  orderBy: { id: 'desc' },
                  pageSize: 1,
                },
              },
            })
          );
          assertSame(
            legacy.Revisions.map((r: Loose) => r.entity),
            ['legacy-note'],
            'a chosen value inside the arm',
          );
          await assertThrows(
            () =>
              client.comment.update({
                where: { id: 3 },
                data: {
                  Revisions: {
                    create: {
                      data: [{ entity: 'Video', data: { comment: 'x' } }],
                    },
                  },
                },
              }),
            "comment.Revisions reaches the revision rows whose entity is 'Comment', 'legacy-note' — got \"Video\"",
            'a value outside the arm',
          );
          await assertThrows(
            () =>
              client.comment.update({
                where: { id: 3 },
                data: {
                  Revisions: { create: { data: [{ data: { comment: 'x' } }] } },
                },
              }),
            'needs `entity`',
            'several values, none chosen',
          );

          // connect with one arm value re-arms the row it attaches.
          const stray = await inserted('Video', 1);
          await one(() =>
            client.article.update({
              where: { id: 3 },
              data: { Revisions: { connect: { where: [{ id: stray }] } } },
            })
          );
          assertSame(await revision(stray), ['Article', 3], 're-armed');
          // With several, a row outside the arm is refused, and one inside
          // keeps its value.
          await assertThrows(
            () =>
              client.comment.update({
                where: { id: 3 },
                data: { Revisions: { connect: { where: [{ id: stray }] } } },
              }),
            "matched no row (missing, soft-deleted, or its entity is not 'Comment', 'legacy-note')",
            'cosmo cannot choose between two values',
          );
          assertSame(await revision(stray), ['Article', 3], 'left as it was');
          const note = await inserted('legacy-note', 2);
          await one(() =>
            client.comment.update({
              where: { id: 3 },
              data: { Revisions: { connect: { where: [{ id: note }] } } },
            })
          );
          assertSame(await revision(note), ['legacy-note', 3], 'value kept');

          // Revision 3 is (Comment, 2): video 2 shares its record id, and
          // owns none of it. A NOT NULL record_id made the old `set: []`
          // fail outright; the old `delete` removed comment 2's revision.
          await one(() =>
            client.video.update({
              where: { id: 2 },
              data: { Revisions: { set: [] } },
            })
          );
          await one(() =>
            client.video.update({
              where: { id: 2 },
              data: { Revisions: { delete: {} } },
            })
          );
          assertSame(
            await revision(3),
            ['Comment', 2],
            'another arm untouched',
          );

          // Through: taggings (topic, type, id) start at (1, Article, 1),
          // (1, Video, 1), (2, Video, 1), (2, Article, 3).
          const taggings = async () =>
            (await sql<{ topic: number; type: string; id: number }[]>`
            select topic_id as topic, taggable_type as type, taggable_id as id
            from taggings order by topic_id, taggable_type, taggable_id
          `).map((row) => `${row.topic}:${row.type}:${row.id}`);
          await one(() =>
            client.topic.update({
              where: { id: 1 },
              data: { Articles: { set: [{ id: 3 }] } },
            })
          );
          assertSame(
            await taggings(),
            ['1:Article:3', '1:Video:1', '2:Article:3', '2:Video:1'],
            "set replaces the topic's articles; its video tagging stays",
          );
          await one(() =>
            client.article.update({
              where: { id: 3 },
              data: { Topics: { disconnect: { name: 'food' } } },
            })
          );
          const created = await one(() =>
            client.article.update({
              where: { id: 1 },
              data: {
                Topics: {
                  create: { data: [{ relation: { name: 'rivers' } }] },
                },
              },
              select: { Topics: { select: { name: true } } },
            })
          );
          assertSame(
            created.Topics.map((topic: Loose) => topic.name),
            ['rivers'],
            'a created join row carries the owner type',
          );
          assertSame(
            await taggings(),
            ['1:Article:3', '1:Video:1', '2:Video:1', '3:Article:1'],
            "disconnect took article 3's own tagging, not video 1's",
          );
        },
      );

      await t.step('update: i18n upserts', async () => {
        // Existing lang: in-place update; ops see the resolved value.
        const en = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            lang: 'en',
            data: {
              title: 'Hello 2',
              meta: { patch: [{ path: '.description', value: 'patched' }] },
            },
            select: { title: true, meta: true, content: true },
          })
        );
        assertSame(
          en,
          {
            title: 'Hello 2',
            meta: { description: 'patched', keywords: ['hi'] },
            content: 'hello world content',
          },
          'existing-lang upsert updates in place',
        );
        // New lang: gap-fill copies the fallback-resolved values.
        const es = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            lang: 'es',
            data: { title: 'Hola' },
            select: { title: true, content: true, meta: true },
          })
        );
        assertSame(
          es,
          {
            title: 'Hola',
            content: 'hello world content',
            meta: { description: 'patched', keywords: ['hi'] },
          },
          'new-lang upsert copies fallback values',
        );
        assertSame(
          await client.article.$translations({ where: { slug: 'hello' } }),
          ['bn', 'en', 'es'],
          'three translations now',
        );
        // Copies are materialized: fixing en later leaves es untouched.
        await client.article.update({
          where: { slug: 'hello' },
          lang: 'en',
          data: { content: 'fixed later' },
        });
        const esAgain = await client.article.findOne({
          where: { slug: 'hello' },
          lang: 'es',
          select: { content: true },
        });
        assertSame(
          esAgain,
          { content: 'hello world content' },
          'gap-fill copies are materialized',
        );
        // Translated-only update: no parent write, still one statement.
        const only = await one(() =>
          client.article.update({
            where: { slug: 'hello' },
            lang: 'en',
            data: { title: 'Hello 3' },
            select: { title: true, slug: true },
          })
        );
        assertSame(
          only,
          { title: 'Hello 3', slug: 'hello' },
          'translated-only update',
        );
        await assertThrows(
          () =>
            bare.article.update({
              where: { slug: 'hello' },
              data: { title: 'no lang' },
            }),
          'needs a query lang',
          'translated write without lang',
        );
        await assertThrows(
          () =>
            bare.article.create({
              data: {
                slug: 'no-lang',
                tags: [],
                title: 't',
                meta: { description: '', keywords: [] },
                content: 'c',
                userId: 1,
              },
            }),
          'needs a query lang',
          'translated create without lang',
        );
      });

      // ---------------- upsert ----------------

      await t.step(
        'a discriminator writes a key of its map (B337)',
        async () => {
          // The read type promises one of the map's keys; a write of any other
          // string succeeded, and the row read typed as a map key with
          // `Taggable` non-null and null at runtime.
          const refusal =
            "cosmo: tagging: `data.taggableType` is a discriminator — it must be one of 'Article', 'Video', the keys of its polymorphic relation's map, got \"w91\" (docs/schema-workflow/relations.md)";
          const bad = { topicId: 1, taggableType: 'w91', taggableId: 1 };
          await assertThrows(
            () => client.tagging.create({ data: bad }),
            refusal,
            'create',
          );
          // The cached statement checks it too: a string is a string to the
          // shape key.
          await client.$transaction(async (tx: Loose) => {
            await tx.tagging.create({
              data: { topicId: 1, taggableType: 'Video', taggableId: 77 },
            });
            throw new Error('b337 undo');
          }).catch(() => {});
          await assertThrows(
            () => client.tagging.create({ data: bad }),
            refusal,
            'create, cached',
          );
          await assertThrows(
            () =>
              client.tagging.updateMany({
                where: { id: -1 },
                data: { taggableType: 'w91' },
              }),
            'is a discriminator',
            'update',
          );
          await assertThrows(
            () =>
              client.tagging.createMany({
                data: [bad, { ...bad, taggableId: 2 }],
              }),
            '`data[0].taggableType` is a discriminator',
            'createMany',
          );
        },
      );

      await t.step(
        'upsert: an empty create is default values (B338)',
        async () => {
          // `create({ data: {} })` inserted defaults while upsert's create
          // branch refused the same `{}`.
          const before = await client.edgeCase.count();
          const created = await client.edgeCase.upsert({
            where: { id: -1 },
            update: {},
            create: {},
            select: { id: true, coachId: true },
          });
          assert(typeof created.id === 'number', 'a row of defaults');
          assertSame(created.coachId, null, 'its nullable column null');
          const again = await client.edgeCase.upsert({
            where: { id: created.id },
            update: {},
            create: {},
            select: { id: true },
          });
          assertSame(again, { id: created.id }, 'the update branch');
          assertSame(await client.edgeCase.count(), before + 1, 'one row');
        },
      );

      await t.step('upsert: both branches, soft-delete interplay', async () => {
        const updated = await one(() =>
          client.video.upsert({
            where: { authorId: 1, title: 'Sailing boats' },
            update: { url: 'https://v/1b' },
            create: { authorId: 1, title: 'Sailing boats', url: 'x', meta: {} },
            select: { url: true },
          })
        );
        assertSame(updated, { url: 'https://v/1b' }, 'upsert update branch');
        const inserted = await one(() =>
          client.video.upsert({
            where: { authorId: 1, title: 'Brand new' },
            update: { url: 'never' },
            create: {
              authorId: 1,
              title: 'Brand new',
              url: 'https://v/n',
              meta: {},
            },
            select: { title: true, url: true },
          })
        );
        assertSame(
          inserted,
          { title: 'Brand new', url: 'https://v/n' },
          'upsert create branch',
        );
        // A soft-deleted row looks missing → create runs; with withDeleted
        // the update branch fires on the archived row.
        await client.article.delete({ where: { slug: 'through-1' } });
        const risen = await one(() =>
          client.article.upsert({
            where: { slug: 'through-1' },
            lang: 'en',
            update: { tags: { push: 'nope' } },
            create: {
              slug: 'through-1b',
              tags: ['fresh'],
              title: 'Recreated',
              meta: { description: '', keywords: [] },
              content: 'c',
              userId: 1,
            },
            select: { slug: true, tags: true },
          })
        );
        assertSame(
          risen,
          { slug: 'through-1b', tags: ['fresh'] },
          'deleted row looks missing → create branch',
        );
        const archived = await one(() =>
          client.article.upsert({
            where: { slug: 'through-1' },
            lang: 'en',
            withDeleted: true,
            update: { tags: { push: 'archived' } },
            create: {
              slug: 'never',
              tags: [],
              title: 'x',
              meta: { description: '', keywords: [] },
              content: 'x',
              userId: 1,
            },
            select: { slug: true, tags: true, deletedAt: true },
          })
        );
        assert(
          archived.slug === 'through-1' && archived.tags.includes('archived') &&
            archived.deletedAt instanceof Date,
          `withDeleted upsert updates the archived row: ${show(archived)}`,
        );
      });

      // ---------------- delete / restore ----------------

      await t.step('delete: soft default, force, purge', async () => {
        // Clear the FK dependents first — hard deletes are honest about
        // referential integrity.
        await client.article.update({
          where: { slug: 'edited-2' },
          data: { UserViaAssignments: { disconnect: {} } },
        });
        const archived = await one(() =>
          client.article.delete({
            where: { slug: 'edited-2' },
            select: { slug: true, deletedAt: true },
          })
        );
        assert(
          archived.deletedAt instanceof Date,
          'tagged delete defaults to soft',
        );
        // Re-deleting a deleted row: visible only via onlyDeleted; timestamp
        // no-op semantics.
        const again = await one(() =>
          client.article.delete({
            where: { slug: 'edited-2' },
            onlyDeleted: true,
            select: { deletedAt: true },
          })
        );
        assert(
          again.deletedAt instanceof Date,
          're-delete with onlyDeleted re-stamps',
        );
        await assertThrows(
          () => client.article.delete({ where: { slug: 'edited-2' } }),
          'matched no row',
          'soft-deleted row invisible to plain delete',
        );
        // Hard delete (translated parent → shadow rows cascade via DDL).
        const gone = await one(() =>
          client.article.delete({
            where: { slug: 'edited-2' },
            force: true,
            withDeleted: true,
            select: { slug: true },
          })
        );
        assertSame(gone, { slug: 'edited-2' }, 'purge spelling');
        assert(
          (await client.article.findOne({
            where: { slug: 'edited-2' },
            withDeleted: true,
          })) === null,
          'hard delete removed the row',
        );
        // Untagged models hard-delete unconditionally.
        const keyGone = await one(() =>
          client.apiKey.delete({ where: { token: 'k-alpha' } })
        );
        assertSame(
          keyGone,
          { token: 'k-alpha', label: 'renamed' },
          'untagged delete returns the removed row',
        );
        await assertThrows(
          () => client.apiKey.delete({ where: { token: 'k-alpha' } }),
          'matched no row',
          'delete not-found',
        );
      });

      await t.step('restore: singular + bulk', async () => {
        const back = await one(() =>
          client.article.restore({
            where: { slug: 'nested-1' },
            select: { slug: true, deletedAt: true },
          })
        );
        assertSame(
          back,
          { slug: 'nested-1', deletedAt: null },
          'restore clears deletedAt',
        );
        await assertThrows(
          () => client.article.restore({ where: { slug: 'nested-1' } }),
          'matched no row',
          'restoring a live row is a not-found',
        );
        await client.article.delete({ where: { slug: 'nested-1' } });
        await client.article.delete({ where: { slug: 'edited-1' } });
        const n = await one(() => client.article.restoreMany({ where: {} }));
        assert(n >= 2, `restoreMany counted ${n}`);
      });

      // ---------------- bulk count forms ----------------

      await t.step('bulk forms: counts, one statement', async () => {
        const touched = await one(() =>
          client.comment.updateMany({
            where: { articleId: { eq: 1 } },
            data: { content: 'wiped' },
          })
        );
        assert(touched >= 3, `updateMany counted ${touched}`);
        const all = await one(() =>
          client.counter.updateMany({ where: {}, data: {} })
        );
        assert(all === 1, 'explicit all-rows updateMany');
        // Bulk ops apply per matched row (the atomic list-surgery win).
        const bulkOps = await one(() =>
          client.article.updateMany({
            where: { userId: { eq: 1 } },
            data: { tags: { push: 'bulk' } },
          })
        );
        assert(bulkOps >= 2, `bulk push counted ${bulkOps}`);
        // Bulk translated update: per-row upsert with gap-fill.
        const bnAll = await one(() =>
          client.article.updateMany({
            where: { slug: { eq: 'hello' } },
            lang: 'de',
            data: { title: 'Hallo' },
          })
        );
        assert(bnAll === 1, 'translated updateMany');
        assertSame(
          await client.article.findOne({
            where: { slug: 'hello' },
            lang: 'de',
            select: { title: true, content: true },
          }),
          { title: 'Hallo', content: 'fixed later' },
          'bulk upsert gap-filled from fallback',
        );
        // Filtering on a translated column rides the i18n lateral.
        const filtered = await one(() =>
          client.article.updateMany({
            where: { title: { eq: 'Hello 3' } },
            lang: 'en',
            data: { tags: { push: 'via-title' } },
          })
        );
        assert(filtered === 1, 'translated where in bulk update');

        const softDeleted = await one(() =>
          client.article.deleteMany({ where: { slug: { eq: 'nested-1' } } })
        );
        assert(softDeleted === 1, 'bulk soft delete');
        await client.article.create({
          lang: 'en',
          data: {
            slug: 'purge-target',
            tags: [],
            title: 'Purge',
            meta: { description: '', keywords: [] },
            content: 'p',
            userId: 1,
          },
        });
        await client.article.delete({ where: { slug: 'purge-target' } });
        const purged = await one(() =>
          client.article.deleteMany({
            where: { slug: { eq: 'purge-target' } },
            onlyDeleted: true,
            force: true,
          })
        );
        assert(purged === 1, `bulk purge counted ${purged}`);
        // Partition pruning is compile-time only — `pruned` passes through.
        const views = await one(() =>
          client.pageView.deleteMany({
            pruned: true,
            where: { occurredAt: { gte: new Date('2026-05-03T00:00:00Z') } },
          })
        );
        assert(views === 1, 'partitioned bulk delete');
        // Bulk connect check failure throws (and, single-statement, applies
        // nothing).
        await assertThrows(
          () =>
            client.comment.updateMany({
              where: {},
              data: {
                User: { connect: { where: { email: 'carol@example.com' } } },
              },
            }),
          'matched no row',
          'bulk connect to deleted target',
        );
      });

      // ---------------- streams ----------------

      const collect = (stream: Loose) =>
        new Promise<{
          data: [Loose, number][];
          errors: [string, number | undefined][];
          finish: [number, boolean];
        }>((resolve) => {
          const events: {
            data: [Loose, number][];
            errors: [string, number | undefined][];
            finish: [number, boolean];
          } = { data: [], errors: [], finish: [-1, false] };
          stream.on('data', (row: Loose, index: number) =>
            events.data.push([row, index]));
          stream.on(
            'error',
            (error: Error, index?: number) =>
              events.errors.push([error.message, index]),
          );
          stream.on('finish', (count: number, committed: boolean) => {
            events.finish = [count, committed];
            resolve(events);
          });
        });

      await t.step('streams: createMany row-by-row', async () => {
        const events = await collect(client.comment.createMany({
          data: [
            { content: 'st 1', userId: 1, articleId: 1 },
            { content: 'st 2', userId: 2, articleId: 1 },
          ],
          stream: true,
          select: { content: true },
        }));
        assertSame(
          events.data,
          [[{ content: 'st 1' }, 0], [{ content: 'st 2' }, 1]],
          'data rows with batch indices',
        );
        assertSame(events.finish, [2, true], 'finish(count, committed)');

        // skipDuplicates: skipped rows emit nothing and don't count.
        const skipped = await collect(client.video.createMany({
          data: [
            { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
            { title: 'Stream vid', url: 's', meta: {}, authorId: 1 },
          ],
          stream: true,
          skipDuplicates: true,
          select: { title: true },
        }));
        assertSame(
          skipped.data,
          [[{ title: 'Stream vid' }, 1]],
          'conflict row absent from the sequence',
        );
        assertSame(skipped.finish, [1, true], 'skipped rows not counted');
      });

      await t.step('streams: default abort is all-or-nothing', async () => {
        const before = await client.video.count({});
        const events = await collect(client.video.createMany({
          data: [
            { title: 'abort 1', url: 'a', meta: {}, authorId: 1 },
            { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
            { title: 'abort 3', url: 'c', meta: {}, authorId: 1 },
          ],
          stream: true,
          select: { title: true },
        }));
        assert(events.data.length === 1, 'rows before the failure streamed');
        assert(
          events.errors.length === 1 && events.errors[0][1] === 1,
          `error carries the failing index: ${show(events.errors)}`,
        );
        assertSame(events.finish, [0, false], 'finish(0, false) after abort');
        assert(
          (await client.video.count({})) === before,
          'transaction rolled back',
        );
      });

      await t.step('streams: awaitable and async-iterable (B274)', async () => {
        const rows = await client.comment.createMany({
          data: [
            { content: 'aw 1', userId: 1, articleId: 1 },
            { content: 'aw 2', userId: 2, articleId: 1 },
          ],
          stream: true,
          select: { content: true },
        });
        assertSame(
          rows,
          [{ content: 'aw 1' }, { content: 'aw 2' }],
          'await: the rows applied',
        );
        const iterated: Loose[] = [];
        for await (
          const row of client.comment.updateMany({
            where: { content: { startsWith: 'aw ' } },
            data: { content: 'aw x' },
            stream: true,
            select: { content: true },
          })
        ) iterated.push(row);
        assertSame(
          iterated,
          [{ content: 'aw x' }, { content: 'aw x' }],
          'iterate: each row as it applies',
        );
        const failing = () =>
          client.video.createMany({
            data: [
              { title: 'aw a', url: 'aw-a', meta: {}, authorId: 1 },
              { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
            ],
            stream: true,
            select: { title: true },
          });
        let rejected: unknown;
        try {
          await failing();
        } catch (error) {
          rejected = error;
        }
        assert(
          rejected instanceof UniqueViolationError,
          `a rolled-back stream rejects with its error: ${show(rejected)}`,
        );
        const before: Loose[] = [];
        let thrown: unknown;
        try {
          for await (const row of failing()) before.push(row);
        } catch (error) {
          thrown = error;
        }
        assertSame(before, [{ title: 'aw a' }], 'rows before the failure');
        assert(thrown instanceof UniqueViolationError, 'then the error');
        const survivors = await client.video.createMany({
          data: [
            { title: 'aw keep', url: 'aw-k', meta: {}, authorId: 1 },
            { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
          ],
          stream: true,
          continueOnError: true,
          select: { title: true },
        });
        assertSame(survivors, [{ title: 'aw keep' }], 'continueOnError');
        // Nothing is buffered until a use: one after an event refuses.
        const late = client.comment.deleteMany({
          where: { content: 'aw x' },
          stream: true,
        });
        await new Promise((resolve) => late.once('finish', resolve));
        let refused: unknown;
        try {
          await late;
        } catch (error) {
          refused = error;
        }
        assert(
          (refused as Error)?.message ===
            'cosmo: comment stream: await it or iterate it before its first event — the rows already emitted are gone',
          `late use: ${show(refused)}`,
        );
      });

      await t.step('streams: continueOnError commits survivors', async () => {
        const before = await client.video.count({});
        const events = await collect(client.video.createMany({
          data: [
            { title: 'keep 1', url: 'a', meta: {}, authorId: 1 },
            { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
            { title: 'keep 2', url: 'c', meta: {}, authorId: 1 },
          ],
          stream: true,
          continueOnError: true,
          select: { title: true },
        }));
        assertSame(
          events.data.map(([row]: [Loose, number]) => row.title),
          ['keep 1', 'keep 2'],
          'survivors streamed',
        );
        assert(
          events.errors.length === 1 && events.errors[0][1] === 1,
          'per-row error emitted',
        );
        assertSame(events.finish, [2, true], 'survivors committed');
        assert(
          (await client.video.count({})) === before + 2,
          'partial commit landed',
        );
      });

      await t.step(
        'streams: a (...args) listener beside another gets every argument',
        async () => {
          // B193: tseep's default build called listeners with as many
          // arguments as the event's listeners declared — none for a rest
          // parameter — once a second listener joined.
          const stream: Loose = client.video.createMany({
            data: [
              { title: 'rest 1', url: 'r', meta: {}, authorId: 1 },
              { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
            ],
            stream: true,
            continueOnError: true,
            select: { title: true },
          });
          const seen: Record<string, Loose[][]> = {
            data: [],
            error: [],
            finish: [],
          };
          const finished = new Promise<void>((resolve) => {
            for (const type of ['data', 'error', 'finish']) {
              stream.on(type, (...args: Loose[]) => {
                seen[type].push(args);
                if (type === 'finish') resolve();
              });
              stream.on(type, (_first: Loose) => {});
            }
          });
          await finished;
          assert(
            seen.data.length === 1 && seen.data[0][0].title === 'rest 1' &&
              seen.data[0][1] === 0,
            `data(row, index): ${show(seen.data)}`,
          );
          assert(
            seen.error.length === 1 && seen.error[0][0] instanceof Error &&
              seen.error[0][1] === 1,
            `error(error, index): ${show(seen.error)}`,
          );
          assertSame(
            seen.finish.map((args) => args.slice(0, 2)),
            [[1, true]],
            'finish(count, committed)',
          );
          await client.video.deleteMany({ where: { title: 'rest 1' } });
        },
      );

      await t.step('streams: update / delete / restore', async () => {
        const upd = await collect(client.comment.updateMany({
          where: { articleId: { eq: 1 } },
          data: { content: 'streamed' },
          stream: true,
          select: { id: true, content: true },
        }));
        assert(
          upd.data.length >= 2 &&
            upd.data.every(([row]: [Loose, number]) =>
              row.content === 'streamed'
            ),
          `update stream rows: ${show(upd.data)}`,
        );
        assertSame(upd.finish, [upd.data.length, true], 'update stream count');

        const del = await collect(client.comment.deleteMany({
          where: { content: { eq: 'streamed' } },
          stream: true,
          select: { id: true },
        }));
        assert(del.data.length === upd.data.length, 'delete stream rows');
        assertSame(del.finish, [del.data.length, true], 'delete stream count');

        await client.article.deleteMany({ where: { slug: { eq: 'hello' } } });
        const res = await collect(client.article.restoreMany({
          where: {},
          stream: true,
          select: { slug: true, deletedAt: true },
        }));
        assert(
          res.data.length >= 1 &&
            res.data.every(([row]: [Loose, number]) => row.deletedAt === null),
          'restore stream returns restored rows',
        );

        // Whole-statement failure: no index on the error.
        const broken = await collect(client.comment.updateMany({
          where: { bogus: { eq: 1 } },
          data: { content: 'x' },
          stream: true,
        }));
        assert(
          broken.errors.length === 1 && broken.errors[0][1] === undefined,
          `whole-statement failure has no index: ${show(broken.errors)}`,
        );
        assertSame(broken.finish, [0, false], 'failed stream finish');

        // PK-less models cannot stream row-addressed mutations.
        await assertThrows(
          () =>
            client.apiKey.updateMany({
              where: {},
              data: { label: 'x' },
              stream: true,
            }),
          'has no primary key',
          'stream on a PK-less model',
        );
      });

      await t.step('streams inside a transaction (B329)', async () => {
        // A stream on a transaction client used to open a BEGIN of its own
        // and never settle. It runs in a savepoint of the enclosing
        // transaction now, and `finish` reports committed: false — its
        // rows commit with the transaction.
        const comments = () =>
          client.comment.count({ where: { content: { startsWith: 'b329' } } });
        const each = async (tx: Loose, form: string) => {
          const created = await collect(tx.comment.createMany({
            data: [
              { content: 'b329 1', userId: 1, articleId: 1 },
              { content: 'b329 2', userId: 2, articleId: 1 },
            ],
            stream: true,
            select: { content: true },
          }));
          assertSame(created.finish, [2, false], `${form}: create finish`);
          const updated = await tx.comment.updateMany({
            where: { content: { startsWith: 'b329' } },
            data: { content: 'b329 x' },
            stream: true,
            select: { content: true },
          });
          assertSame(updated.length, 2, `${form}: update awaited`);
          // A row failure undoes the stream alone; the transaction goes on.
          const failed = await collect(tx.video.createMany({
            data: [
              { title: 'b329 v', url: 'b329', meta: {}, authorId: 1 },
              { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
            ],
            stream: true,
          }));
          assertSame(failed.finish, [0, false], `${form}: failed finish`);
          assertSame(
            await tx.video.count({ where: { url: 'b329' } }),
            0,
            `${form}: the failed stream undone`,
          );
          const kept = await tx.video.createMany({
            data: [
              { title: 'Brand new', url: 'dup', meta: {}, authorId: 1 },
              { title: 'b329 k', url: 'b329-k', meta: {}, authorId: 1 },
            ],
            stream: true,
            continueOnError: true,
            select: { title: true },
          });
          assertSame(kept, [{ title: 'b329 k' }], `${form}: survivors`);
          const deleted: Loose[] = [];
          for await (
            const row of tx.comment.deleteMany({
              where: { content: 'b329 x' },
              force: true,
              stream: true,
              select: { content: true },
            })
          ) deleted.push(row);
          assertSame(deleted.length, 2, `${form}: delete iterated`);
          await tx.video.deleteMany({ where: { url: 'b329-k' }, force: true });
        };
        await client.$transaction((tx: Loose) => each(tx, 'callback'));
        const manual = await client.$transaction();
        await each(manual, 'manual');
        await manual.$commit();
        assertSame(await comments(), 0, 'every stream ran');
        // Rolled back with the transaction: a stream's rows were never the
        // stream's own to commit.
        await assertThrows(
          () =>
            client.$transaction(async (tx: Loose) => {
              await tx.comment.createMany({
                data: [{ content: 'b329 gone', userId: 1, articleId: 1 }],
                stream: true,
              });
              throw new Error('b329 undo');
            }),
          'b329 undo',
          'rolled back',
        );
        assertSame(await comments(), 0, 'the rows went with it');
      });

      // ---------------- translation management ----------------

      await t.step('$translations / $deleteTranslation', async () => {
        assertSame(
          await one(() =>
            client.article.$translations({ where: { slug: 'hello' } })
          ),
          ['bn', 'de', 'en', 'es'],
          'translations listed ordered',
        );
        assertSame(
          await client.article.$translations({ where: { slug: 'missing' } }),
          [],
          'missing parent yields empty',
        );
        assertSame(
          await one(() =>
            client.article.$deleteTranslation({
              where: { slug: 'hello' },
              lang: 'de',
            })
          ),
          ['bn', 'en', 'es'],
          'deleting a lang returns the remainder',
        );
        await assertThrows(
          () =>
            client.article.$deleteTranslation({
              where: { slug: 'hello' },
              lang: 'fr',
            }),
          'matched no translation row',
          'missing translation',
        );
        await assertThrows(
          () =>
            client.article.$deleteTranslation({
              where: { slug: 'missing' },
              lang: 'en',
            }),
          'matched no translation row',
          'missing parent',
        );
        await client.article.$deleteTranslation({
          where: { slug: 'hello' },
          lang: 'es',
        });
        await client.article.$deleteTranslation({
          where: { slug: 'hello' },
          lang: 'en',
        });
        await assertThrows(
          () =>
            client.article.$deleteTranslation({
              where: { slug: 'hello' },
              lang: 'bn',
            }),
          'last remaining translation',
          'last-translation guard',
        );
      });

      await t.step('edge sweeps: remaining payload/op shapes', async () => {
        // undefined entries are skipped in payloads; a unique where refuses
        // one (B132).
        await one(() =>
          client.profile.update({
            where: { id: 1 },
            data: { bio: 'swept', image: undefined },
            select: { bio: true },
          })
        );
        await assertThrows(
          () =>
            client.profile.update({
              where: { id: 1, nope: undefined },
              data: { bio: 'unswept' },
            }),
          'cosmo: profile: `where.nope` is undefined',
          'an undefined unique-where member',
        );
        // Date / bytes / range objects are replacements, never op objects.
        const stamped = await one(() =>
          client.user.update({
            where: { id: 1 },
            data: { updatedAt: new Date('2026-08-01T00:00:00Z') },
            select: { updatedAt: true },
          })
        );
        assertSame(
          stamped,
          { updatedAt: new Date('2026-08-01T00:00:00Z') },
          'Date replacement',
        );
        const money = await one(() =>
          client.payment.update({
            where: { id: '00000000-0000-0000-0000-00000000aa01' },
            data: {
              receipt: Uint8Array.from([9, 9]),
              fee: { increment: 1n },
              amount: { multiply: '2' },
            },
            select: { receipt: true, fee: true, amount: true },
          })
        );
        assertSame(
          money,
          {
            receipt: Uint8Array.from([9, 9]),
            fee: 9007199254740996n,
            amount: '199.000',
          },
          'bytes replacement + bigint/decimal ops',
        );
        // Decimal arithmetic is Postgres's, so it is exact where a float's
        // would drift: 199.000 + 0.1 + 0.1 (B91).
        for (let step = 0; step < 2; step++) {
          await client.payment.update({
            where: { id: '00000000-0000-0000-0000-00000000aa01' },
            data: { amount: { increment: '0.1' } },
          });
        }
        assertSame(
          await client.payment.findOne({
            where: { id: '00000000-0000-0000-0000-00000000aa01' },
            select: { amount: true },
          }),
          { amount: '199.200' },
          'decimal increments are exact',
        );
        const repriced = await one(() =>
          client.booking.update({
            where: { id: 1 },
            data: { price: { lower: '1', upper: '2', bounds: '[)' } },
            select: { price: true },
          })
        );
        assertSame(
          repriced,
          { price: { lower: '1', upper: '2', bounds: '[)' } },
          'range replacement object',
        );

        // hasOne connect at create; hasMany connect on a soft-deletable
        // target (the live-rows-only filter).
        const luke = await one(() =>
          client.user.create({
            data: {
              name: 'Luke',
              email: 'luke@example.com',
              tags: [],
              settings: {},
              Profile: { connect: { where: { id: 2 } } },
              Articles: { connect: { where: [{ slug: 'third' }] } },
            },
            include: {
              Profile: { select: { id: true } },
              Articles: { select: { slug: true } },
            },
          })
        );
        assert(
          luke.Profile.id === luke.id &&
            luke.Articles.some((a: Loose) => a.slug === 'third'),
          `hasOne/hasMany connect at create: ${show(luke)}`,
        );

        // hasOne create + single-where connect, and hasMany pairwise
        // connect-or-create — all on the update path.
        const mia = await client.user.create({
          data: {
            name: 'Mia',
            email: 'mia@example.com',
            tags: [],
            settings: {},
          },
        });
        await one(() =>
          client.user.update({
            where: { id: mia.id },
            data: { Profile: { connect: { where: { id: luke.id } } } },
            select: { id: true },
          })
        );
        await one(() =>
          client.user.update({
            where: { id: luke.id },
            data: { Profile: { create: { age: 33 } } },
            select: { id: true },
          })
        );
        const made = await one(() =>
          client.user.update({
            where: { id: mia.id },
            data: {
              Videos: {
                connect: {
                  where: [{ authorId: mia.id, title: 'zzz missing' }],
                  create: [{ title: 'made by connect', url: 'm', meta: {} }],
                },
              },
            },
            include: { Videos: { select: { title: true } } },
          })
        );
        assert(
          made.Videos.some((v: Loose) => v.title === 'made by connect'),
          'update-path connect-or-create fell back to create',
        );

        // Through connect-or-create on the update path (hasOneThrough +
        // hasManyThrough).
        const bye = await one(() =>
          client.article.update({
            where: { slug: 'bye' },
            lang: 'en',
            data: {
              UserViaAssignments: {
                connect: {
                  where: { email: 'nova@example.com' },
                  create: {
                    relation: {
                      name: 'Nova',
                      email: 'nova@example.com',
                      tags: [],
                      settings: {},
                    },
                    join: { note: 'via or-create' },
                  },
                },
              },
              LabelsViaArticleLabels: {
                connect: {
                  where: [{ name: 'ghost' }],
                  create: [{ relation: { name: 'ghost' } }],
                },
              },
            },
            include: {
              UserViaAssignments: { select: { name: true } },
              LabelsViaArticleLabels: { select: { name: true } },
            },
          })
        );
        assertSame(
          bye.UserViaAssignments,
          { name: 'Nova' },
          'hasOneThrough connect-or-create',
        );
        assertSame(
          bye.LabelsViaArticleLabels,
          [{ name: 'ghost' }],
          'hasManyThrough connect-or-create',
        );

        // Through update with join-row data (friendships carry createdAt).
        await one(() =>
          client.user.update({
            where: { id: 1 },
            data: {
              UsersViaFriendShipsUser: {
                update: {
                  where: { id: { eq: 2 } },
                  data: {
                    relation: { tiny: 7 },
                    join: { createdAt: new Date('2026-08-02T00:00:00Z') },
                  },
                },
              },
            },
            select: { id: true },
          })
        );
        assertSame(
          await client.user.findOne({
            where: { id: 2 },
            select: { tiny: true },
          }),
          { tiny: 7 },
          'through update touched the target',
        );

        // Through disconnect whose target filter rides the i18n lateral and
        // the soft-delete default (translated + tagged target).
        await one(() =>
          client.user.update({
            where: { email: 'heidi@example.com' },
            data: {
              ArticlesViaAssignments: {
                disconnect: { title: { eq: 'no such title' } },
              },
            },
            select: { id: true },
          })
        );

        // Nested update on a soft-deletable target sees live rows only.
        await one(() =>
          client.user.update({
            where: { id: 1 },
            data: {
              Articles: {
                update: { where: {}, data: { tags: { push: 'nested-upd' } } },
              },
            },
            select: { id: true },
          })
        );

        // Create-side hasMany connect-or-create on a soft-deletable target.
        const walt = await one(() =>
          client.user.create({
            lang: 'en',
            data: {
              name: 'Walt',
              email: 'walt@example.com',
              tags: [],
              settings: {},
              Articles: {
                connect: {
                  where: [{ slug: 'walt-post' }],
                  create: [{
                    slug: 'walt-post',
                    tags: [],
                    title: 'Walt Post',
                    meta: { description: '', keywords: [] },
                    content: 'w',
                  }],
                },
              },
            },
            include: { Articles: { select: { slug: true } } },
          })
        );
        assertSame(
          walt.Articles,
          [{ slug: 'walt-post' }],
          'tagged-target connect-or-create at create',
        );
        // hasOne connect-or-create (single create object) on the update path.
        const nova = await client.user.findOne({
          where: { email: 'nova@example.com' },
          select: { id: true },
        });
        const grown = await one(() =>
          client.user.update({
            where: { id: nova.id },
            data: {
              Profile: {
                connect: { where: { id: 999999 }, create: { age: 44 } },
              },
            },
            include: { Profile: { select: { age: true } } },
          })
        );
        assertSame(
          grown.Profile,
          { age: 44 },
          'hasOne connect-or-create fell back to create',
        );

        // Disconnecting a NOT NULL FK is the database's honest error, in
        // cosmo's words (specs/errors.md).
        await assertThrows(
          () =>
            client.user.update({
              where: { id: 1 },
              data: { Articles: { disconnect: {} } },
            }),
          'article.userId must not be null',
          'NOT NULL disconnect',
        );
      });

      await t.step(
        'fresh connection: arrays on the first statement',
        async () => {
          // Array params render as literal text (where.ts#arrayLiteral): the
          // driver's sql.array serializer needs the per-connection type fetch,
          // which a connection's first statement races. Regression for the
          // fresh-connection failure found in the Node smoke.
          const fresh = postgres(url, { max: 1 });
          const freshClient: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: fresh,
            metadata,
            defaultLang: 'en',
            custom: custom as Loose,
          });
          const first = await freshClient.user.create({
            data: {
              name: 'Fresh',
              email: 'fresh@example.com',
              tags: ['first', 'statement'],
              scores: [1, 2],
              settings: {},
            },
            select: { tags: true, scores: true },
          });
          assertSame(
            first,
            { tags: ['first', 'statement'], scores: [1, 2] },
            'array literal on a cold connection',
          );
          await fresh.end();
          // NULL elements render as unquoted NULL in the literal; since fork
          // 3.7.2 they also decode back as null (the parser used to hand the
          // token to the element parser: NaN / 'NULL').
          await client.user.update({
            where: { email: 'fresh@example.com' },
            data: { scores: [3, null] as Loose },
            select: { id: true },
          });
          const [written] = await client.$execute`
          select scores[1] as first, scores[2] is null as second_null
          from users where email = 'fresh@example.com'`;
          assertSame(
            written,
            { first: 3, second_null: true },
            'NULL array element literal',
          );
          const decoded = await client.user.findOne({
            where: { email: 'fresh@example.com' },
            select: { scores: true },
          });
          assertSame(
            decoded,
            { scores: [3, null] },
            'NULL array element decodes as null',
          );
          // Uint8Array elements in an in-list render as hex literals.
          const byBytes = await client.payment.findMany({
            where: { receipt: { in: [Uint8Array.from([9, 9])] } },
            select: { id: true },
          });
          assertSame(
            byBytes,
            [{ id: '00000000-0000-0000-0000-00000000aa01' }],
            'bytea in-list',
          );
        },
      );

      await t.step('lazy dispatch: construction never executes', async () => {
        const before = statements;
        client.user.update({ where: { id: 1 }, data: { name: 'never' } });
        client.user.findMany({});
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert(
          statements === before,
          'un-awaited QueryPromises dispatched nothing',
        );
        assertSame(
          await client.user.findOne({
            where: { id: 1 },
            select: { name: true },
          }),
          { name: 'Alice' },
          'the update above never ran',
        );
      });

      await sql.end();
      rmSync(dir, { recursive: true });
    },
  );
});

// A unique constraint the artifact records and the database has dropped:
// the singular verbs' `UniqueWhere` then addresses several rows. The
// statement's own cardinality guard keeps the write to one row or none, and
// the executor names the stale unique (specs/mutations.md "Singular
// cardinality").
test('mutations: a unique the database no longer holds', async (t) => {
  await withDatabase(
    'mutation_stale_unique',
    `CREATE TABLE authors (
       id serial PRIMARY KEY,
       email text NOT NULL UNIQUE,
       name text NOT NULL
     );
     INSERT INTO authors (email, name) VALUES ('ann@x', 'ann');`,
    async (url) => {
      const dir = makeProjectDir();
      const admin = postgres(url, { prepare: false });
      const flags = [
        '--url',
        url,
        '--base',
        join(dir, 'models.base.ts'),
        '--entry',
        join(dir, 'models.ts'),
        '--import',
        importSourceFor(dir),
      ];
      const metadataPath = join(dir, 'cosmo.metadata.ts');
      const pulled = await runCli(['pull', ...flags]);
      assert(pulled.code === 0, `pull: ${pulled.err}`);
      const generated = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
      ]);
      assert(generated.code === 0, `generate: ${generated.err}`);
      const metadata = (await import(`file://${metadataPath}`)).metadata;
      const sql = postgres(url, { max: 1 });
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
      }) as Loose;
      const names = async () => {
        const rows = await admin<{ name: string }[]>`
          select name from authors order by id
        `;
        return rows.map((row) => row.name);
      };
      try {
        // The artifact still says email is unique; the database stops
        // saying so, and three rows carry the same one.
        await admin`alter table authors drop constraint authors_email_key`;
        await admin`
          insert into authors (email, name) values ('ann@x', 'b'), ('ann@x', 'c')
        `;

        await t.step('update writes nothing and names the unique', async () => {
          await assertThrows(
            () =>
              client.author.update({
                where: { email: 'ann@x' },
                data: { name: 'renamed' },
              }),
            'addressed 3 rows through `email`',
            'the stale unique is named',
          );
          assertSame(
            await names(),
            ['ann', 'b', 'c'],
            'no row was renamed',
          );
        });

        await t.step('delete writes nothing either', async () => {
          await assertThrows(
            () => client.author.delete({ where: { email: 'ann@x' } }),
            'nothing was written',
            'the message says so',
          );
          assertSame(await names(), ['ann', 'b', 'c'], 'no row was deleted');
        });

        await t.step("upsert's update branch is guarded too", async () => {
          await assertThrows(
            () =>
              client.author.upsert({
                where: { email: 'ann@x' },
                create: { email: 'ann@x', name: 'created' },
                update: { name: 'upserted' },
              }),
            'which the metadata artifact records as unique',
            'the hint names the artifact',
          );
          assertSame(
            await names(),
            ['ann', 'b', 'c'],
            'neither branch wrote a row',
          );
        });

        await t.step('the error carries the re-generate hint', async () => {
          let message = '';
          try {
            await client.author.delete({ where: { email: 'ann@x' } });
          } catch (error) {
            message = (error as Error).message;
          }
          assertContains(message, 'cosmo: author.delete addressed 3 rows');
          assertContains(message, 'cosmo pull');
          assertContains(message, 'cosmo generate');
        });

        await t.step(
          'a selector that still identifies one row is unaffected',
          async () => {
            const one = await client.author.update({
              where: { id: 1 },
              data: { name: 'by-pk' },
            });
            assert(one.name === 'by-pk', 'the primary key addresses one row');
            assertSame(await names(), ['by-pk', 'b', 'c'], 'and only that one');
            // The guard is about cardinality, not about the constraint: once
            // the duplicates are gone the same stale unique addresses one row
            // and writes it.
            await admin`delete from authors where name in ('b', 'c')`;
            const back = await client.author.update({
              where: { email: 'ann@x' },
              data: { name: 'by-email' },
            });
            assert(back.name === 'by-email', 'the dropped unique still writes');
            assertSame(await names(), ['by-email'], 'exactly one row moved');
          },
        );

        await t.step(
          'a miss is still NotFoundError, not the drift error',
          async () => {
            await assertThrows(
              () => client.author.delete({ where: { email: 'nobody@x' } }),
              'matched no row',
              'a plain miss keeps its own message',
            );
          },
        );
      } finally {
        await client.$disconnect();
        await sql.end();
        await admin.end();
        rmSync(dir, { recursive: true });
      }
    },
  );
});
