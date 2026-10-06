// Read replicas against a real streaming standby (round 17: B299, B301,
// B304). replicas_test.ts lists the primary as its own replica, which can
// never show what replay does: a barrier met one record early, a read
// cancelled by recovery, a standby promoted beside the primary. This file
// needs the standby `.github/start-standby.sh` starts (COSMO_TEST_STANDBY_URL,
// COSMO_TEST_STANDBY_CONTAINER, COSMO_TEST_STANDBY_REBUILD) and skips
// without one. It restarts the standby to freeze replay before a commit, and
// promotes it last — then rebuilds it, so the next run finds a standby again.
import { test } from '../runtime.ts';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import { createClient } from '../../src/mod.ts';
import { parseLsn, ReplicaRouter } from '../../src/client/replicas.ts';
import {
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const STANDBY_URL = process.env.COSMO_TEST_STANDBY_URL;
const CONTAINER = process.env.COSMO_TEST_STANDBY_CONTAINER;
const REBUILD = process.env.COSMO_TEST_STANDBY_REBUILD;
const DATA = '/var/lib/postgresql/standby';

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

/** Poll `fn` until it returns true, or fail with `what`. */
async function until(
  what: string,
  fn: () => Promise<boolean>,
  ms = 30_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

/** The standby replayed through the primary's current position. */
async function caughtUp(primary: Sql, standby: Sql): Promise<void> {
  const [{ lsn }] = await primary`select pg_current_wal_lsn()::text as lsn`;
  await until('the standby replays', async () => {
    const [{ replayed }] = await standby`
      select pg_last_wal_replay_lsn()::text as replayed`;
    return parseLsn(replayed) >= parseLsn(lsn);
  });
}

function docker(...args: string[]): void {
  execFileSync('docker', args, { stdio: 'pipe' });
}

test('read replicas against a real standby', async (t) => {
  if (STANDBY_URL === undefined || CONTAINER === undefined) {
    console.log(
      'standby_test: no standby (COSMO_TEST_STANDBY_URL) — skipped; .github/start-standby.sh starts one',
    );
    return;
  }
  // A run that stopped after promoting it (B301 below) left no standby.
  const probe = postgres(STANDBY_URL, { max: 1 });
  try {
    const [{ r }] = await probe`select pg_is_in_recovery() as r`;
    if (r === false) {
      if (REBUILD === undefined) {
        throw new Error(
          `${CONTAINER} is not in recovery — re-run .github/start-standby.sh`,
        );
      }
      execFileSync('bash', ['-c', REBUILD], { stdio: 'pipe' });
    }
  } finally {
    await probe.end();
  }
  await withDatabase(
    'standby',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const replicaUrl = STANDBY_URL.replace(/\/[^/]*$/, '/cosmo_e2e_standby');
      const { metadata } = await generateFixtureArtifacts(url);
      const admin = postgres(url, { prepare: false, onnotice: () => {} });
      let standby = postgres(replicaUrl, { prepare: false, max: 1 });
      const warnings: string[] = [];
      const client: Loose = createClient({
        connection: { primary: url, replicas: [replicaUrl], cooldown: 300 },
        metadata,
        custom: CUSTOM,
        onWarning: (warning: Loose) => warnings.push(warning.message),
      } as never);
      let promoted = false;
      try {
        await until('the database reaches the standby', async () => {
          const [{ n }] = await standby`select count(*)::int as n from labels`;
          return n === 3;
        });
        const [{ major }] = await admin`
          select current_setting('server_version_num')::int / 10000 as major`;

        await t.step('plain reads route to the standby', async () => {
          const before = client.$metrics().replicas.reads;
          assertSame(await client.label.count(), 3, 'the replicated rows');
          assertSame(client.$metrics().replicas.reads, before + 1, 'served');
        });

        await t.step(
          'a read cancelled by recovery is retried on the primary (B304)',
          async () => {
            // A replica read holding the table, then a change whose replay
            // needs its lock: after max_standby_streaming_delay (1 s here)
            // the standby cancels the read — 40001 "conflict with recovery".
            const read = client.label.findMany({
              where: {
                id: 1,
                $sql: (_col: Loose, s: Loose) => s`pg_sleep(2) is not null`,
              },
              select: { name: true },
            }).then((rows: Loose) => rows); // started now: queries are lazy
            await until('the read runs on the standby', async () => {
              const rows = await standby`
                select 1 from pg_stat_activity
                where datname = current_database() and wait_event = 'PgSleep'`;
              return rows.length === 1;
            });
            await admin`alter table labels add column extra int`;
            assertSame(await read, [{ name: 'news' }], 'answered');
            const replicas = client.$metrics().replicas;
            assertSame(replicas.conflicts, 1, 'counted as a conflict');
            assertSame(replicas.failovers, 0, 'not a failover');
            assertSame(replicas.nodes[0].parked, false, 'the node stays');
            await admin`alter table labels drop column extra`;
            await caughtUp(admin, standby);
          },
        );

        await t.step(
          "a standby that replayed up to a commit's start has not replayed the commit (B299)",
          async () => {
            if (major < 15) return; // pg_walinspect
            await admin`create extension if not exists pg_walinspect`;
            await caughtUp(admin, standby);
            await standby`select pg_wal_replay_pause()`;
            await until('replay pauses', async () => {
              const [{ state }] = await standby`
                select pg_get_wal_replay_pause_state() as state`;
              return state === 'paused';
            });
            const [{ from }] = await admin`
              select pg_current_wal_insert_lsn()::text as from`;
            const xid = await admin.begin(async (tx) => {
              await tx`insert into labels (name) values ('b299')`;
              const [{ xid }] =
                await tx`select pg_current_xact_id()::text as xid`;
              return xid as string;
            });
            const [record] = await admin`
              select start_lsn::text as start, end_lsn::text as end
              from pg_get_wal_records_info(${from}::pg_lsn, pg_current_wal_flush_lsn())
              where resource_manager = 'Transaction'
                and record_type = 'COMMIT' and xid::text = ${xid}`;
            // Restart replay to stop just before the commit record.
            await standby.end();
            docker(
              'exec',
              CONTAINER,
              'bash',
              '-c',
              `printf "recovery_target_lsn = '%s'\\nrecovery_target_inclusive = off\\nrecovery_target_action = pause\\n" ${record.start} >> ${DATA}/postgresql.auto.conf`,
            );
            docker('restart', CONTAINER);
            standby = postgres(replicaUrl, { prepare: false, max: 1 });
            await until('the standby pauses at the target', async () => {
              const [{ state }] = await standby`
                select pg_get_wal_replay_pause_state() as state`;
              return state === 'paused';
            });
            const [{ replayed }] = await standby`
              select pg_last_wal_replay_lsn()::text as replayed`;
            assertSame(
              replayed,
              record.start,
              "replayed to the commit's start",
            );
            const [{ n }] = await standby`
              select count(*)::int as n from labels where name = 'b299'`;
            assertSame(n, 0, 'and the row is not there');
            // A barrier on the start would call it caught up; cosmo's mark
            // carries the end (tests/unit/live_engine_test.ts pins that).
            const router = new ReplicaRouter(
              [{ sql: standby, owned: false }],
              { lsnTimeout: 300, lsnInterval: 20 },
            );
            assertSame(
              (await router.pickFor(parseLsn(record.start)))?.index,
              0,
              "the commit's start: caught up — the B299 hazard",
            );
            assertSame(
              await router.pickFor(parseLsn(record.end)),
              null,
              "the commit's end: not yet, so the primary answers",
            );
            // Back to streaming.
            await standby.end();
            docker(
              'exec',
              CONTAINER,
              'bash',
              '-c',
              `sed -i '/^recovery_target/d' ${DATA}/postgresql.auto.conf`,
            );
            docker('restart', CONTAINER);
            standby = postgres(replicaUrl, { prepare: false, max: 1 });
            await until('the standby streams again', async () => {
              const [{ n }] = await standby`
                select count(*)::int as n from labels where name = 'b299'`;
              return n === 1;
            });
          },
        );

        await t.step(
          'a standby promoted beside the primary is parked and named (B301)',
          async () => {
            // Signal and return: a `pg_promote()` that waits holds a
            // statement open on a node still replaying, and a recovery
            // conflict cancels it (seen on PG 15 in CI, B315). The poll
            // below waits instead, and rides out a cancelled attempt.
            await standby`select pg_promote(wait => false)`;
            promoted = true;
            await until('the standby leaves recovery', async () => {
              const [{ r }] = await standby`select pg_is_in_recovery() as r`;
              return r === false;
            });
            for (let i = 0; i < 3; i++) {
              await client.label.create({ data: { name: `after-${i}` } });
            }
            const [{ n }] = await admin`select count(*)::int as n from labels`;
            // Within a cooldown (300 ms here) of the promotion a check runs,
            // and from then on no read goes there.
            await until('the node is found diverged', async () => {
              await client.label.count();
              return client.$metrics().replicas.nodes[0].diverged;
            }, 10_000);
            assertSame(await client.label.count(), n, "the primary's rows");
            assertSame(
              warnings.filter((w) =>
                w.includes(
                  'replica 0 is not in recovery and is not the primary',
                )
              ).length,
              1,
              'warned once',
            );
          },
        );
      } finally {
        await client.$disconnect();
        await standby.end();
        await admin.end();
        if (promoted && REBUILD !== undefined) {
          execFileSync('bash', ['-c', REBUILD], { stdio: 'pipe' });
        }
      }
    },
  );
});
