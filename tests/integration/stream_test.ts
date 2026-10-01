// Streaming reads e2e (specs/streaming-reads.md): `findMany({ stream })` walks
// the array form's statement through the driver's cursor — chunking, decoded
// rows with includes and Custom resolvers, early exit releasing the
// connection, one hook event and one statements count per walk, mapped
// errors, toSQL parity with the array form, the transaction callback form,
// batch-form rejection, and the runtime guards for what the type layer
// never-blocks.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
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

async function collect(stream: AsyncIterable<Loose>): Promise<Loose[]> {
  const out: Loose[] = [];
  for await (const row of stream) out.push(row);
  return out;
}

test('streaming reads: findMany({ stream })', async (t) => {
  await withDatabase(
    'stream',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      let resolverCalls = 0;
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: Loose[]) => {
                resolverCalls++;
                return rows.map((row) => row.id * 10);
              },
            },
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
      const events: Loose[] = [];
      // One connection: an unreleased cursor would block the next query.
      const sql = postgres(url, { max: 1 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        onQuery: (event: Loose) => void events.push(event),
      } as never);
      // No hook: the accounting branch without one.
      const quiet: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
      } as never);

      try {
        // The seed has two users; a stream wants more rows than one chunk.
        await client.user.createMany({
          data: [1, 2, 3, 4].map((n) => ({
            name: `Streamer ${n}`,
            email: `streamer${n}@example.com`,
            tags: [],
            settings: {},
          })),
        });

        await t.step('rows arrive decoded, in order, in chunks', async () => {
          const array = await client.user.findMany({
            orderBy: { id: 'asc' },
            select: { id: true, name: true, createdAt: true },
          });
          assert(array.length === 6, `seed has ${array.length} users`);
          for (const chunk of [1, 2, 1000]) {
            const streamed = await collect(
              client.user.findMany({
                orderBy: { id: 'asc' },
                select: { id: true, name: true, createdAt: true },
                stream: { chunk },
              }),
            );
            assertSame(
              streamed,
              array,
              `chunk ${chunk} matches the array form`,
            );
            assert(
              streamed[0].createdAt instanceof Date,
              'decoded through the plan',
            );
          }
          const plain = await collect(
            client.user.findMany({ stream: true, orderBy: { id: 'asc' } }),
          );
          assertSame(plain.length, array.length, 'stream: true default chunk');
        });

        await t.step(
          'includes, translated columns and Custom resolvers per chunk',
          async () => {
            resolverCalls = 0;
            const rows = await collect(
              client.user.findMany({
                where: { Articles: { some: {} } },
                orderBy: { id: 'asc' },
                select: {
                  id: true,
                  totalFBFriends: true,
                  Articles: {
                    select: { slug: true, title: true },
                    orderBy: { slug: 'asc' },
                  },
                },
                stream: { chunk: 1 },
              }),
            );
            assert(rows.length >= 1, 'authors streamed');
            assert(
              rows.length === resolverCalls,
              'resolver ran once per chunk',
            );
            assertSame(rows[0].totalFBFriends, rows[0].id * 10, 'resolved');
            assert(
              typeof rows[0].Articles[0].title === 'string',
              'translated column through the lateral',
            );
            const empty = await collect(
              client.user.findMany({ where: { id: -1 }, stream: true }),
            );
            assertSame(empty, [], 'empty result');
          },
        );

        await t.step(
          'early exit closes the cursor and frees the connection',
          async () => {
            let seen = 0;
            for await (
              const _row of client.user.findMany({
                orderBy: { id: 'asc' },
                stream: { chunk: 1 },
              })
            ) {
              seen++;
              if (seen === 2) break;
            }
            assertSame(seen, 2, 'stopped after two rows');
            // The single pooled connection is usable again right away.
            const count = await client.user.count();
            assert(count >= 3, 'connection released');
            // A throw inside the loop body closes the cursor the same way.
            await assertThrows(
              async () => {
                for await (
                  const _row of client.user.findMany({ stream: true })
                ) {
                  throw new Error('consumer failed');
                }
              },
              'consumer failed',
              'body error propagates',
            );
            assertSame(
              await client.user.count(),
              count,
              'released after throw',
            );
          },
        );

        await t.step(
          'one hook event and one statements count per walk',
          async () => {
            events.length = 0;
            const before = client.$metrics().statements;
            const rows = await collect(
              client.user.findMany({
                orderBy: { id: 'asc' },
                select: { id: true },
                stream: { chunk: 2 },
              }),
            );
            assertSame(events.length, 1, 'one event');
            assertSame(
              [events[0].model, events[0].verb, events[0].live, events[0].rows],
              ['user', 'findMany', false, rows.length],
              'event facts',
            );
            assert(
              events[0].sql.includes('from "public"."users"'),
              events[0].sql,
            );
            assertSame(events[0].error, undefined, 'no error');
            const after = client.$metrics().statements;
            assertSame(after.count - before.count, 1, 'counted once');
            assertSame(after.errors, before.errors, 'no error counted');
            assert(after.totalMs >= before.totalMs, 'time accrued');
            // Broken-out-of walks report the rows delivered so far.
            events.length = 0;
            for await (
              const _row of client.user.findMany({
                orderBy: { id: 'asc' },
                stream: { chunk: 1 },
              })
            ) break;
            assertSame(events.length, 1, 'event after break');
            assertSame(events[0].rows, 1, 'rows delivered before the break');
            // Without a hook the walk still counts.
            const quietBefore = quiet.$metrics().statements.count;
            await collect(quiet.user.findMany({ stream: true }));
            assertSame(
              quiet.$metrics().statements.count - quietBefore,
              1,
              'quiet count',
            );
          },
        );

        await t.step(
          'errors are mapped and reported; toSQL matches the array form',
          async () => {
            events.length = 0;
            const errorsBefore = client.$metrics().statements.errors;
            const failing = client.user.findMany({
              where: { $sql: (_col: Loose, s: Loose) => s`no_such_column = 1` },
              stream: true,
            });
            let caught: Loose;
            try {
              await collect(failing);
            } catch (error) {
              caught = error;
            }
            assert(caught !== undefined, 'the driver error surfaces');
            assert(/no_such_column/.test(caught.message), caught.message);
            assertSame(events.length, 1, 'failed walk reports once');
            assertSame(
              [events[0].rows, events[0].error === caught],
              [undefined, true],
              'failure event',
            );
            assertSame(
              client.$metrics().statements.errors - errorsBefore,
              1,
              'error counted',
            );
            const query = {
              where: { name: { startsWith: 'A' } },
              orderBy: { id: 'desc' },
              select: { id: true },
            };
            const streamed = client.user.findMany({ ...query, stream: true })
              .toSQL();
            const array = client.user.findMany(query).toSQL();
            assertSame(streamed, array, 'same statement, same parameters');
          },
        );

        await t.step(
          'transactions: callback form streams, batch form rejects',
          async () => {
            const inside = await client.$transaction(async (tx: Loose) => {
              await tx.user.create({
                data: {
                  email: 'streamer@example.com',
                  name: 'Streamer',
                  tags: [],
                  settings: {},
                },
              });
              const rows = await collect(
                tx.user.findMany({
                  where: { email: 'streamer@example.com' },
                  select: { name: true },
                  stream: true,
                }),
              );
              return rows;
            });
            assertSame(
              inside,
              [{ name: 'Streamer' }],
              "sees the transaction's write",
            );
            await assertThrows(
              () =>
                client.$transaction([client.user.findMany({ stream: true })]),
              'not-yet-dispatched cosmo queries and `$execute` statements only',
              'batch form',
            );
          },
        );

        await t.step('runtime guards for the never-blocked knobs', async () => {
          for (
            const knob of [false, 0, 'yes', { chunk: 0 }, { chunk: 1.5 }, {
              chunk: -3,
            }]
          ) {
            await assertThrows(
              () => collect(client.user.findMany({ stream: knob })),
              'takes true or { chunk: <positive integer> }',
              `knob ${JSON.stringify(knob)}`,
            );
          }
          for (
            const extra of [
              { subscribe: true },
              { page: 1 },
              { pageSize: 5 },
              { cursor: { id: 1 }, take: 2, orderBy: { id: 'asc' } },
              { take: 2 },
              { skip: 1 },
            ] as Rec[]
          ) {
            const key = Object.keys(extra)[0];
            await assertThrows(
              () => collect(client.user.findMany({ stream: true, ...extra })),
              `cannot be combined with \`${key}\``,
              `stream + ${key}`,
            );
          }
          // The default chunk applies to the bare object form too.
          const rows = await collect(
            client.user.findMany({ stream: {}, orderBy: { id: 'asc' } }),
          );
          assert(rows.length >= 3, 'stream: {} uses the default chunk');
        });

        // B95: a hand-written source walks the same cursor.
        await t.step('$raw streams its source like findMany', async () => {
          const source = (s: Loose) =>
            s`select * from users where email like ${'streamer%'}`;
          const query = {
            orderBy: { id: 'asc' },
            select: {
              id: true,
              createdAt: true,
              totalFBFriends: true,
              Articles: { select: { slug: true } },
            },
          };
          const array = await client.user.$raw(source, query);
          assert(array.length >= 4, `the streamers, got ${array.length}`);
          resolverCalls = 0;
          const stream = client.user.$raw(source, {
            ...query,
            stream: { chunk: 3 },
          });
          const streamed = await collect(stream);
          assertSame(streamed, array, 'the array form, row for row');
          assert(streamed[0].createdAt instanceof Date, 'decoded');
          assertSame(
            resolverCalls,
            Math.ceil(array.length / 3),
            'resolver ran once per chunk',
          );
          assertSame(
            stream.toSQL(),
            client.user.$raw(source, query).toSQL(),
            'toSQL is the array form',
          );
          events.length = 0;
          await collect(client.user.$raw(source, { stream: true }));
          assertSame(
            events.map((event: Loose) => event.verb),
            ['$raw'],
            'one hook event, under $raw',
          );
          await client.$transaction(async (tx: Loose) => {
            const inTx = await collect(
              tx.user.$raw(source, { ...query, stream: true }),
            );
            assertSame(inTx, array, 'on the transaction connection');
          });
          await assertThrows(
            () => collect(client.user.$raw(source, { stream: 'yes' })),
            '$raw: `stream` takes true or { chunk: <positive integer> }',
            'knob checked',
          );
          for (const key of ['page', 'pageSize']) {
            await assertThrows(
              () =>
                collect(
                  client.user.$raw(source, { stream: true, [key]: 1 }),
                ),
              `$raw: \`stream\` cannot be combined with \`${key}\``,
              `stream + ${key}`,
            );
          }
        });
      } finally {
        await sql.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

type Rec = Record<string, unknown>;
