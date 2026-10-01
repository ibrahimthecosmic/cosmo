// Preference and failback across a set of relays (specs/relay-ha.md
// "Preference and failback", "Three or more relays"): three `--ha`
// processes on one slot, each advertising its priority through the
// `application_name` of the sessions it already holds, and leadership
// moving to the process an operator prefers without a coordinator, a lease
// or a protocol addition.
//
// What is pinned here: a triple where exactly one leads and each member
// sees the other two; a preferred standby joining a running lower-priority
// leader and taking over inside `failbackAfterMs` with **`resets === 0`**
// on a connected client — the acceptance, since it is the only proof the
// handover kept history — and then standing still, because a leader is
// handed the slot once and nothing outranks the top priority; two peers
// that are up but never take the slot costing exactly two hand-overs and
// then none, and one more when one of them leaves and comes back, because
// the leader remembers every instance it yielded to, not the last; failback
// disabled (`0`) leaving the leader alone; and a preferred standby whose
// database connection is black-holed not blocking a third process, because
// a peer that has not polled inside the staleness bound is not a candidate.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import net from 'node:net';
import { createClient } from '../../src/mod.ts';
import { startRelay } from '../../src/cli/relay.ts';
import { advertise, slotTag } from '../../src/relay/preference.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `check` until it holds. */
async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 20000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await sleep(25);
  }
}

/** The rows a live query has emitted, and its errors. */
function watch(sub: Loose) {
  const rows: Loose[] = [];
  const errors: Error[] = [];
  sub.on('data', (payload: Loose) => rows.push(payload.data));
  sub.on('error', (error: Error) => errors.push(error));
  return {
    rows,
    errors,
    sub,
    until(check: (rows: Loose) => boolean, what: string, timeoutMs = 20000) {
      return until(() => rows.some((seen) => check(seen)), what, timeoutMs);
    },
  };
}

/** A TCP proxy in front of Postgres. `blackhole` is the partition that
 * matters here: established connections are left open on the server's side
 * while nothing flows, so the standby's session lingers in
 * `pg_stat_activity` and goes **stale** rather than disappearing. */
function proxy(host: string, port: number) {
  const live = new Set<net.Socket>();
  const upstreams = new Set<net.Socket>();
  let accepting = true;
  let dark = false;
  const server = net.createServer((client) => {
    if (!accepting) {
      client.destroy();
      return;
    }
    const upstream = net.connect(port, host);
    live.add(client);
    upstreams.add(upstream);
    const end = () => {
      live.delete(client);
      upstreams.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', end);
    upstream.on('error', end);
    client.on('close', end);
    upstream.on('close', end);
    client.on('data', (chunk) => {
      if (!dark) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (!dark) client.write(chunk);
    });
  });
  return {
    listen(): Promise<number> {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve((server.address() as net.AddressInfo).port);
        });
      });
    },
    /** Swallow every byte in both directions and refuse new connections:
     * the server keeps the sessions, which therefore go stale. */
    blackhole(): void {
      dark = true;
      accepting = false;
    },
    /** Destroy every connection and refuse new ones — the database is
     * gone, loudly: a query in flight rejects at once rather than hanging,
     * which is what lets a leader report that it cannot read the set. */
    cut(): void {
      accepting = false;
      for (const socket of live) socket.destroy();
      for (const socket of upstreams) socket.destroy();
      live.clear();
      upstreams.clear();
    },
    close(): Promise<void> {
      dark = true;
      accepting = false;
      for (const socket of live) socket.destroy();
      for (const socket of upstreams) socket.destroy();
      live.clear();
      upstreams.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** A session that advertises itself as a relay of the set without being
 * one: the cheapest way to put a peer in `pg_stat_activity` with a chosen
 * priority, role and readability. It is what the observation half actually
 * reads, so a phantom exercises the rules a fourth process would — and one
 * that never takes the slot is a case a real relay cannot easily be talked
 * into. `tick` keeps its `state_change` moving, which is what freshness is.
 */
function phantom(
  url: string,
  advertisement: { priority: number; slot: string; id: string },
) {
  const sql = postgres(url, {
    max: 1,
    prepare: false,
    connection: {
      application_name: advertise({ role: 'standby', ...advertisement }),
    },
  });
  let beat: ReturnType<typeof setInterval> | undefined;
  return {
    /** Open the session (and keep it fresh, if asked). */
    async start(keepFresh = true): Promise<void> {
      await sql`select 1`;
      if (!keepFresh) return;
      beat = setInterval(() => {
        sql`select 1`.catch(() => {});
      }, 200);
    },
    async stop(): Promise<void> {
      if (beat !== undefined) clearInterval(beat);
      beat = undefined;
      await sql.end({ timeout: 1 }).catch(() => {});
    },
  };
}

/** The fixture's Custom columns need resolvers to build a client. */
const custom = {
  user: {
    resolvers: {
      totalFBFriends: {
        resolve: (rows: { id: number }[]) => rows.map((row) => row.id),
      },
      mutualFriends: {
        resolve: (rows: { id: number }[], args: { withUserId: number }) =>
          rows.map((row) => row.id + args.withUserId),
      },
    },
  },
  place: {
    expressions: {
      distance: { sql: (sql_: Loose) => sql_`0` },
      nameLength: { sql: (sql_: Loose) => sql_`char_length(name)` },
    },
  },
};

const TOKEN = 'relay-ha-pref-s3cret';
const SLOT = 'cosmo_relay_ha_pref';

test('relay HA preference', async (t) => {
  await withDatabase(
    'relay_ha_pref',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
      const setup = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--metadata',
        metadataPath,
      ]);
      assert(setup.code === 0, `setup failed: ${setup.err}`);

      const logs: string[] = [];
      const base = {
        url,
        publication: 'cosmo',
        slot: SLOT,
        temporary: false,
        token: TOKEN as string | null,
        insecureNoAuth: false,
        replayBytes: 64 * 1024 * 1024,
        socketBytes: 8 * 1024 * 1024,
        log: (line: string) => logs.push(line),
        positionDelayMs: 100,
        lingerMs: 300,
        graceMs: 300,
        ha: true,
        acquireIntervalMs: 100,
        takeoverGraceMs: 5000,
        stallTimeoutMs: 30_000,
        stepDownHoldMs: 500,
        // Long enough that a poll or two passes first, short enough that
        // the test does not wait on it.
        failbackAfterMs: 1500,
      };
      // A port nothing holds, named before anything listens on it: an app is
      // configured with a relay's address ahead of that relay. Asked of the
      // OS rather than counted from a fixed base, so two suites on one host
      // (parallel CI jobs on the self-hosted runner) cannot collide.
      const listen = () =>
        new Promise<string>((resolve, reject) => {
          const probe = net.createServer();
          probe.once('error', reject);
          probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(`127.0.0.1:${port}`));
          });
        });
      // Reserved for the preferred process, which joins a running set: an
      // app is configured with every relay's address, including the one
      // that is not up yet.
      const preferredListen = await listen();
      const wsUrl = (handle: { hostname: string; port: number }) =>
        `ws://${handle.hostname}:${handle.port}/v1/stream`;
      const http = (handle: { hostname: string; port: number }, path: string) =>
        fetch(`http://${handle.hostname}:${handle.port}${path}`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        });
      const makeClient = (urls: string[]) =>
        createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          custom: custom as never,
          subscribe: {
            relay: { url: urls, token: TOKEN },
            throttle: 40,
            emitUnchanged: true,
          },
        }) as Loose;

      await t.step('the two flags are validated like the others', async () => {
        const fraction = await runCli([
          'relay',
          '--url',
          url,
          '--ha-priority',
          '1.5',
        ]);
        assert(fraction.code === 2, 'a fractional priority is refused');
        assertContains(fraction.err, '--ha-priority must be an integer');
        // A value starting with a dash needs the `=` form: Node's parseArgs
        // cannot tell `--failback-after -1` from a missing argument, and
        // says so itself. A negative priority is a legitimate wish, so the
        // guide spells the form out.
        const negative = await runCli([
          'relay',
          '--url',
          url,
          '--failback-after=-1',
        ]);
        assert(negative.code === 2, 'a negative failback window is refused');
        assertContains(
          negative.err,
          '--failback-after must be an integer of at least 0',
        );
        const dashed = await runCli([
          'relay',
          '--url',
          url,
          '--ha-priority',
          '-5',
        ]);
        assert(dashed.code === 2, 'and the bare dashed form is refused');
        assertContains(dashed.err, "use '--ha-priority=-XYZ'");
        // And both accepted at their edges — a negative priority in the `=`
        // form, a failback window of 0 — which is visible only in what
        // stops the run next: the missing token, `startRelay`'s first check.
        const accepted = await runCli([
          'relay',
          '--url',
          url,
          '--ha-priority=-5',
          '--failback-after',
          '0',
        ]);
        assert(accepted.code === 2, 'the run still stops');
        assertContains(accepted.err, 'cosmo relay: no token');
      });

      // ---- a triple: exactly one leads, and each sees the other two ----

      const clients: Loose[] = [];
      const a = await startRelay({
        ...base,
        listen: await listen(),
        priority: 0,
      });
      const b = await startRelay({
        ...base,
        listen: await listen(),
        priority: 0,
      });
      const c = await startRelay({
        ...base,
        listen: await listen(),
        priority: 0,
      });
      try {
        await t.step('three relays, one slot, one leader', async () => {
          assert(!a.relay.standby, 'the first to start took the slot');
          assert(b.relay.standby && c.relay.standby, 'the others stand by');
          // Each process advertises itself, so each poll sees the other two.
          await until(
            () =>
              [a, b, c].every((relay) =>
                relay.relay.metrics().peers.length === 2
              ),
            'every process sees the other two',
          );
          for (const [name, handle] of [['b', b], ['c', c]] as const) {
            const health = await http(handle, '/healthz');
            assert(health.status === 503, `${name} health ${health.status}`);
            const body = await health.json();
            assert(body.role === 'standby', `${name} role ${body.role}`);
            assert(
              typeof body.leaderPid === 'number' && body.leaderPid > 0,
              `${name} names the leader's pid: ${body.leaderPid}`,
            );
            assert(body.priority === 0, `${name} reports its priority`);
            const leading = body.peers.filter((peer: Loose) => peer.leading);
            assert(
              leading.length === 1 &&
                leading[0].id === a.relay.metrics().instance,
              `${name} sees exactly one leader, and it is a: ${
                JSON.stringify(body.peers)
              }`,
            );
          }
          // The leader's own view: two standbys, neither leading.
          const leader = a.relay.metrics();
          assert(
            leader.peers.every((peer: Loose) => !peer.leading && peer.fresh),
            `a sees two healthy standbys: ${JSON.stringify(leader.peers)}`,
          );
          assert(
            new Set(leader.peers.map((peer: Loose) => peer.id)).size === 2,
            'and they are distinct instances',
          );
        });

        const client = makeClient([
          wsUrl(a),
          wsUrl(b),
          wsUrl(c),
          `ws://${preferredListen}/v1/stream`,
        ]);
        clients.push(client);
        const sub = watch(
          client.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
        );
        await t.step(
          'a client holding every relay URL finds the leader',
          async () => {
            await sub.until((rows) => rows.length > 0, 'the first result');
            await until(
              () => client.$metrics().live.relay.url !== null,
              'the transport connects',
            );
            assert(
              client.$metrics().live.relay.url === wsUrl(a),
              `connected to the leader: ${client.$metrics().live.relay.url}`,
            );
            await admin`insert into labels (name) values ('pref-one')`;
            await sub.until(
              (rows) => rows.some((row: Loose) => row.name === 'pref-one'),
              'a live update through the leader',
            );
          },
        );

        // ---- failback: a preferred process joins, and takes over ----

        let preferred: Awaited<ReturnType<typeof startRelay>> | undefined;
        await t.step(
          'a preferred standby takes over, and nothing resets',
          async () => {
            const before = client.$metrics().live.relay;
            assert(before.resets === 0, 'no reset so far');
            preferred = await startRelay({
              ...base,
              listen: preferredListen,
              priority: 5,
            });
            assert(preferred.relay.standby, 'it stands by: the slot is held');
            // Committed while the handover is in flight: the slot retains
            // it and whoever takes over re-decodes it under the grace.
            await until(
              () => !preferred!.relay.standby,
              'the preferred process takes the slot within the failback window',
            );
            await admin`insert into labels (name) values ('pref-failback')`;
            assert(
              a.relay.standby,
              'the lower-priority leader stood down for it',
            );
            assert(
              a.relay.metrics().failbacks === 1,
              `the hand-over is counted once: ${a.relay.metrics().failbacks}`,
            );
            assert(
              logs.some((line) =>
                line.includes('outranks this process (priority 0)')
              ),
              `the log says why it handed over: ${
                logs.filter((l) => l.includes('outranks')).join(' | ')
              }`,
            );
            await sub.until(
              (rows) => rows.some((row: Loose) => row.name === 'pref-failback'),
              'the write committed during the handover still invalidates',
            );
            const after = client.$metrics().live.relay;
            assert(
              after.resets === 0,
              `the failback kept history (resets: ${after.resets})`,
            );
            assert(
              after.url === wsUrl(preferred!),
              `the app followed to the preferred relay: ${after.url}`,
            );
            assert(
              after.failovers === before.failovers + 1,
              `one failover: ${after.failovers}`,
            );
          },
        );

        await t.step('and then nothing moves — no flap', async () => {
          const leading = preferred!;
          const failbacks = () =>
            [a, b, c].reduce(
              (sum, relay) => sum + relay.relay.metrics().failbacks,
              0,
            );
          const before = failbacks();
          // Two more failback windows: nothing outranks the top priority,
          // so the set is at rest and the three standbys stay standbys.
          await sleep(base.failbackAfterMs * 2 + 500);
          assert(
            !leading.relay.standby,
            'the preferred process is still the leader',
          );
          assert(
            a.relay.standby && b.relay.standby && c.relay.standby,
            'and the others are still standing by',
          );
          assert(
            failbacks() === before,
            `no further hand-over: ${failbacks()} vs ${before}`,
          );
          assert(
            leading.relay.metrics().failbacks === 0,
            'the leader never yielded to anyone below it',
          );
        });

        await t.step(
          'a standby defers a free slot to a preferred peer',
          async () => {
            // The preferred process stands down; b and c (priority 0) see a
            // free slot with a healthier-placed standby present and leave it
            // to it, so the preferred process is the one that takes it back.
            const stepped = await fetch(
              `http://${preferred!.hostname}:${preferred!.port}/v1/step-down`,
              {
                method: 'POST',
                headers: { authorization: `Bearer ${TOKEN}` },
              },
            );
            assert(stepped.status === 200, `step-down → ${stepped.status}`);
            await until(
              () => !preferred!.relay.standby,
              'the preferred process takes its own slot back',
            );
            assert(
              a.relay.standby && b.relay.standby && c.relay.standby,
              'no lower-priority process raced it for the slot',
            );
            assert(
              [a, b, c].some((relay) => relay.relay.metrics().deferrals > 0),
              `and at least one of them says it deferred: ${
                [a, b, c].map((r) => r.relay.metrics().deferrals).join(',')
              }`,
            );
            assert(
              logs.some((line) => line.includes('deferring to relay')),
              `the log names the process it left the slot to: ${
                logs.filter((l) => l.includes('deferring')).join(' | ')
              }`,
            );
          },
        );

        await t.step(
          'a dead preferred standby does not block acquisition',
          async () => {
            // A fourth process, preferred above everyone, whose database
            // connection is then black-holed: its sessions stay in
            // pg_stat_activity but stop polling, so it goes stale — and a
            // stale peer is neither yielded to nor deferred to.
            const target = new URL(url);
            const tunnel = proxy(
              target.hostname,
              Number(target.port === '' ? 5432 : target.port),
            );
            const tunnelPort = await tunnel.listen();
            const tunnelled = new URL(url);
            tunnelled.port = String(tunnelPort);
            const ghost = await startRelay({
              ...base,
              listen: await listen(),
              url: tunnelled.href,
              priority: 9,
            });
            try {
              assert(ghost.relay.standby, 'the ghost stands by');
              await until(
                () =>
                  a.relay.metrics().peers.some((peer: Loose) =>
                    peer.priority === 9 && peer.fresh
                  ),
                'the set sees it, healthy, at the top priority',
              );
              // Its connection dies without its sessions leaving.
              tunnel.blackhole();
              // The leader stands down for it (it was healthy when the
              // window opened) but it cannot take the slot — and the set
              // must not be left unrelayed.
              await until(
                () =>
                  !preferred!.relay.standby || !a.relay.standby ||
                  !b.relay.standby || !c.relay.standby,
                'a reachable process is leading again',
                30000,
              );
              assert(
                ghost.relay.standby,
                'the black-holed process never took the slot',
              );
              await admin`insert into labels (name) values ('pref-ghost')`;
              await sub.until(
                (rows) => rows.some((row: Loose) => row.name === 'pref-ghost'),
                'and the app is live through whoever leads',
              );
            } finally {
              // The tunnel first: a black hole leaves the ghost's poll
              // queued with nowhere to send its own cancel, so its
              // shutdown — which waits for an attempt in flight — needs
              // the socket to actually die.
              await tunnel.close();
              await ghost.close();
            }
          },
        );

        await t.step(
          'a relay under another database role is seen, never preferred',
          async () => {
            // The requirement the guide states: a set runs as one database
            // role, because `application_name` is public while
            // `state_change` — the health preference decides on — is
            // readable only to the same role or pg_read_all_stats. A relay
            // under another role therefore sees the set but not its
            // health, and says so once per peer.
            const stranger = 'cosmo_pref_stranger';
            await admin.unsafe(`drop role if exists ${stranger}`);
            await admin.unsafe(
              `create role ${stranger} with login replication password 'x'`,
            );
            const asStranger = new URL(url);
            asStranger.username = stranger;
            asStranger.password = 'x';
            const leader = [a, b, c, preferred!].find((relay) =>
              !relay.relay.standby
            )!;
            const failbacksBefore = leader.relay.metrics().failbacks;
            // It stands by (the slot is held) and polls like any standby,
            // so nothing it does depends on the role beyond reading.
            const outsider = await startRelay({
              ...base,
              listen: await listen(),
              url: asStranger.href,
              priority: 0,
            });
            try {
              assert(outsider.relay.standby, 'it stands by beside the set');
              await until(
                () =>
                  logs.some((line) =>
                    line.includes('runs as another database role')
                  ),
                'it says whose health it cannot read',
              );
              const leaderId = leader.relay.metrics().instance;
              const about = logs.filter((line) =>
                line.includes(`relay ${leaderId} (priority`) &&
                line.includes('runs as another database role')
              );
              assert(
                about.length === 1,
                `once per peer, not once per poll: ${about.length}`,
              );
              assert(
                about[0].includes('ignored for preference') &&
                  about[0].includes('pg_read_all_stats'),
                `and names the fix: ${about[0]}`,
              );
              // What it sees of the set: names and priorities, no health.
              const seen = outsider.relay.metrics().peers;
              assert(
                seen.length >= 3 &&
                  seen.every((peer: Loose) =>
                    !peer.readable && !peer.fresh && peer.ageMs === null
                  ),
                `every peer unreadable: ${JSON.stringify(seen)}`,
              );
              assert(
                seen.some((peer: Loose) => peer.priority === 5),
                'the priorities are still public',
              );
              // And the set is unmoved: an unreadable peer is no candidate,
              // and this one does not outrank anyone anyway.
              await sleep(base.failbackAfterMs + 300);
              assert(
                !leader.relay.standby &&
                  leader.relay.metrics().failbacks === failbacksBefore,
                'the leader kept the slot throughout',
              );
            } finally {
              await outsider.close();
              await admin.unsafe(`drop role if exists ${stranger}`);
            }
          },
        );

        await t.step(
          'a standby stops deferring to a peer that never takes the slot',
          async () => {
            // The bound on the deferral (specs/relay-ha.md "Acquisition
            // preference among N"): a preferred process that is up — its
            // probe keeps polling, so it is healthy — but never acquires
            // must not keep the set unrelayed. A phantom session
            // advertising the top priority is exactly that process, and the
            // slot is freed by an explicit step-down rather than a failback
            // so that nobody has already yielded to it and every process
            // defers.
            const idle = phantom(url, {
              priority: 9,
              slot: slotTag(SLOT),
              id: 'feedface',
            });
            const leader = [a, b, c, preferred!].find((relay) =>
              !relay.relay.standby
            )!;
            const deferralsBefore = [a, b, c, preferred!].reduce(
              (sum, relay) => sum + relay.relay.metrics().deferrals,
              0,
            );
            try {
              await idle.start();
              const stepped = await fetch(
                `http://${leader.hostname}:${leader.port}/v1/step-down`,
                {
                  method: 'POST',
                  headers: { authorization: `Bearer ${TOKEN}` },
                },
              );
              assert(stepped.status === 200, `step-down → ${stepped.status}`);
              await until(
                () =>
                  logs.some((line) =>
                    line.includes('did not take the free slot')
                  ),
                'a standby gives up deferring to it',
                30000,
              );
              const gave = logs.filter((line) =>
                line.includes('did not take the free slot')
              );
              assert(
                gave[0].includes('relay feedface (priority 9)'),
                `naming the process it waited for: ${gave[0]}`,
              );
              const deferred = [a, b, c, preferred!].reduce(
                (sum, relay) => sum + relay.relay.metrics().deferrals,
                0,
              ) - deferralsBefore;
              assert(
                deferred > 0,
                `and the deferrals were counted: ${deferred}`,
              );
            } finally {
              await idle.stop();
            }
            // A real process leads again, and the app is live through it.
            await until(
              () => [a, b, c, preferred!].some((relay) => !relay.relay.standby),
              'a real relay leads again',
            );
            await admin`insert into labels (name) values ('pref-idle')`;
            await sub.until(
              (rows) => rows.some((row: Loose) => row.name === 'pref-idle'),
              'and invalidation works through it',
            );
          },
        );

        await t.step(
          'two peers that never take the slot cost two hand-overs, then none',
          async () => {
            // specs/relay-ha.md "Why this cannot ping-pong", 3: a leader
            // remembers **every** instance it handed the slot to in vain.
            // Two phantoms above it are two processes that are up and
            // healthy but never acquire — no REPLICATION, say. Remembering
            // only the last one, the leader alternated between them, one
            // outage per failback period for as long as they stood there.
            // Its own slot, so the set above is not involved.
            const slot = `${SLOT}_stuck`;
            const stuck = (priority: number, id: string) =>
              phantom(url, { priority, slot: slotTag(slot), id });
            const high = stuck(7, 'c0ffee07');
            const next = stuck(5, 'c0ffee05');
            let back: ReturnType<typeof phantom> | undefined;
            const lone = await startRelay({
              ...base,
              listen: await listen(),
              slot,
              priority: 0,
            });
            /** Whom it handed the slot to, in order: the step-down's own
             * line, not the demotion's, which repeats the reason. */
            const handedTo = () =>
              logs.flatMap((line) => {
                const to =
                  /relay (c0ffee0[57]) \(priority \d\) outranks this process \(priority 0\) — handing/
                    .exec(line);
                return to === null ? [] : [to[1]];
              });
            /** Settle into leading, then prove it stays put: a leader that
             * still had a candidate would hand over inside one period. */
            const settled = async (failbacks: number, what: string) => {
              await until(
                () =>
                  lone.relay.metrics().failbacks === failbacks &&
                  !lone.relay.standby,
                what,
                30000,
              );
              await sleep(base.failbackAfterMs * 2 + 500);
              assert(
                !lone.relay.standby &&
                  lone.relay.metrics().failbacks === failbacks,
                `${what}, and no more: ${lone.relay.metrics().failbacks}`,
              );
            };
            try {
              assert(!lone.relay.standby, 'alone on its slot, it leads');
              await high.start();
              await next.start();
              await settled(2, 'it tries both');
              assert(
                handedTo().join() === 'c0ffee07,c0ffee05',
                `the better one first, then the other, each once: ${handedTo()}`,
              );

              // A peer that leaves and comes back is a fresh question: the
              // same instance id, after the leader saw it go. The other one
              // never left, so it stays spent.
              await high.stop();
              await until(
                () =>
                  !lone.relay.metrics().peers.some((peer: Loose) =>
                    peer.id === 'c0ffee07'
                  ),
                'the leader sees it go',
              );
              back = stuck(7, 'c0ffee07');
              await back.start();
              await settled(3, 'it is offered the slot once more');
              assert(
                handedTo().join() === 'c0ffee07,c0ffee05,c0ffee07',
                `to the one that came back: ${handedTo()}`,
              );
            } finally {
              await lone.close();
              await back?.stop();
              await next.stop();
              await high.stop();
              await admin`
              select pg_drop_replication_slot(${slot})
              where exists (
                select 1 from pg_replication_slots where slot_name = ${slot}
              )
            `;
            }
          },
        );

        await t.step(
          'a leader that cannot read the set says so once',
          async () => {
            // Its own slot and its own tunnel, so cutting it leaves the set
            // above alone. The stall timeout is long, so the process is still
            // the leader while its polls fail — which is the only way to
            // reach the leader's own "cannot read" report.
            const target = new URL(url);
            const tunnel = proxy(
              target.hostname,
              Number(target.port === '' ? 5432 : target.port),
            );
            const tunnelPort = await tunnel.listen();
            const tunnelled = new URL(url);
            tunnelled.port = String(tunnelPort);
            const blind = await startRelay({
              ...base,
              listen: await listen(),
              slot: `${SLOT}_blind`,
              url: tunnelled.href,
            });
            try {
              await until(() => !blind.relay.standby, 'it takes its own slot');
              tunnel.cut();
              await until(
                () => logs.some((line) => line.includes('cannot read the set')),
                'the leader reports the failing poll',
              );
              const said = logs.filter((line) =>
                line.includes('cannot read the set')
              ).length;
              assert(said === 1, `once, not once per interval: ${said}`);
            } finally {
              await blind.close();
              await tunnel.close();
              await admin`
              select pg_drop_replication_slot(${`${SLOT}_blind`})
              where exists (
                select 1 from pg_replication_slots
                where slot_name = ${`${SLOT}_blind`}
              )
            `;
            }
          },
        );

        await t.step('failback disabled leaves the leader alone', async () => {
          // A pair of its own: a leader that will not hand over, and a
          // standby that outranks it.
          const held = await startRelay({
            ...base,
            listen: await listen(),
            slot: `${SLOT}_off`,
            priority: 0,
            failbackAfterMs: 0,
          });
          const wants = await startRelay({
            ...base,
            listen: await listen(),
            slot: `${SLOT}_off`,
            priority: 5,
            failbackAfterMs: 0,
          });
          try {
            assert(!held.relay.standby, 'the first took the slot');
            assert(wants.relay.standby, 'the preferred one stands by');
            await until(
              () => held.relay.metrics().peers.length === 1,
              'the leader sees it',
            );
            await sleep(base.failbackAfterMs * 3);
            assert(
              !held.relay.standby && wants.relay.standby,
              'nothing moved: failback is off',
            );
            assert(
              held.relay.metrics().failbacks === 0,
              'and nothing was counted',
            );
            const peers = held.relay.metrics().peers;
            assert(
              peers.length === 1 && peers[0].priority === 5 && peers[0].fresh,
              `the operator can still see what it is declining: ${
                JSON.stringify(peers)
              }`,
            );
          } finally {
            await wants.close();
            await held.close();
            await admin`
              select pg_drop_replication_slot(${`${SLOT}_off`})
              where exists (
                select 1 from pg_replication_slots
                where slot_name = ${`${SLOT}_off`}
              )
            `;
          }
        });

        sub.sub.destroy();
        await preferred?.close();
      } finally {
        for (const client of clients) await client?.$disconnect();
        await c.close();
        await b.close();
        await a.close();
        await admin.end();
      }
    },
  );
});
