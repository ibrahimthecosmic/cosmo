// specs/observability.md: the query hook (one event per cosmo statement —
// reads, mutations, a failing statement with its mapped error, a stream's
// row statements, a live refresh), `toSQL()` (text and parameters equal to
// what the driver then executes; describing dispatches nothing) and
// `$metrics()` (statement, cache and live counters after known sequences).
import { test } from '../runtime.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { rmSync } from 'node:fs';
import process from 'node:process';
import postgres from 'postgres';
import {
  CosmoError,
  createClient,
  ForeignKeyError,
  SchemaDriftError,
  UniqueViolationError,
} from '../../src/mod.ts';
import type { QueryEvent } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const CUSTOM = {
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

/** Poll `predicate` on the client's metrics until it holds. */
async function until(
  client: Loose,
  predicate: (m: Loose) => boolean,
  label: string,
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate(client.$metrics())) return;
    await sleep(25);
  }
  throw new Error(
    `${label}: timed out; metrics ${JSON.stringify(client.$metrics())}`,
  );
}

test('observability: query hook, toSQL, $metrics', async (t) => {
  await withDatabase(
    'observability',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
        url,
      );
      const admin = postgres(url, { prepare: false });
      const wire: { text: string; params: unknown[] }[] = [];
      const sql = postgres(url, {
        max: 1,
        publications: 'cosmo',
        debug: (_id: number, text: string, params: unknown[]) => {
          wire.push({ text, params });
        },
      });
      const events: QueryEvent[] = [];
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
        subscribe: { throttle: 40 },
        onQuery: (event) => void events.push(event),
      });
      await client.user.count(); // warm the connection (catalog fetch)
      events.length = 0;
      wire.length = 0;
      const last = () => events[events.length - 1];

      await t.step('hook: reads and mutations', async () => {
        const users = await client.user.findMany({ where: { id: { lte: 2 } } });
        assertSame(events.length, 1, 'one event');
        const read = last();
        assertSame(
          [read.model, read.verb, read.live, read.rows, read.error],
          ['user', 'findMany', false, users.length, undefined],
          'read event',
        );
        assert(read.durationMs >= 0, 'duration');
        assertSame(
          read.sql,
          wire[wire.length - 1].text,
          'text is the wire text',
        );
        // The driver's debug hook sees serialized parameters.
        assertSame(
          read.params.map(String),
          wire[wire.length - 1].params.map(String),
          'params too',
        );
        await client.label.create({ data: { name: 'hooked' } });
        assertSame([last().verb, last().rows], ['create', 1], 'mutation event');
        await client.label.updateMany({
          where: { name: 'hooked' },
          data: { name: 'hooked2' },
        });
        assertSame(last().verb, 'updateMany', 'bulk verb');
        await client.trendingArticle.$refresh();
        assertSame([last().verb, last().rows], ['$refresh', 0], 'refresh');
        await client.article.$translations({ where: { id: 1 } });
        assertSame(last().verb, '$translations', 'i18n verb');
      });

      await t.step(
        'hook: a failing statement reports the mapped error',
        async () => {
          let caught: unknown;
          try {
            await client.label.create({ data: { name: 'hooked2' } });
          } catch (error) {
            caught = error;
          }
          const failed = last();
          assertSame(failed.rows, undefined, 'no rows');
          assert(failed.error instanceof UniqueViolationError, 'mapped class');
          assert(failed.error === caught, 'the very error the caller received');
        },
      );

      await t.step(
        'B239: a label rides the statement as a comment and the event as label',
        async () => {
          // 2 and 3: a 1 is a shape class of its own (cache.ts#markerOf).
          await client.user.findMany({ where: { id: 3 } });
          const plain = last();
          assertSame(plain.label, undefined, 'unlabelled');
          const compiles = client.$metrics().cache?.compiles;
          await client.user.findMany({ where: { id: 2 }, label: 'users.byId' });
          const labelled = last();
          assertSame(labelled.label, 'users.byId', 'the event carries it');
          assertSame(
            labelled.sql,
            `/* users.byId */ ${plain.sql}`,
            'a leading comment on the same statement',
          );
          assertSame(
            wire[wire.length - 1].text,
            labelled.sql,
            'what the server sees',
          );
          assertSame(
            client.$metrics().cache?.compiles,
            compiles,
            'the label is not part of the shape',
          );
          await client.label.count({ label: 'labels.count' });
          assert(
            last().sql.startsWith('/* labels.count */ select count(*)'),
            `count: ${last().sql}`,
          );
          await client.label.create({
            data: { name: 'labelled' },
            label: 'labels.create',
          });
          assertSame(last().label, 'labels.create', 'a mutation');
          await client.label.deleteMany({
            where: { name: 'labelled' },
            label: 'labels.purge',
          });
          assertSame(last().label, 'labels.purge', 'a bulk verb');
          // The cache-off path labels the tagged fragment.
          const uncached: Loose = createClient({
            cache: { statements: false },
            connection: sql,
            metadata,
            defaultLang: 'en',
            custom: CUSTOM as Loose,
            onQuery: (event: QueryEvent) => void events.push(event),
          });
          await uncached.user.findMany({ where: { id: 1 }, label: 'nocache' });
          assert(
            last().sql.startsWith('/* nocache */ select') &&
              last().label === 'nocache',
            `uncached: ${last().sql}`,
          );
          await uncached.$disconnect();
          // It rides in a comment, so nothing that could end one gets in.
          for (
            const bad of [
              '*/ drop table users; --',
              '',
              'x'.repeat(129),
              'tab\t',
            ]
          ) {
            let message = '';
            try {
              await client.user.findMany({ label: bad });
            } catch (error) {
              message = (error as Error).message;
            }
            assert(
              message.includes(
                '`label` must be 1–128 printable ASCII characters without `*`',
              ),
              `refused ${JSON.stringify(bad)}: ${message}`,
            );
          }
        },
      );

      await t.step(
        'B239: a pool cosmo opens names itself cosmo, below the URL and PGAPPNAME',
        async () => {
          const nameOf = async (connection: string) => {
            const named: Loose = createClient({
              connection,
              metadata,
              custom: CUSTOM as Loose,
            });
            try {
              const [row] = await named.$execute`
                select current_setting('application_name') as name`;
              return row.name;
            } finally {
              await named.$disconnect();
            }
          };
          assertSame(await nameOf(url), 'cosmo', 'the default');
          assertSame(
            await nameOf(`${url}?application_name=api-web`),
            'api-web',
            'the URL wins',
          );
          const before = process.env.PGAPPNAME;
          process.env.PGAPPNAME = 'from-env';
          try {
            assertSame(await nameOf(url), 'from-env', 'PGAPPNAME wins');
          } finally {
            if (before === undefined) delete process.env.PGAPPNAME;
            else process.env.PGAPPNAME = before;
          }
        },
      );

      await t.step('hook: stream row statements', async () => {
        events.length = 0;
        const stream = client.label.updateMany({
          where: { name: 'hooked2' },
          data: { name: 'streamed' },
          stream: true,
        });
        await new Promise<void>((resolve) => stream.on('finish', resolve));
        assertSame(
          events.map((event) => event.verb),
          ['findMany', 'updateMany'],
          'matched-keys read, then one row statement',
        );
      });

      await t.step('hook exceptions propagate to the caller', async () => {
        const loud: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          onQuery: () => {
            throw new Error('hook broke');
          },
        });
        let caught: unknown;
        try {
          await loud.label.count();
        } catch (error) {
          caught = error;
        }
        assertSame((caught as Error).message, 'hook broke', 'propagated');
        await loud.$disconnect();
      });

      await t.step('toSQL: the wire statement, without dispatch', async () => {
        wire.length = 0;
        const query = client.user.findMany({
          where: { id: 1 },
          select: { id: true, email: true },
        });
        const compiled = query.toSQL();
        assert(compiled.text.startsWith('select'), 'text');
        assertSame(compiled.params, [1], 'params');
        assertSame(wire.length, 0, 'nothing dispatched');
        await query;
        assertSame(wire.length, 1, 'dispatched once');
        assertSame(wire[0].text, compiled.text, 'same text');
        assertSame(
          wire[0].params.map(String),
          compiled.params.map(String),
          'p',
        );
        // Mutations describe too — and describing is not executing.
        const before = await client.label.count();
        const create = client.label.create({ data: { name: 'never' } });
        assert(create.toSQL().text.includes('insert'), 'mutation text');
        assertSame(await client.label.count(), before, 'not executed');
        // Every lazy query has it.
        for (
          const q of [
            client.user.findOne({ where: { id: 1 } }),
            client.user.count(),
            client.user.aggregate({ _count: true }),
            client.user.groupBy({ by: ['id'], _count: true }),
            client.label.updateMany({
              where: { name: 'x' },
              data: { name: 'y' },
            }),
            client.label.deleteMany({ where: { name: 'x' } }),
            client.article.restore({ where: { id: 2 } }),
            client.article.$translations({ where: { id: 1 } }),
            client.article.$deleteTranslation({ where: { id: 1 }, lang: 'bn' }),
          ]
        ) {
          assert(typeof q.toSQL().text === 'string', 'describes');
        }
        // A cache-off client renders the tagged fragment instead.
        const uncached: Loose = createClient({
          cache: { statements: false },
          connection: sql,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
        });
        const plain = uncached.user.findMany({ where: { id: 1 } }).toSQL();
        assert(plain.text.startsWith('select'), 'renders the fragment');
        assertSame(plain.params, [1], 'params');
        assertSame(uncached.$metrics().cache, null, 'cache off → null');
        await uncached.$disconnect();
      });

      await t.step('$metrics: statements and cache', async () => {
        const before = client.$metrics().statements.count;
        await client.label.count();
        await client.label.count();
        const m = client.$metrics();
        assertSame(m.statements.count, before + 2, 'statements counted');
        assert(m.statements.errors >= 1, 'errors counted');
        assert(m.statements.totalMs > 0, 'time accumulated');
        assert(m.cache !== null && m.cache.hits > 0, 'cache stats');
        assertSame(m.live.subscriptions, 0, 'no live queries yet');
        assertSame(m.live.lagMs, null, 'no transaction consumed');
        const again = client.$metrics();
        again.statements.count = -1;
        assert(client.$metrics().statements.count !== -1, 'snapshot copy');
      });

      await t.step('$metrics: live counters', async () => {
        const setup = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--metadata',
          metadataPath,
        ]);
        assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
        events.length = 0;
        const first = client.label.findMany({
          orderBy: { id: 'asc' },
          subscribe: true,
        });
        const second = client.label.findMany({
          orderBy: { id: 'asc' },
          subscribe: true,
        });
        const firstData = new Promise<void>((resolve) =>
          first.on('data', () => resolve())
        );
        const secondData = new Promise<void>((resolve) =>
          second.on('data', () => resolve())
        );
        await Promise.all([firstData, secondData]);
        const live = events.filter((event) => event.live);
        assert(live.length >= 1, 'live refresh events');
        assertSame(
          [live[0].model, live[0].verb],
          ['label', 'findMany'],
          'verb',
        );
        assertSame(client.$metrics().live.subscriptions, 2, 'registered');
        // The twin subscribed while the first's initial statement was in
        // flight and joined it: one refresh, one ride
        // (specs/subscription-index.md "Late joiners").
        const initial = client.$metrics().live;
        assertSame(
          [initial.refreshes, initial.rides],
          [1, 1],
          'initial run shared',
        );

        // The transport comes up after the initial answers; a temporary slot
        // starts at the current WAL position, so wait for it to stream before
        // writing anything it must see.
        for (let i = 0; i < 400; i++) {
          const streaming = await admin`
            select 1 from pg_replication_slots s
            join pg_stat_replication r on r.pid = s.active_pid
            where s.database = current_database() and r.state = 'streaming'
          `;
          if (streaming.length > 0) break;
          await sleep(25);
        }
        // A committed write elsewhere: consumed, matched, marked, refreshed
        // as one shared execution — the twin rides.
        await admin`insert into labels (name) values ('via-admin')`;
        await until(
          client,
          (m) =>
            m.live.transactions >= 1 && m.live.changes >= 1 &&
            m.live.marks >= 2 && m.live.refreshes >= 2 && m.live.rides >= 2 &&
            m.live.lagMs !== null,
          'wire counters',
        );
        assert(client.$metrics().live.lagMs >= 0, 'lag is a duration');
        // An update that changes nothing the payload shows: a refresh whose
        // emit is suppressed.
        await admin`update labels set name = name where name = 'via-admin'`;
        await until(client, (m) => m.live.suppressed >= 1, 'suppression');
        first.destroy();
        second.destroy();
        assertSame(client.$metrics().live.subscriptions, 0, 'deregistered');
        // A live query's statements carry the subscription's label (B239).
        const feed = client.label.findMany({
          subscribe: true,
          label: 'labels.feed',
        });
        await new Promise((resolve) => feed.on('data', resolve));
        feed.destroy();
        const refresh = events.findLast((event) => event.live);
        assertSame(refresh?.label, 'labels.feed', 'a live refresh');
      });

      await client.$disconnect();
      const final = client.$metrics();
      assertSame(final.live.subscriptions, 0, 'a final scrape still works');
      await sql.end();
      await admin.end();
      rmSync(dir, { recursive: true });
    },
  );
});

test("observability: live work runs in the client's async context, listeners in the subscriber's (B292)", async () => {
  await withDatabase(
    'observability_context',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
        url,
      );
      const setup = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--metadata',
        metadataPath,
      ]);
      assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
      // What OpenTelemetry's context manager, request loggers and "current
      // tenant" helpers read: one store per request.
      const request = new AsyncLocalStorage<string>();
      const seen: string[] = [];
      const admin = postgres(url, { prepare: false });
      const sql = postgres(url, { max: 1, publications: 'cosmo' });
      const client: Loose = request.run('boot', () =>
        createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          subscribe: { throttle: 20 },
          onQuery: (event) => {
            if (event.live) {
              seen.push(`refresh ${event.model} in ${request.getStore()}`);
            }
          },
        }));
      const subs: Loose[] = [];
      try {
        for (
          const [user, model] of [
            ['userA', 'label'],
            ['userB', 'topic'],
            ['userC', 'counter'],
          ]
        ) {
          await request.run(user, async () => {
            const sub = client[model].findMany({ subscribe: true });
            await new Promise((resolve) => sub.once('data', resolve));
            sub.on(
              'data',
              () => seen.push(`data ${model} in ${request.getStore()}`),
            );
            subs.push(sub);
          });
        }
        await untilStreaming(admin);
        seen.length = 0;
        await admin`insert into topics (name) values ('t-b292')`;
        await admin`insert into counters default values`;
        await admin`insert into labels (name) values ('l-b292')`;
        // Under load a write can be refreshed twice (its mark and the
        // stream's own change); the context of each event is the property,
        // not the count, so the set is compared.
        for (let i = 0; i < 400 && new Set(seen).size < 6; i++) {
          await sleep(25);
        }
        assertSame(
          [...new Set(seen)].sort(),
          [
            'data counter in userC',
            'data label in userA',
            'data topic in userB',
            'refresh counter in boot',
            'refresh label in boot',
            'refresh topic in boot',
          ],
          "every refresh in the client's context, every listener in its own",
        );
        // A refresh this client's own write causes is the client's too, and
        // the writer's request keeps its context through the write.
        seen.length = 0;
        await request.run('writer', async () => {
          await client.label.create({ data: { name: 'l-b292-2' } });
          seen.push(`after the write in ${request.getStore()}`);
        });
        for (let i = 0; i < 400 && seen.length < 3; i++) await sleep(25);
        assertSame(
          [...seen].sort(),
          [
            'after the write in writer',
            'data label in userA',
            'refresh label in boot',
          ],
          'a self-write',
        );
      } finally {
        for (const sub of subs) sub.destroy();
        await client.$disconnect();
        await sql.end();
        await admin.end();
        rmSync(dir, { recursive: true });
      }
    },
  );
});

test('observability: time on the connection, the wait, the pool, failed transactions, $raw columns', async (t) => {
  await withDatabase(
    'observability_pool',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const events: QueryEvent[] = [];
      // A pool of one, the caller's (whose own gauges `$metrics().pool`
      // reports): every concurrent statement waits for it.
      const pool = postgres(url, { max: 1 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: pool,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
        onQuery: (event) => void events.push(event),
      });
      await client.label.count(); // warm the connection (catalog fetch)
      const slow = (ms: number, signal?: AbortSignal) =>
        client.label.$raw(
          (s: Loose) => s`select labels.* from labels, pg_sleep(${ms / 1000})`,
          signal === undefined ? {} : { signal },
        );

      await t.step(
        'B181: durationMs is time on the connection, queuedMs the wait',
        async () => {
          events.length = 0;
          const before = client.$metrics().statements;
          // Pipelined onto the one connection: each starts when the one
          // ahead of it completes.
          await Promise.all([slow(200), slow(200), slow(200)]);
          assertSame(events.length, 3, 'three events');
          // The first is described before it runs; the third, its text
          // described by then, pipelines behind the second. A pipelined
          // start is the client reading the one ahead's ReadyForQuery, a
          // little after the server began it, so event-loop lag there moves
          // time from durationMs into queuedMs (B207).
          // Their sum covers the server's 200 ms, and durationMs stays far
          // below the ~400 ms and ~600 ms a wait-inclusive time would show.
          for (const event of events) {
            assert(
              event.durationMs + event.queuedMs >= 190,
              `dispatch to settle covers the sleep: ${event.durationMs} + ${event.queuedMs}`,
            );
            assert(
              event.durationMs >= 100 && event.durationMs < 400,
              `on the connection ~200 ms: ${event.durationMs}`,
            );
          }
          const waits = events.map((event) => event.queuedMs).sort((a, b) =>
            a - b
          );
          assert(waits[0] < 100, `the first waited for nothing: ${waits}`);
          assert(waits[2] >= 380, `the third waited for two: ${waits}`);
          const after = client.$metrics().statements;
          assert(
            after.queuedMs - before.queuedMs >= 570,
            `statements.queuedMs sums the waits: ${after.queuedMs}`,
          );
          assert(
            after.totalMs - before.totalMs < 1100,
            `totalMs no longer counts them: ${after.totalMs}`,
          );
        },
      );

      await t.step(
        'B181: $metrics().pool, and a statement aborted before it started',
        async () => {
          const idle = client.$metrics().pool;
          assertSame(
            idle,
            { max: 1, open: 1, busy: 0, idle: 1, waiting: 0 },
            'idle pool',
          );
          events.length = 0;
          // Dispatched by its `then`: a query promise is lazy.
          const hold = slow(300).then(() => undefined);
          const controller = new AbortController();
          // A statement with a signal waits in the pool queue, off the busy
          // connection's pipeline.
          const queued = slow(0, controller.signal).then(
            () => undefined,
            (error: unknown) => error,
          );
          await sleep(100);
          assertSame(
            client.$metrics().pool,
            { max: 1, open: 1, busy: 1, idle: 0, waiting: 1 },
            'busy pool, one waiting',
          );
          controller.abort(new Error('gave up'));
          assertSame(
            ((await queued) as Error).message,
            'gave up',
            'the abort reason',
          );
          await hold;
          const aborted = events.find((event) => event.error !== undefined)!;
          assertSame(aborted.durationMs, 0, 'never on the connection');
          assert(
            aborted.queuedMs >= 90,
            `all of it waiting: ${aborted.queuedMs}`,
          );
        },
      );

      await t.step(
        'B182: transactions that did not commit, and COMMIT errors',
        async () => {
          const admin = postgres(url, { prepare: false, max: 1 });
          await admin.unsafe(
            'ALTER TABLE comments ALTER CONSTRAINT comments_article_id_fkey DEFERRABLE INITIALLY DEFERRED',
          );
          await admin.end();
          const dangling = () =>
            client.comment.create({
              data: { userId: 1, articleId: 999999, content: 'dangling' },
            });
          const before = client.$metrics();
          events.length = 0;
          const failures: unknown[] = [];
          const settle = (promise: Promise<unknown>) =>
            promise.then(() => undefined, (error) => failures.push(error));
          // A deferred FK fails at COMMIT, in all three forms.
          await settle(client.$transaction(async (tx: Loose) => {
            await tx.comment.create({
              data: { userId: 1, articleId: 999999, content: 'dangling' },
            });
          }));
          await settle(client.$transaction([dangling()]));
          const manual = await client.$transaction();
          await manual.comment.create({
            data: { userId: 1, articleId: 999999, content: 'dangling' },
          });
          await settle(manual.$commit());
          assertSame(failures.length, 3, 'three failed commits');
          for (const error of failures) {
            assert(error instanceof ForeignKeyError, 'the mapped error');
          }
          // The statement events saw only the inserts, each successful.
          assert(
            events.every((event) => event.error === undefined),
            'no statement failed',
          );
          // A body that throws, and a manual rollback: failed, no COMMIT.
          await settle(client.$transaction(() => {
            throw new Error('changed my mind');
          }));
          const other = await client.$transaction();
          await other.$rollback();
          await client.$transaction(async (tx: Loose) => {
            await tx.label.count();
          });
          const after = client.$metrics().transactions;
          assertSame(
            [
              after.count - before.transactions.count,
              after.failed - before.transactions.failed,
              after.commitErrors - before.transactions.commitErrors,
            ],
            [6, 5, 3],
            'counted',
          );
        },
      );

      await t.step(
        'B183: a $raw source missing a projected column is no drift',
        async () => {
          let caught: unknown;
          try {
            await client.label.$raw((s: Loose) => s`select id from labels`);
          } catch (error) {
            caught = error;
          }
          assert(caught instanceof CosmoError, 'a CosmoError');
          assert(!(caught instanceof SchemaDriftError), 'not drift');
          assertSame(
            (caught as Error).message,
            'cosmo: label.$raw: the source yields no column "name", which the query reads — select it (or select *), or narrow the query with select; if the table itself lost the column, that is drift ($verify() tells)',
            'message',
          );
          // Streamed, the same.
          let streamed: unknown;
          try {
            for await (
              const _row of client.label.$raw(
                (s: Loose) => s`select id from labels`,
                { stream: true },
              )
            ) {
              // unreachable
            }
          } catch (error) {
            streamed = error;
          }
          assertSame(
            (streamed as Error).message,
            (caught as Error).message,
            'streamed',
          );
          // Narrowed, it reads.
          const narrowed = await client.label.$raw(
            (s: Loose) => s`select id from labels`,
            { select: { id: true } },
          );
          assert(narrowed.length > 0, 'narrowed rows');
          // A missing column inside the source is still drift's to call.
          let inside: unknown;
          try {
            await client.label.$raw((s: Loose) => s`select nosuch from labels`);
          } catch (error) {
            inside = error;
          }
          assert(inside instanceof SchemaDriftError, 'inside the source');
        },
      );

      await client.$disconnect();
      await pool.end();
      rmSync(dir, { recursive: true });
    },
  );
});
