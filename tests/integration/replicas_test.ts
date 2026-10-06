// specs/read-replicas.md e2e: `connection: { primary, replicas }` against a
// real server. The scratch database *is* a primary, which is exactly what
// makes the interesting half testable — reads route to the replica
// connection and return the same rows, while every LSN-gated live refresh
// finds no replay position there and falls back to the primary rather than
// emit rows older than the change that asked for them. Plus the paths that
// need no standby at all: mutations and transactions staying put, `$primary`,
// failover off a dead node, and what `$disconnect` ends.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { isConnectionError } from '../../src/client/replicas.ts';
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

/** A port nothing listens on — a replica whose host is down. */
const DEAD_URL = 'postgres://postgres:postgres@127.0.0.1:1/postgres';

/** The driver's own error code for a query on an ended pool. */
const failureCode = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(() => undefined, (error: Loose) => error.code as string);

test('read replicas: routing, failover, $primary and the LSN barrier', async (t) => {
  await withDatabase(
    'replicas',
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
      const events: QueryEvent[] = [];
      // Two "replicas" pointing at the same server: the routing, the
      // round-robin and the statements are all observable, and the node
      // reports no replay position — which is the case the barrier must
      // handle without ever serving stale rows.
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: { primary: url, replicas: [url, url] },
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
        subscribe: { throttle: 40, selfWrite: false },
        onQuery: (event) => void events.push(event),
      });
      const nodesOf = (verb: string) =>
        events.filter((e) => e.verb === verb).map((e) => e.replica);
      const reset = () => void (events.length = 0);
      await client.$primary.user.count(); // warm the primary's connection

      await t.step('reads round-robin across the replicas', async () => {
        reset();
        const direct = postgres(url, { prepare: false });
        const expected = await direct`select count(*)::int as n from labels`;
        await direct.end();

        const counts = [
          await client.label.count(),
          await client.label.count(),
          await client.label.count(),
        ];
        assertSame(
          counts,
          [expected[0].n, expected[0].n, expected[0].n],
          'a replica returns the same rows as the primary',
        );
        assertSame(nodesOf('count'), [0, 1, 0], 'round-robin, then wraps');
        const metrics = client.$metrics();
        assertSame(metrics.replicas.reads, 3, 'three replica reads');
        assertSame(
          metrics.replicas.nodes.map((n: Loose) => n.reads),
          [2, 1],
          'per node',
        );
        // One connection for the reads, and — beside the first — one for
        // the node's identity check (B301), which runs concurrently.
        assertSame(
          metrics.replicas.nodes.map((n: Loose) => [
            n.pool.max,
            n.pool.open >= 1 && n.pool.open <= 2,
          ]),
          [[10, true], [10, true]],
          'each node reports its own pool',
        );
      });

      await t.step('every read verb routes', async () => {
        reset();
        await client.user.findOne({ where: { id: 1 } });
        await client.user.findMany({ pageSize: 2 });
        await client.article.aggregate({ _count: { id: true } });
        await client.article.groupBy({
          by: ['userId'],
          _count: { id: true },
        });
        await client.label.$raw((s: Loose) =>
          s`select id, name from labels limit 1`
        );
        for await (const _row of client.label.findMany({ stream: true }));
        assert(
          events.length >= 6 && events.every((e) => e.replica !== null),
          `every read verb on a replica, got ${
            JSON.stringify(events.map((e) => [e.verb, e.replica]))
          }`,
        );
      });

      await t.step('writes and transactions stay on the primary', async () => {
        reset();
        await client.label.create({ data: { name: 'replica-e2e' } });
        await client.label.updateMany({
          where: { name: 'replica-e2e' },
          data: { name: 'replica-e2e-2' },
        });
        await client.$transaction(async (tx: Loose) => {
          // A read *inside* a transaction is on that scope's connection.
          await tx.label.count();
          await tx.label.create({ data: { name: 'replica-e2e-tx' } });
        });
        assert(
          events.every((e) => e.replica === null),
          `nothing left the primary, got ${
            JSON.stringify(events.map((e) => [e.verb, e.replica]))
          }`,
        );
        assert(
          events.some((e) => e.verb === 'count'),
          'including the transaction read',
        );
      });

      await t.step(
        '$primary reads the primary, for read-your-writes',
        async () => {
          reset();
          await client.label.create({ data: { name: 'own-write' } });
          const found = await client.$primary.label.findMany({
            where: { name: 'own-write' },
          });
          assertSame(found.length, 1, 'the write is there');
          assertSame(nodesOf('findMany'), [null], 'read on the primary');
        },
      );

      await t.step(
        'a live refresh falls back when no node can prove it replayed',
        async () => {
          reset();
          const seen: Loose[] = [];
          const sub = client.label.findMany({ subscribe: true });
          sub.on('data', (rows: Loose) => seen.push(rows));
          await new Promise<void>((resolve, reject) => {
            sub.on('data', () => resolve());
            sub.on('error', reject);
          });
          const admin = postgres(url, { prepare: false });
          await untilStreaming(admin);
          await admin.end();
          // The initial run is an explicit ask — no LSN behind it, so it is
          // on the primary by contract, not by fallback.
          assertSame(
            client.$metrics().replicas.lsnWaits,
            0,
            'the initial run never waits for a barrier',
          );
          reset();

          // A write from *another* connection: self-write is off, so this
          // reaches the subscription through replication and its mark
          // carries a commit LSN.
          const writer = postgres(url, { prepare: false });
          await writer`insert into labels (name) values ('via-replication')`;
          await writer.end();

          for (let i = 0; i < 200 && seen.length < 2; i++) await sleep(25);
          assert(seen.length >= 2, 'the subscription refreshed');
          const rows = (seen[seen.length - 1] as { data: Loose[] }).data;
          assert(
            rows.some((row: Loose) => row.name === 'via-replication'),
            'and the refresh saw the new row — never a stale result',
          );
          const after = client.$metrics().replicas;
          assert(after.lsnWaits > 0, 'the refresh had a barrier and waited');
          assert(
            after.lsnFallbacks > 0,
            'and fell back: this node reports no replay position',
          );
          assert(
            events.filter((e) => e.live).every((e) => e.replica === null),
            'so every live statement ran on the primary',
          );
          sub.destroy();
        },
      );

      await client.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    },
  );
});

test('read replicas: a node that is down fails over and is parked', async (t) => {
  await withDatabase(
    'replicas_down',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const events: QueryEvent[] = [];
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: {
          primary: url,
          // One healthy node and one whose host is refusing connections.
          replicas: [DEAD_URL, url],
          cooldown: 60_000,
        },
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
        subscribe: { selfWrite: false },
        onQuery: (event) => void events.push(event),
      });

      await t.step('the first read fails over to the primary', async () => {
        // Round-robin starts at node 0, which is the dead one.
        const count = await client.label.count();
        assert(count > 0, 'the read still returned rows');
        const metrics = client.$metrics().replicas;
        assertSame(metrics.failovers, 1, 'one failover');
        assertSame(
          metrics.nodes.map((n: Loose) => n.parked),
          [true, false],
          'the dead node is parked, the healthy one is not',
        );
        assertSame(
          events[events.length - 1].replica,
          null,
          'the retry ran on the primary',
        );
      });

      await t.step('later reads skip the parked node', async () => {
        events.length = 0;
        await client.label.count();
        await client.label.count();
        assertSame(
          events.map((e) => e.replica),
          [1, 1],
          'only the healthy node is picked',
        );
        assertSame(
          client.$metrics().replicas.failovers,
          1,
          'no second connect attempt on the parked node',
        );
      });

      await client.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    },
  );
});

test('read replicas: $disconnect ends cosmo’s pools and no others', async (t) => {
  await withDatabase(
    'replicas_lifecycle',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      // One replica cosmo builds from a URL, one the caller owns.
      const mine = postgres(url, { prepare: false });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: { primary: url, replicas: [url, mine] },
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
        subscribe: { selfWrite: false },
      });
      await client.label.count();
      await client.label.count();

      await client.$disconnect();

      await t.step('the pools cosmo opened are ended', async () => {
        assertSame(
          await failureCode(client.$primary.label.count()),
          'CONNECTION_ENDED',
          'the primary',
        );
      });

      await t.step('the caller’s instance is untouched', async () => {
        const rows = await mine`select 1 as ok`;
        assertSame(rows[0].ok, 1, 'still answering');
        await mine.end();
      });

      await t.step('$disconnect is idempotent', async () => {
        await client.$disconnect();
      });

      rmSync(dir, { recursive: true, force: true });
    },
  );
});

test('read replicas: no replicas ⇒ $primary is the client, metrics are null', async () => {
  await withDatabase(
    'replicas_absent',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const events: QueryEvent[] = [];
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        // The empty list is the same as no replicas at all.
        connection: { primary: url, replicas: [] },
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
        onQuery: (event) => void events.push(event),
      });
      await client.label.count();
      assertSame(events[0].replica, null, 'the primary served it');
      assertSame(
        client.$metrics().replicas,
        null,
        'and there is nothing to report',
      );
      assert(client.$primary === client, '$primary is the client itself');
      await client.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    },
  );
});

/** A stand-in standby: a real connection to the scratch database that answers
 * `pg_last_wal_replay_lsn()` like a node which has replayed everything. The
 * scratch server is a primary, and a replay position is the one property it
 * cannot have — the very property the barrier turns on. Everything else is the
 * real driver against the real database, so a refresh routed here runs the
 * real statement and returns real rows.
 *
 * `control.mode` rewrites what the *statements* (never the poll) do, so the
 * two ways a routed statement can fail are both deterministic:
 *
 * - `dead` sends them to an ended pool — the connection loss a down node
 *   raises, which fails over;
 * - `broken` sends a statement the server refuses (42P01) — an answer that
 *   would be the same on every node, so it must reach the caller instead.
 */
type NodeMode = 'ok' | 'dead' | 'broken';

function standby(
  live: Loose,
  ended: Loose,
  control: { mode: NodeMode; onPoll?: () => void },
): Loose {
  const REPLAYED = 'FFFFFFFF/FFFFFFFF';
  return new Proxy(live, {
    apply(target, thisArg, args: Loose[]) {
      const strings = args[0] as string[] | undefined;
      if (
        Array.isArray(strings) &&
        strings.join('').includes('pg_last_wal_replay_lsn')
      ) {
        control.onPoll?.();
        return Promise.resolve([{ lsn: REPLAYED }]);
      }
      return Reflect.apply(target as Loose, thisArg, args);
    },
    get(target, prop, receiver) {
      // Only the *dispatch* is rewritten. The compiler reaches for `unsafe`
      // too (identifiers, raw fragments); those calls carry no options
      // object, while the statement cache's dispatch always passes one.
      if (prop === 'unsafe' && control.mode !== 'ok') {
        return (text: string, values: Loose[], options: Loose) => {
          if (options === undefined) return live.unsafe(text, values);
          return control.mode === 'dead'
            ? ended.unsafe(text, values, options)
            : live.unsafe('select * from cosmo_no_such_table', [], options);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

test('read replicas: a live refresh runs on a node proven caught up', async (t) => {
  await withDatabase(
    'replicas_live',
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

      const nodeSql = postgres(url, { prepare: false });
      const deadSql = postgres(url, { prepare: false });
      await deadSql.end(); // every statement on it is CONNECTION_ENDED
      // A failure anywhere below still closes what the test opened: left
      // open, the clients and connections held `node --test`'s process past
      // a failure in CI, and hid its message (B281).
      const opened: (() => unknown)[] = [() => nodeSql.end()];
      try {
        const control: { mode: NodeMode } = { mode: 'ok' };
        const events: QueryEvent[] = [];
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: {
            primary: url,
            replicas: [standby(nodeSql, deadSql, control)],
            lsnTimeout: 500,
            lsnInterval: 5,
            // Re-admit at once: each step below wants the node pickable, and
            // the cooldown itself is covered by the down-node suite above.
            cooldown: 1,
          },
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          subscribe: { throttle: 20, selfWrite: false },
          onQuery: (event) => void events.push(event),
        });
        opened.push(() => client.$disconnect());
        const writer = postgres(url, { prepare: false });
        opened.push(() => writer.end());
        const liveOn = () => events.filter((e) => e.live).map((e) => e.replica);

        // Two identical live queries share one execution: the leader's
        // statement answers the rider too, so the barrier it waits on is the
        // strictest of the two (specs/read-replicas.md "Live refreshes").
        const seen: Loose[] = [];
        const first = client.label.findMany({
          orderBy: { id: 'asc' },
          subscribe: true,
        });
        const second = client.label.findMany({
          orderBy: { id: 'asc' },
          subscribe: true,
        });
        first.on('data', (payload: Loose) => seen.push(payload));
        const ready = async (sub: Loose) =>
          await new Promise<void>((resolve, reject) => {
            sub.on('data', () => resolve());
            sub.on('error', reject);
          });
        await Promise.all([ready(first), ready(second)]);
        const admin = postgres(url, { prepare: false });
        opened.push(() => admin.end());
        await untilStreaming(admin);
        // The first stream start's floor (B194) marks both registrations; a
        // commit between their read and the start (an autoanalyze of the
        // seeded tables, say) leaves a snapshot that does not cover it, and
        // the re-read is one more live statement — settle it before counting.
        // The marks land together and their refresh waits out a throttle
        // window, so a 5 ms poll sees them before anything answers them:
        // every mark not deduped is then answered by a refresh or a ride.
        for (let i = 0; client.$metrics().live.marks < 2; i++) {
          assert(i < 400, 'the stream start marked both registrations');
          await sleep(5);
        }
        const atFloor = client.$metrics().live;
        const owed = 2 - atFloor.deduped;
        const answered = () => {
          const m = client.$metrics().live;
          return m.refreshes + m.rides - atFloor.refreshes - atFloor.rides >=
              owed && liveOn().length === m.refreshes;
        };
        for (let i = 0; !answered(); i++) {
          assert(i < 400, 'the floor marks were answered');
          await sleep(5);
        }

        await t.step('the refresh is served by the replica', async () => {
          events.length = 0;
          seen.length = 0;
          await writer`insert into labels (name) values ('on-the-standby')`;
          for (let i = 0; i < 200 && seen.length === 0; i++) await sleep(25);
          assert(seen.length > 0, 'the subscription refreshed');
          const rows = (seen[seen.length - 1] as { data: Loose[] }).data;
          assert(
            rows.some((row: Loose) => row.name === 'on-the-standby'),
            'with the new row: the node was proven to hold it first',
          );
          assertSame(liveOn(), [0], 'one statement, on the replica');
          const metrics = client.$metrics().replicas;
          assert(metrics.lsnWaits > 0, 'it waited for the barrier');
          assertSame(metrics.lsnFallbacks, 0, 'and never fell back');
          assert(client.$metrics().live.rides > 0, 'the rider rode along');
        });

        await t.step(
          'a refresh that loses the node retries the primary',
          async () => {
            events.length = 0;
            seen.length = 0;
            control.mode = 'dead';
            await writer`insert into labels (name) values ('after-the-loss')`;
            for (let i = 0; i < 200 && seen.length === 0; i++) await sleep(25);
            assert(seen.length > 0, 'the refresh still delivered');
            const rows = (seen[seen.length - 1] as { data: Loose[] }).data;
            assert(
              rows.some((row: Loose) => row.name === 'after-the-loss'),
              'the retry on the primary answered the same question',
            );
            assertSame(
              liveOn(),
              [0, null],
              'the replica statement failed, the primary one answered',
            );
            assertSame(
              client.$metrics().replicas.failovers,
              1,
              'counted as a failover',
            );
          },
        );

        await t.step(
          'a server error on the node reaches the subscription',
          async () => {
            // 42P01 is the same answer on every node, so this is not a
            // failover: it surfaces as the subscription's `error`.
            events.length = 0;
            control.mode = 'broken';
            const failures: Error[] = [];
            first.on('error', (error: Error) => failures.push(error));
            const before = client.$metrics().replicas.failovers;
            await writer`insert into labels (name) values ('broken-node')`;
            for (let i = 0; i < 200 && failures.length === 0; i++) {
              await sleep(25);
            }
            assert(failures.length > 0, 'the refresh failed to the subscriber');
            assertSame(
              (failures[0] as Loose).code,
              '42P01',
              'the server’s own answer, not a transport loss',
            );
            assertSame(
              client.$metrics().replicas.failovers,
              before,
              'and never retried on the primary',
            );
            control.mode = 'ok';
          },
        );

        first.destroy();
        second.destroy();
        await client.$disconnect();

        await t.step(
          'a leader destroyed while it waits for the node sends nothing',
          async () => {
            // A fresh node, so the barrier is polled again: the leader is
            // destroyed during that wait (specs/subscriptions.md "A
            // subscription destroyed while its refresh waits or runs"). Its
            // statement is never issued, and the rider it took along goes back
            // to its own window rather than losing the change.
            const probe: { mode: NodeMode; onPoll?: () => void } = {
              mode: 'ok',
            };
            const fresh: Loose = createClient({
              cache: CACHE_OPTIONS,
              connection: {
                primary: url,
                replicas: [standby(nodeSql, deadSql, probe)],
                lsnTimeout: 500,
                lsnInterval: 5,
              },
              metadata,
              defaultLang: 'en',
              custom: CUSTOM as Loose,
              subscribe: { throttle: 20, selfWrite: false },
            });
            opened.push(() => fresh.$disconnect());
            const leader = fresh.label.findMany({
              orderBy: { id: 'asc' },
              subscribe: true,
            });
            const rider = fresh.label.findMany({
              orderBy: { id: 'asc' },
              subscribe: true,
            });
            const failures: Error[] = [];
            for (const sub of [leader, rider]) {
              sub.on('error', (error: Error) => failures.push(error));
            }
            const riderSeen: Loose[] = [];
            rider.on('data', (payload: Loose) => riderSeen.push(payload));
            await Promise.all([ready(leader), ready(rider)]);
            await untilStreaming(admin);
            const before = { ...fresh.$metrics().live };
            probe.onPoll = () => {
              probe.onPoll = undefined;
              leader.destroy();
            };
            riderSeen.length = 0;
            await writer`insert into labels (name) values ('leader-gone')`;
            for (let i = 0; i < 200; i++) {
              const rows = riderSeen.at(-1)?.data as Loose[] | undefined;
              if (rows?.some((row: Loose) => row.name === 'leader-gone')) break;
              await sleep(25);
            }
            const rows = riderSeen.at(-1)?.data as Loose[] | undefined;
            assert(
              rows?.some((row: Loose) => row.name === 'leader-gone') === true,
              'the rider refreshed on its own',
            );
            const after = fresh.$metrics().live;
            assert(
              probe.onPoll === undefined,
              'the leader was destroyed mid-wait',
            );
            assertSame(
              after.refreshes - before.refreshes,
              1,
              'the rider’s own statement only',
            );
            assertSame(after.refreshErrors, before.refreshErrors, 'no error');
            assertSame(failures, [], 'nothing reached a subscriber');
            rider.destroy();
            await fresh.$disconnect();
          },
        );
      } finally {
        for (const close of opened.reverse()) {
          await Promise.resolve().then(close).catch(() => {});
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

test('read replicas: the edges of routing a read', async (t) => {
  await withDatabase(
    'replicas_edges',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const events: QueryEvent[] = [];

      await t.step('every node parked ⇒ straight to the primary', async () => {
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: { primary: url, replicas: [DEAD_URL], cooldown: 60_000 },
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          subscribe: { selfWrite: false },
          onQuery: (event) => void events.push(event),
        });
        // The first read parks the only node by failing over…
        assert(await client.label.count() > 0, 'the read returned rows');
        assertSame(client.$metrics().replicas.failovers, 1, 'one failover');
        // …and the next finds nothing to pick, so it never tries a connect.
        events.length = 0;
        assert(await client.label.count() > 0, 'and so does the next');
        assertSame(
          events.map((e) => e.replica),
          [null],
          'one statement, on the primary',
        );
        assertSame(
          client.$metrics().replicas.failovers,
          1,
          'no second connect attempt',
        );
        await client.$disconnect();
      });

      await t.step(
        'a server error on a replica is not a failover',
        async () => {
          const client: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: { primary: url, replicas: [url] },
            metadata,
            defaultLang: 'en',
            custom: CUSTOM as Loose,
            subscribe: { selfWrite: false },
            onQuery: (event) => void events.push(event),
          });
          events.length = 0;
          let caught: Loose;
          try {
            // 22P02 on any node: the server answered, so the caller keeps it.
            await client.label.$raw((s: Loose) =>
              s`select id, name from labels where id = ${'not-a-number'}`
            );
          } catch (error) {
            caught = error;
          }
          assert(caught !== undefined, 'the error reached the caller');
          assertSame(caught.code, '22P02', 'as the mapped server error');
          assertSame(
            events.map((e) => e.replica),
            [0],
            'one statement, on the replica, never retried',
          );
          const metrics = client.$metrics().replicas;
          assertSame(
            [metrics.failovers, metrics.nodes[0].parked],
            [0, false],
            'never parked, never failed over',
          );
          await client.$disconnect();
        },
      );

      await t.step('a stream fails over before its first row', async () => {
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: { primary: url, replicas: [DEAD_URL], cooldown: 60_000 },
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          subscribe: { selfWrite: false },
          onQuery: (event) => void events.push(event),
        });
        events.length = 0;
        const rows: Loose[] = [];
        for await (const row of client.label.findMany({ stream: true })) {
          rows.push(row);
        }
        assert(rows.length > 0, 'the walk delivered rows from the primary');
        assertSame(
          events.map((e) => e.replica),
          [0, null],
          'the dead node’s walk, then the primary’s',
        );
        assertSame(client.$metrics().replicas.failovers, 1, 'one failover');
        await client.$disconnect();
      });

      await t.step(
        'a stream rethrows a server error from the node',
        async () => {
          const node = postgres(url, { prepare: false });
          const ended = postgres(url, { prepare: false });
          await ended.end();
          const client: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: {
              primary: url,
              replicas: [standby(node, ended, { mode: 'broken' })],
            },
            metadata,
            defaultLang: 'en',
            custom: CUSTOM as Loose,
            subscribe: { selfWrite: false },
          });
          let caught: Loose;
          try {
            for await (const _row of client.label.findMany({ stream: true }));
          } catch (error) {
            caught = error;
          }
          assert(caught !== undefined, 'the walk failed');
          assertSame(caught.code, '42P01', 'with the server’s own answer');
          assertSame(
            client.$metrics().replicas.failovers,
            0,
            'never retried on the primary',
          );
          await client.$disconnect();
          await node.end();
        },
      );

      await t.step(
        'a stream that loses the node mid-walk does not',
        async () => {
          // A cursor that has already handed rows over cannot be restarted
          // without delivering them twice, so this loss reaches the consumer.
          const NAME = 'cosmo_replica_walk';
          const node = postgres(url, {
            prepare: false,
            max: 1,
            connection: { application_name: NAME },
          });
          const admin = postgres(url, { prepare: false });
          const client: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: { primary: url, replicas: [node] },
            metadata,
            defaultLang: 'en',
            custom: CUSTOM as Loose,
            subscribe: { selfWrite: false },
          });
          const rows: Loose[] = [];
          let caught: Loose;
          try {
            for await (
              const row of client.label.findMany({ stream: { chunk: 1 } })
            ) {
              rows.push(row);
              // Kill the backend out from under the open cursor, server side.
              if (rows.length === 1) {
                await admin`
                  select pg_terminate_backend(pid) from pg_stat_activity
                  where application_name = ${NAME}
                `;
              }
            }
          } catch (error) {
            caught = error;
          }
          await admin.end();
          await node.end({ timeout: 0 }).catch(() => {});
          assertSame(rows.length, 1, 'exactly the rows it had already given');
          assert(caught !== undefined, 'and the loss surfaced');
          // The same predicate the router fails over on. From fork 3.8.4 the
          // cursor gets the server's 57P01; before, whether the driver
          // noticed the kill as a close (`CONNECTION_*`) or its next fetch
          // wrote into the dead socket first (`EPIPE`, seen on CI, and on
          // upstream Deno with no `syscall`) was a race.
          assert(
            isConnectionError(caught),
            `a connection loss, got ${caught?.name}: code ${
              String(caught.code)
            }, syscall ${String(caught.syscall)}`,
          );
          await client.$disconnect();
        },
      );

      await t.step(
        'a read whose node is terminated mid-statement fails over',
        async () => {
          // From fork 3.8.4 the statement gets the server's 57P01, not
          // CONNECTION_CLOSED: still the node going, never the statement's
          // answer, so the primary serves it (B110).
          const NAME = 'cosmo_replica_killed';
          const node = postgres(url, {
            prepare: false,
            max: 1,
            connection: { application_name: NAME },
          });
          const admin = postgres(url, { prepare: false });
          const client: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: { primary: url, replicas: [node] },
            metadata,
            defaultLang: 'en',
            custom: CUSTOM as Loose,
            subscribe: { selfWrite: false },
          });
          const reading = Promise.resolve(client.label.count({
            where: {
              $sql: (_col: Loose, s: Loose) =>
                s`(select true from pg_sleep(1))`,
            },
          }));
          let killed = 0;
          for (let i = 0; i < 200 && killed === 0; i++) {
            const [row] = await admin`
              select count(pg_terminate_backend(pid))::int as n
              from pg_stat_activity
              where application_name = ${NAME} and state = 'active'
                and query like '%pg_sleep%'
            `;
            killed = row.n;
            if (killed === 0) await sleep(10);
          }
          assertSame(killed, 1, 'the node’s backend was running the read');
          const [{ n }] = await admin`select count(*)::int as n from labels`;
          assertSame(await reading, n, 'the primary answered');
          assertSame(
            client.$metrics().replicas.failovers,
            1,
            'counted as a failover',
          );
          await admin.end();
          await client.$disconnect();
          await node.end({ timeout: 0 }).catch(() => {});
        },
      );

      rmSync(dir, { recursive: true, force: true });
    },
  );
});
