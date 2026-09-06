// specs/observability.md: the query hook (one event per cosmo statement —
// reads, mutations, a failing statement with its mapped error, a stream's
// row statements, a live refresh), `toSQL()` (text and parameters equal to
// what the driver then executes; describing dispatches nothing) and
// `$metrics()` (statement, cache and live counters after known sequences).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, UniqueViolationError } from '../../src/mod.ts';
import type { QueryEvent } from '../../src/mod.ts';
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
