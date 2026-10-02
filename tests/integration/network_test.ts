// A bad network (the ninth assessment round, B195–B204): a TCP proxy the
// test controls sits between the client and Postgres, or between the client
// and `cosmo relay`, and stalls connections without closing them — the
// half-open link a partition, a NAT dropping state or a failover that moved
// the address leaves behind. The steps: an aborted read and an aborted write
// on such a connection, the `queryTimeout` deadline, a live query whose
// replication link stalls (B195), a live query whose relay link stalls
// (B197), and the round trips an unprepared statement (B200) and a
// transaction's timeouts (B203) cost, counted on the wire.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient, QueryTimeoutError } from '../../src/mod.ts';
import { startRelay } from '../../src/cli/relay.ts';
import {
  assert,
  CACHE_OPTIONS,
  faultProxy,
  generateFixtureArtifacts,
  portOf,
  readFixtureSql,
  readSeedSql,
  runCli,
  throughProxy,
  untilStreaming,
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

/** Settles `promise`, or fails naming `label` after `ms`: a hang is the
 * failure these steps look for, and it must not stall the suite. */
function within<T>(ms: number, promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} did not settle in ${ms} ms`)),
        ms,
      );
    }),
  ]);
}

async function rejection(promise: Promise<unknown>): Promise<Loose> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

/** The events of one subscription, with a wait for the next of a kind. */
function events(sub: Loose) {
  const seen: { type: string; args: Loose[] }[] = [];
  const waiters: {
    type: string;
    check: (args: Loose[]) => boolean;
    done: () => void;
  }[] = [];
  for (const type of ['data', 'error']) {
    sub.on(type, (...args: Loose[]) => {
      seen.push({ type, args });
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].type === type && waiters[i].check(args)) {
          waiters.splice(i, 1)[0].done();
        }
      }
    });
  }
  return {
    count: (type: string) => seen.filter((event) => event.type === type).length,
    /** The next `type` event `check` accepts, from now on. */
    next(
      type: string,
      check: (args: Loose[]) => boolean = () => true,
      ms = 15_000,
    ): Promise<void> {
      return within(
        ms,
        new Promise<void>((done) => waiters.push({ type, check, done })),
        `a '${type}' event`,
      );
    },
  };
}

/** The pool answers again: a statement that went to the dead connection
 * before the driver lost it fails (`CONNECTION_CLOSED`, or the deadline
 * while it waited) — settling, not hanging — and one after that runs. */
async function recovered(client: Loose): Promise<void> {
  const deadline = Date.now() + 8000;
  for (let attempt = 1;; attempt++) {
    try {
      await within(5000, client.user.count({}), 'a read');
      return;
    } catch (error) {
      assert(Date.now() < deadline, `no recovery after ${attempt}: ${error}`);
      assert(
        !/a read did not settle in/.test(String(error)),
        `a statement hung: ${error}`,
      );
    }
  }
}

const hasUser = (name: string) => (args: Loose[]) =>
  (args[0].data as Loose[]).some((row) => row.name === name);

test('a bad network: half-open links, deadlines, round trips', async (t) => {
  await withDatabase(
    'network',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
      const setup = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--metadata',
        metadataPath,
      ]);
      assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
      const admin = postgres(url, { prepare: false });
      const proxy = await faultProxy(portOf(url), new URL(url).hostname);
      const through = throughProxy(url, proxy.port);
      const open = (sql: postgres.Sql, extra: Loose = {}): Loose =>
        createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          custom: CUSTOM,
          defaultLang: 'en',
          ...extra,
        } as never);
      const pools: postgres.Sql[] = [];
      const pool = (options: Loose = {}) => {
        const sql = postgres(through, { max: 1, ...options });
        pools.push(sql);
        return sql;
      };
      try {
        await t.step(
          'B196: an aborted read on a stalled connection rejects at the abort',
          async () => {
            const client = open(pool());
            await client.user.count({});
            proxy.stall('app');
            const started = Date.now();
            const raised = await within(
              5000,
              rejection(
                client.user.findMany({ signal: AbortSignal.timeout(300) }),
              ),
              'the aborted read',
            );
            const took = Date.now() - started;
            assertSame(raised?.name, 'TimeoutError', `the reason (${raised})`);
            assert(took < 1500, `at the abort, not later (${took} ms)`);
            // The driver loses the connection its cancel could not reach
            // (fork 3.8.9 `cancel_timeout`): what it still held fails, and
            // the pool opens a new one — instead of queueing every later
            // statement behind the dead one for good.
            await recovered(client);
          },
        );

        await t.step(
          'B196: an aborted write waits the grace for its outcome, then rejects',
          async () => {
            const client = open(pool());
            await client.user.count({});
            proxy.stall('app');
            const started = Date.now();
            const raised = await within(
              8000,
              rejection(client.user.update({
                where: { id: 1 },
                data: { name: 'never written' },
                signal: AbortSignal.timeout(300),
              })),
              'the aborted write',
            );
            const took = Date.now() - started;
            assertSame(raised?.name, 'TimeoutError', `the reason (${raised})`);
            assert(took >= 2000, `after the grace (${took} ms)`);
            assert(took < 5000, `and bounded (${took} ms)`);
            const [row] = await admin`select name from users where id = 1`;
            assert(row.name !== 'never written', 'nothing was written');
          },
        );

        await t.step(
          'B196: queryTimeout bounds a statement without a signal',
          async () => {
            const client = open(pool(), { queryTimeout: 300 });
            await client.user.count({});
            proxy.stall('app');
            const started = Date.now();
            const raised = await within(
              5000,
              rejection(client.user.count({})),
              'the read under queryTimeout',
            );
            const took = Date.now() - started;
            assert(
              raised instanceof QueryTimeoutError,
              `the class (${raised})`,
            );
            assertSame(raised.timeoutMs, 300, 'the deadline');
            assertSame(raised.started, true, 'it reached the server (B238)');
            assert(took < 1500, `at the deadline (${took} ms)`);
            await recovered(client);
          },
        );

        await t.step(
          'B200: an unprepared statement runs in one round trip once described',
          async () => {
            const client = open(pool({ prepare: false }));
            await client.user.findMany({ where: { id: { gt: 0 } } });
            const turns = async (run: () => Promise<unknown>) => {
              const before = proxy.turns;
              await run();
              return proxy.turns - before;
            };
            assertSame(
              await turns(() =>
                client.user.findMany({ where: { id: { gt: 1 } } })
              ),
              1,
              'described before: Bind/Execute with the parse, one turn',
            );
            assertSame(
              await turns(() =>
                client.user.update({
                  where: { id: 2 },
                  data: { name: 'renamed once' },
                })
              ),
              2,
              'a new shape: described first, then run',
            );
            assertSame(
              await turns(() =>
                client.user.update({
                  where: { id: 2 },
                  data: { name: 'renamed twice' },
                })
              ),
              1,
              'and from then on one turn',
            );
          },
        );

        await t.step(
          "B203: a transaction's timeouts cost no round trip of their own",
          async () => {
            const client = open(pool());
            const turns = async (run: () => Promise<unknown>) => {
              await run(); // warm: prepared, described
              const before = proxy.turns;
              await run();
              return proxy.turns - before;
            };
            const body = (tx: Loose) => tx.user.count({});
            const plain = await turns(() => client.$transaction(body));
            const timed = await turns(() =>
              client.$transaction(body, {
                statementTimeout: 5000,
                lockTimeout: 1000,
              })
            );
            assertSame(timed, plain, `callback form: ${timed} vs ${plain}`);
            const manual = async (options?: Loose) => {
              const tx = await client.$transaction(options);
              await tx.user.count({});
              await tx.$commit();
            };
            const manualPlain = await turns(() => manual());
            const manualTimed = await turns(() =>
              manual({ statementTimeout: 5000 })
            );
            assertSame(
              manualTimed,
              manualPlain,
              `manual form: ${manualTimed} vs ${manualPlain}`,
            );
          },
        );

        await t.step(
          'B195: a live query whose replication link stalls reports one outage and catches up',
          async () => {
            const sql = pool({ publications: 'cosmo', subscribe_timeout: 1 });
            const client = open(sql, { subscribe: { throttle: 40 } });
            const sub = client.user.findMany({
              where: { name: { startsWith: 'Net' } },
              subscribe: true,
            });
            const seen = events(sub);
            await seen.next('data');
            await untilStreaming(admin);
            proxy.stall('replication');
            const lost = seen.next('error');
            await admin`
              insert into users (name, email, tags, settings)
              values ('Net 1', 'net1@example.com', '{}', '{}')
            `;
            await lost;
            await seen.next('data', hasUser('Net 1'));
            assertSame(seen.count('error'), 1, 'one outage');
            sub.destroy();
            await client.$disconnect({ timeout: 1 });
          },
        );

        await t.step(
          'B197: a live query whose relay link stalls reports one outage and catches up',
          async () => {
            const logs: string[] = [];
            const relay = await startRelay({
              url,
              publication: 'cosmo',
              listen: '127.0.0.1:0',
              slot: 'cosmo_relay_network',
              temporary: true,
              token: 'net-token',
              insecureNoAuth: false,
              replayBytes: 8 * 1024 * 1024,
              socketBytes: 8 * 1024 * 1024,
              log: (line: string) => logs.push(line),
              graceMs: 200,
              heartbeatMs: 100,
              pingMs: 500,
            });
            const front = await faultProxy(relay.port);
            const client = open(postgres(url, { max: 1 }), {
              subscribe: {
                throttle: 40,
                // No path (B204): the relay's own /v1/stream.
                relay: {
                  url: `ws://127.0.0.1:${front.port}`,
                  token: 'net-token',
                },
              },
            });
            try {
              const sub = client.user.findMany({
                where: { name: { startsWith: 'Relay' } },
                subscribe: true,
              });
              const seen = events(sub);
              await seen.next('data');
              await within(
                8000,
                (async () => {
                  while (client.$metrics().live.relay.positionLsn === null) {
                    await sleep(20);
                  }
                })(),
                'the relay transport',
              );
              front.stall();
              const lost = seen.next('error');
              await admin`
                insert into users (name, email, tags, settings)
                values ('Relay 1', 'relay1@example.com', '{}', '{}')
              `;
              await lost;
              await seen.next('data', hasUser('Relay 1'));
              assertSame(seen.count('error'), 1, 'one outage');
              // The relay's side: the stalled socket missed its pings and
              // was dropped, freeing what it held.
              await within(
                8000,
                (async () => {
                  while (
                    !logs.some((line) => /connection 1 closed/.test(line))
                  ) {
                    await sleep(50);
                  }
                })(),
                'the relay dropping the stalled socket',
              );
              sub.destroy();
            } finally {
              await client.$disconnect({ timeout: 1 });
              await front.close();
              await relay.close();
            }
          },
        );
      } finally {
        await Promise.all(pools.map((sql) => sql.end({ timeout: 0 })));
        await proxy.close();
        await admin.end();
      }
    },
  );
});
