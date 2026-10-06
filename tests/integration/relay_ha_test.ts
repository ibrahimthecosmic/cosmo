// Relay HA (specs/relay-ha.md): a pair of relay processes taking turns on
// one slot. Both run `--ha`, the slot itself is the lock, and a client
// holding both URLs follows leadership without losing history — the
// acceptance is `resets === 0` across a handover while a write committed
// during the gap still invalidates.
//
// The partition cases are deterministic here because the leader reaches
// Postgres through a TCP proxy the test controls: cutting it takes the
// leader's stream (and its acquisition polls) away without touching the
// standby, and resuming it lets the leader's own reconnect discover that
// the slot has moved (55006) — the fence that stops it serving apps it can
// no longer invalidate.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import net from 'node:net';
import { createClient } from '../../src/mod.ts';
import { startRelay } from '../../src/cli/relay.ts';
import { SUBPROTOCOL, tokenProtocol } from '../../src/client/wire.ts';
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
  timeoutMs = 15000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await sleep(25);
  }
}

/** The first `data` whose rows satisfy `check`, and a count of errors. */
function watch(sub: Loose) {
  const rows: Loose[] = [];
  const errors: Error[] = [];
  sub.on('data', (payload: Loose) => rows.push(payload.data));
  sub.on('error', (error: Error) => errors.push(error));
  return {
    rows,
    errors,
    sub,
    until(check: (rows: Loose) => boolean, what: string, timeoutMs = 15000) {
      return until(
        () => rows.some((seen) => check(seen)),
        what,
        timeoutMs,
      );
    },
  };
}

/** A TCP proxy in front of Postgres: `cut` severs every connection and
 * refuses new ones (the partition), `resume` accepts again. */
function proxy(host: string, port: number) {
  const live = new Set<net.Socket>();
  let accepting = true;
  const server = net.createServer((client) => {
    if (!accepting) {
      client.destroy();
      return;
    }
    const upstream = net.connect(port, host);
    live.add(client);
    live.add(upstream);
    const end = () => {
      live.delete(client);
      live.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', end);
    upstream.on('error', end);
    client.on('close', end);
    upstream.on('close', end);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return {
    listen(): Promise<number> {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve((server.address() as net.AddressInfo).port);
        });
      });
    },
    cut(): void {
      accepting = false;
      for (const socket of live) socket.destroy();
      live.clear();
    },
    /** Stop listening: connections are refused outright (a database that
     * is down) rather than accepted and dropped (a partition), so the
     * driver fails fast and keeps retrying. */
    refuse(): Promise<void> {
      this.cut();
      return new Promise((resolve) => server.close(() => resolve()));
    },
    /** Listen again on the same port. */
    relisten(port: number): Promise<void> {
      accepting = true;
      return new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => resolve());
      });
    },
    resume(): void {
      accepting = true;
    },
    close(): Promise<void> {
      this.cut();
      return new Promise((resolve) => server.close(() => resolve()));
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

/** A raw WebSocket upgrade request, so the refusal can be read as HTTP on
 * either runtime (`fetch` may not send `Connection: Upgrade` at all). */
function upgrade(
  host: string,
  port: number,
  token: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host, () => {
      socket.write(
        `GET /v1/stream HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          `Authorization: Bearer ${token}\r\n` +
          `Connection: Upgrade\r\n` +
          `Upgrade: websocket\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Protocol: ${SUBPROTOCOL}\r\n\r\n`,
      );
    });
    let text = '';
    socket.setTimeout(8000, () => {
      socket.destroy();
      reject(new Error('the relay never answered the upgrade'));
    });
    socket.on('data', (chunk) => {
      text += String(chunk);
      if (text.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(text);
      }
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(text));
  });
}

const TOKEN = 'relay-ha-s3cret';
const SLOT = 'cosmo_relay_ha_e2e';

test('relay HA', async (t) => {
  await withDatabase(
    'relay_ha',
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
        listen: '127.0.0.1:0',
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
        // Long enough that the other process is certainly the one that takes
        // the slot (it polls every 100 ms), short enough to hand it back
        // inside one step.
        stepDownHoldMs: 1000,
      };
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

      await t.step(
        'a slot belonging to another database is a loud start failure',
        async () => {
          const adminUrl = new URL(url);
          adminUrl.pathname = '/postgres';
          const elsewhere = postgres(adminUrl.href, { max: 1 });
          await elsewhere`
            select pg_create_logical_replication_slot('cosmo_relay_ha_other', 'pgoutput')
          `;
          try {
            const handle = await startRelay({
              ...base,
              slot: 'cosmo_relay_ha_other',
            });
            await handle.close();
            throw new Error('expected the foreign slot to be refused');
          } catch (error) {
            assertContains(
              (error as Error).message,
              'replication slot "cosmo_relay_ha_other" belongs to database "postgres", not "cosmo_e2e_relay_ha" — slot names are cluster-wide',
            );
          } finally {
            await elsewhere`
              select pg_drop_replication_slot('cosmo_relay_ha_other')
            `;
            await elsewhere.end();
          }
        },
      );

      await t.step(
        "a slot START_REPLICATION refuses fails the start with Postgres' error",
        async () => {
          // A slot of this database under the name, made by another output
          // plugin: the pre-check passes (free, this database), and the
          // stream's own refusal is the start's failure, not a standby.
          const here = postgres(url, { max: 1 });
          await here`
            select pg_create_logical_replication_slot('cosmo_relay_ha_plugin', 'test_decoding')
          `;
          try {
            const handle = await startRelay({
              ...base,
              slot: 'cosmo_relay_ha_plugin',
            });
            await handle.close();
            throw new Error('expected the test_decoding slot to be refused');
          } catch (error) {
            assertContains((error as Error).message, 'proto_version');
          } finally {
            await here`
              select pg_drop_replication_slot('cosmo_relay_ha_plugin')
            `;
            await here.end();
          }
        },
      );

      await t.step(
        "another database's relay on the same slot name is no peer (B333)",
        async () => {
          // Two apps on two databases that both keep the default
          // publication share `cosmo_relay_cosmo`. The second relay was
          // told to pass --ha, and under --ha the two formed one set: the
          // first stepped down to a process that could never take the slot.
          await withDatabase(
            'relay_ha_other',
            'create table t (id int primary key); create publication cosmo for all tables',
            async (otherUrl) => {
              const other = await startRelay({
                ...base,
                url: otherUrl,
                slot: 'cosmo_relay_ha_shared',
                ha: false,
              });
              try {
                for (const ha of [false, true]) {
                  try {
                    const handle = await startRelay({
                      ...base,
                      slot: 'cosmo_relay_ha_shared',
                      ha,
                      priority: 5,
                    });
                    await handle.close();
                    throw new Error('expected the held foreign slot refused');
                  } catch (error) {
                    assertContains(
                      (error as Error).message,
                      'belongs to database "cosmo_e2e_relay_ha_other", not "cosmo_e2e_relay_ha"',
                    );
                  }
                }
                assert(
                  !other.relay.standby,
                  'the other database keeps its relay',
                );
                assert(
                  other.relay.metrics().peers.length === 0,
                  'and sees no peer in this one',
                );
              } finally {
                await other.close();
                const admin = postgres(otherUrl, { max: 1 });
                await admin`
                  select pg_drop_replication_slot('cosmo_relay_ha_shared')
                `;
                await admin.end();
              }
            },
          );
        },
      );

      await t.step('--ha needs a durable slot', async () => {
        try {
          const handle = await startRelay({ ...base, temporary: true });
          await handle.close();
          throw new Error('expected --ha --temporary to be refused');
        } catch (error) {
          assertContains((error as Error).message, 'needs a durable slot');
        }
      });

      const a = await startRelay(base);
      const b = await startRelay(base);
      const clients: Loose[] = [];
      try {
        await t.step('one process leads, the other stands by', async () => {
          assert(!a.relay.standby, 'the first to start took the slot');
          assert(b.relay.standby, 'the second stood by instead of exiting');
          const health = await http(b, '/healthz');
          assert(health.status === 503, `standby health ${health.status}`);
          const body = await health.json();
          assert(body.role === 'standby', `role ${body.role}`);
          assert(
            typeof body.leaderPid === 'number' && body.leaderPid > 0,
            `the standby names the leader's pid: ${body.leaderPid}`,
          );
          // The upgrade is refused before any WebSocket handshake.
          const refused = await upgrade(b.hostname, b.port, TOKEN);
          assertContains(refused, '503');
          assertContains(refused, 'not leader');
          // A wrong token is still 401, in either role.
          const unauthorized = await fetch(
            `http://${b.hostname}:${b.port}/healthz`,
            { headers: { authorization: 'Bearer wrong' } },
          );
          assert(unauthorized.status === 401, 'authorization comes first');
        });

        const client = makeClient([wsUrl(a), wsUrl(b)]);
        clients.push(client);
        const sub = watch(
          client.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
        );

        await t.step(
          'a client holding both URLs finds the leader',
          async () => {
            await sub.until((rows) => rows.length > 0, 'the first result');
            // A live query always answers first (the initial read is
            // unconditional), so the socket may still be coming up.
            await until(
              () => client.$metrics().live.relay.url !== null,
              'the transport connects',
            );
            assert(
              client.$metrics().live.relay.url === wsUrl(a),
              `connected to the leader, not the standby: ${client.$metrics().live.relay.url}`,
            );
            await admin`insert into labels (name) values ('ha-one')`;
            await sub.until(
              (rows) => rows.some((row: Loose) => row.name === 'ha-one'),
              'a live update through the leader',
            );
          },
        );

        await t.step(
          'a step-down hands the slot over, and takes it back',
          async () => {
            const post = (handle: { hostname: string; port: number }) =>
              fetch(`http://${handle.hostname}:${handle.port}/v1/step-down`, {
                method: 'POST',
                headers: { authorization: `Bearer ${TOKEN}` },
              });
            const before = client.$metrics().live.relay;
            const stepped = await post(a);
            assert(stepped.status === 200, `step-down → ${stepped.status}`);
            const body = await stepped.json();
            assert(body.role === 'standby', `body role ${body.role}`);
            assert(
              typeof body.position === 'string' && body.slot === SLOT,
              `body names the slot and position: ${JSON.stringify(body)}`,
            );
            assert(a.relay.standby, 'it stands by at once, before the reply');
            // Its listener stays up in the standby's role, so an app pointed
            // at that URL alone is told to look elsewhere.
            const refused = await upgrade(a.hostname, a.port, TOKEN);
            assertContains(refused, 'not leader');
            const again = await post(a);
            assert(again.status === 409, `second step-down → ${again.status}`);
            assertContains((await again.json()).error, 'not leader');

            // The hold-off is what makes the *standby* the one that takes it.
            await until(() => !b.relay.standby, 'the standby takes the slot');
            assert(
              a.relay.metrics().demotions === 1 &&
                b.relay.metrics().promotions === 1,
              'one demotion here, one promotion there',
            );
            await admin`insert into labels (name) values ('ha-stepdown')`;
            await sub.until(
              (rows) => rows.some((row: Loose) => row.name === 'ha-stepdown'),
              'the new leader invalidates',
            );
            const moved = client.$metrics().live.relay;
            assert(
              moved.url === wsUrl(b) && moved.failovers === 1,
              `the app followed: ${moved.url}, ${moved.failovers} failover(s)`,
            );
            assert(
              moved.resets === before.resets,
              `a planned handover keeps history (resets: ${moved.resets})`,
            );

            // And back: b steps down while a is already out of its hold, so
            // a is the one that takes the slot and the pair is as it began.
            const back = await post(b);
            assert(back.status === 200, `step-down back → ${back.status}`);
            await admin`insert into labels (name) values ('ha-stepback')`;
            await until(
              () => !a.relay.standby,
              'the first process leads again',
            );
            await sub.until(
              (rows) => rows.some((row: Loose) => row.name === 'ha-stepback'),
              'the write committed during the second handover still lands',
            );
            const home = client.$metrics().live.relay;
            assert(
              home.url === wsUrl(a) && home.failovers === 2,
              `back on the first relay: ${home.url}`,
            );
            assert(
              home.resets === before.resets,
              `and still no reset (${home.resets})`,
            );
            assert(
              a.relay.metrics().promotions === 2 &&
                b.relay.metrics().demotions === 1,
              "the counters tell the same story from the relays' side",
            );
          },
        );

        await t.step(
          'the leader stops, the standby takes over, nothing resets',
          async () => {
            const before = client.$metrics().live.relay;
            assert(before.resets === 0, 'no reset so far');
            await a.close();
            // Committed while nobody is streaming: the slot retains it, and
            // whoever takes over re-decodes it under the takeover grace.
            await admin`insert into labels (name) values ('ha-gap')`;
            await until(() => !b.relay.standby, 'the standby promotes');
            await sub.until(
              (rows) => rows.some((row: Loose) => row.name === 'ha-gap'),
              'the write committed during the handover still invalidates',
            );
            const after = client.$metrics().live.relay;
            assert(
              after.resets === 0,
              `the handover kept history (resets: ${after.resets})`,
            );
            assert(
              after.url === wsUrl(b),
              `moved to the new leader: ${after.url}`,
            );
            assert(
              after.failovers === before.failovers + 1,
              `counted once more than the step-down's two: ${after.failovers}`,
            );
            assert(after.reconnects >= 1, 'and it did reconnect');
            assert(
              b.relay.metrics().promotions === 2 &&
                b.relay.metrics().role === 'leader',
              'the standby is the leader now (its second promotion)',
            );
          },
        );

        // ---- the partition cases, behind a proxy the test controls ----

        const target = new URL(url);
        const tunnel = proxy(
          target.hostname,
          Number(target.port === '' ? 5432 : target.port),
        );
        const tunnelPort = await tunnel.listen();
        const proxied = new URL(url);
        proxied.port = String(tunnelPort);

        let c = await startRelay({ ...base, url: proxied.href });
        let d: Awaited<ReturnType<typeof startRelay>> | undefined;
        try {
          await t.step(
            'a leader whose database is gone stalls, then fences itself',
            async () => {
              // b still holds the slot: hand it over to c, which reaches
              // Postgres only through the tunnel.
              await b.close();
              await until(() => !c.relay.standby, 'c takes the slot');
              d = await startRelay(base);
              assert(d.relay.standby, 'd stands by');

              const app = makeClient([wsUrl(c), wsUrl(d)]);
              clients.push(app);
              const live = watch(
                app.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
              );
              await live.until((rows) => rows.length > 0, 'first result');
              await until(
                () => app.$metrics().live.relay.url !== null,
                'the transport connects',
              );
              assert(
                app.$metrics().live.relay.url === wsUrl(c),
                `connected to the leader: ${app.$metrics().live.relay.url}`,
              );

              // The database goes down (refused, not a black hole), so the
              // driver keeps failing fast and reporting: the stall is armed
              // once, however many errors arrive.
              await tunnel.refuse();
              // Its apps are told at once — the socket is fine, but nothing
              // can be invalidated through it any more.
              await until(
                () =>
                  live.errors.some((error) =>
                    error.message.includes(
                      "the relay's replication stream is down",
                    )
                  ),
                'the app hears the stall',
              );
              assert(
                app.$metrics().live.relay.stalls >= 1,
                'and counts it',
              );

              // d sees the slot free and takes it.
              await until(() => !d!.relay.standby, 'd promotes');

              // c can reach Postgres again — and learns it was replaced.
              await tunnel.relisten(tunnelPort);
              await until(
                () => c.relay.standby,
                'c demotes when it finds the slot held',
              );
              assert(
                logs.some((line) =>
                  line.includes('demoted (the slot is now held by another')
                ),
                `the fence says why it stopped: ${
                  logs.filter((l) => l.includes('demoted')).join(' | ')
                }`,
              );
              // …and which process has it now is the standby poll's news.
              await until(
                () =>
                  logs.some((line) =>
                    /standing by — slot .* is held by pid \d+/.test(line)
                  ),
                'the demoted leader names the new one',
              );

              // The app follows, and keeps working.
              await until(
                () => app.$metrics().live.relay.url === wsUrl(d!),
                'the app moves to the new leader',
              );
              await admin`insert into labels (name) values ('ha-fenced')`;
              await live.until(
                (rows) => rows.some((row: Loose) => row.name === 'ha-fenced'),
                'live again through d',
              );
              live.sub.destroy();
            },
          );

          await t.step(
            'a leader that cannot even ask demotes on the stall timeout',
            async () => {
              // e leads through the tunnel, with a short stall timeout and
              // nothing to hand over to: the timeout is the only signal it
              // can have that it must stop serving.
              await d!.close();
              d = undefined;
              await c.close();
              const e = await startRelay({
                ...base,
                url: proxied.href,
                stallTimeoutMs: 600,
              });
              c = e;
              await until(() => !e.relay.standby, 'e takes the slot');
              const raw = new WebSocket(wsUrl(e), [
                SUBPROTOCOL,
                tokenProtocol(TOKEN),
              ]);
              const closed = new Promise<{ code: number; reason: string }>(
                (resolve) => {
                  raw.onclose = (event) =>
                    resolve({ code: event.code, reason: event.reason });
                },
              );
              raw.onopen = () =>
                raw.send(
                  JSON.stringify({ t: 'hello', since: null, watch: [] }),
                );
              await until(
                () => e.relay.metrics().connections === 1,
                'the app is connected',
              );
              tunnel.cut();
              const event = await closed;
              assert(
                event.code === 1012 && event.reason === 'failover',
                `closed as a failover, not a protocol error: ${event.code} ${event.reason}`,
              );
              assert(e.relay.standby, 'and the process stands by');
              assert(
                logs.some((line) =>
                  line.includes('demoted (no replication stream for')
                ),
                'the timeout is named in the log',
              );

              // Standing by with the database still gone: the poll says so
              // once, not once per interval, and never exits.
              await until(
                () =>
                  logs.some((line) =>
                    line.includes('standing by — cannot take the slot')
                  ),
                'the standby reports a failing poll',
              );

              // A demoted leader can lead again: the poll finds the slot
              // free once the database is reachable.
              tunnel.resume();
              await until(() => !e.relay.standby, 'e re-acquires the slot');
              assert(
                e.relay.metrics().promotions === 2,
                'promotion rebuilt everything from the slot',
              );
            },
          );
          await t.step(
            'a standby shuts down with no stream, and with a poll in flight',
            async () => {
              // Its own tunnel, so cutting it leaves the leader alone.
              const solo = proxy(
                target.hostname,
                Number(target.port === '' ? 5432 : target.port),
              );
              const soloPort = await solo.listen();
              const soloUrl = new URL(url);
              soloUrl.port = String(soloPort);
              const spare = await startRelay({ ...base, url: soloUrl.href });
              try {
                assert(spare.relay.standby, 'it stands by beside the leader');
                // A poll into the black hole neither succeeds nor fails, so
                // shutting down has to wait for one — bounded by the
                // attempt's own cancel (specs/relay-ha.md "Acquisition").
                solo.cut();
                await sleep(250);
                await spare.close();
                assert(
                  logs.some((line) => line.includes('cosmo relay: stopped')),
                  'and it still stops cleanly',
                );
              } finally {
                await solo.close();
              }
            },
          );
        } finally {
          await d?.close();
          await c.close();
          await tunnel.close();
        }
        sub.sub.destroy();
      } finally {
        for (const client of clients) await client.$disconnect();
        await a.close();
        await b.close();
        await admin.end();
      }
    },
  );
});
