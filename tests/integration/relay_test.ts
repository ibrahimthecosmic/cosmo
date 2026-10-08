// B22 step 2 — `cosmo relay` (specs/relay.md): one durable slot per
// database, fanned out over WebSocket to relay-mode clients that hold no
// slot. The relay runs in-process against the scratch database; the steps
// cover the start-time checks, the endpoints and the token, two clients
// with disjoint watch sets, parser parity, the position watermark, a kicked
// connection resuming from the replay buffer, a relay restart that resumes
// (durable slot) or resets (temporary slot), a recreated slot's `reset`
// frame, `$disconnect`, and the CLI command's signal-driven shutdown.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import process from 'node:process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '../../src/mod.ts';
import { startRelay } from '../../src/cli/relay.ts';
import { SUBPROTOCOL, tokenProtocol } from '../../src/client/wire.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  makeProjectDir,
  readFixtureSql,
  readSeedSql,
  runCli,
  slotState,
  untilSlotStreaming,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Watched {
  type: string;
  args: Loose[];
  /** ms since the watch began. */
  at: number;
}

function watch(sub: Loose, label = 'sub') {
  const events: Watched[] = [];
  const started = Date.now();
  const waiters: {
    predicate: (event: Watched) => boolean;
    resolve: (event: Watched) => void;
  }[] = [];
  for (const type of ['data', 'error', 'loading', 'destroy']) {
    sub.on(type, (...args: Loose[]) => {
      const event = { type, args, at: Date.now() - started };
      events.push(event);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(event)) {
          const [waiter] = waiters.splice(i, 1);
          waiter.resolve(event);
        }
      }
    });
  }
  return {
    events,
    sub,
    next(type: string, timeoutMs = 8000): Promise<Watched> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `[${label}] timed out waiting for '${type}' (saw: ${
                  events.map((e) => `${e.type}@${e.at}`).join(',')
                })`,
              ),
            ),
          timeoutMs,
        );
        waiters.push({
          predicate: (event) => event.type === type,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        });
      });
    },
    /** The next `data` whose rows satisfy `check`. */
    until(check: (rows: Loose) => boolean, timeoutMs = 8000): Promise<void> {
      const rowsOf = (event: Watched) => event.args[0].data;
      const past = events.find((e) => e.type === 'data' && check(rowsOf(e)));
      if (past !== undefined) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `[${label}] timed out waiting for matching data (saw ${
                  events.filter((e) => e.type === 'data').length
                } data events)`,
              ),
            ),
          timeoutMs,
        );
        waiters.push({
          predicate: (event) => event.type === 'data' && check(rowsOf(event)),
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    /** How many events of `type` so far. */
    count(type: string): number {
      return events.filter((e) => e.type === type).length;
    },
    /** The first event of `type` past the first `seen` of them — for an
     * event that may already have fired. */
    after(type: string, seen: number, timeoutMs = 8000): Promise<Watched> {
      const past = events.filter((e) => e.type === type)[seen];
      if (past !== undefined) return Promise.resolve(past);
      return this.next(type, timeoutMs);
    },
    async quiet(type: string, ms: number, why: string): Promise<void> {
      const before = events.filter((e) => e.type === type).length;
      await sleep(ms);
      const after = events.filter((e) => e.type === type).length;
      assert(
        after === before,
        `[${label}] ${why}: expected no '${type}' events, got ${
          after - before
        }`,
      );
    },
  };
}

/** Poll `check` until it holds. */
async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await sleep(20);
  }
}

const TOKEN = 'relay-s3cret-42';
const SLOT = 'cosmo_relay_e2e';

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

test('B22 relay', async (t) => {
  await withDatabase(
    'relay',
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
        graceMs: 500,
      };

      // ---------------- start-time checks ----------------

      await t.step('start-time checks are loud and specific', async () => {
        const fails = async (
          overrides: Partial<typeof base>,
          needle: string,
        ) => {
          try {
            const handle = await startRelay({ ...base, ...overrides });
            await handle.close();
            throw new Error(`expected a failure containing ${needle}`);
          } catch (error) {
            assertContains((error as Error).message, needle);
          }
        };
        await fails({ token: null }, 'no token');
        await fails(
          { token: null, insecureNoAuth: true, listen: '0.0.0.0:0' },
          'loopback',
        );
        await fails({ listen: 'nonsense' }, 'host:port');
        await fails({ listen: '127.0.0.1:70000' }, 'out of range');
        await fails({ slot: 'Not-Valid' }, 'not a valid replication slot name');
        await fails(
          { publication: 'nope' },
          'cosmo subscription-setup --publication nope',
        );
      });

      // ---------------- the relay, two clients ----------------

      const relay = await startRelay(base);
      await untilSlotStreaming(admin, SLOT);
      const wsUrl = `ws://127.0.0.1:${relay.port}/v1/stream`;
      const httpUrl = `http://127.0.0.1:${relay.port}`;

      await t.step('a held slot and a taken port are refused', async () => {
        try {
          const second = await startRelay(base);
          await second.close();
          throw new Error('expected the held-slot check to fail');
        } catch (error) {
          assertContains((error as Error).message, 'another relay is running');
        }
        try {
          const second = await startRelay({
            ...base,
            slot: 'cosmo_relay_other',
            listen: `127.0.0.1:${relay.port}`,
          });
          await second.close();
          throw new Error('expected the bind to fail');
        } catch (error) {
          assertContains((error as Error).message, 'cannot listen on');
        }
      });

      await t.step('endpoints: token, healthz, metrics', async () => {
        const anon = await fetch(`${httpUrl}/healthz`);
        assert(anon.status === 401, `anonymous healthz → ${anon.status}`);
        await anon.body?.cancel();
        const headers = { authorization: `Bearer ${TOKEN}` };
        const health = await fetch(`${httpUrl}/healthz`, { headers });
        assert(health.status === 200, `healthz → ${health.status}`);
        const body = await health.json();
        assert(body.slot === SLOT && body.streaming === true, 'healthz body');
        assert(body.connections === 0, 'no connections yet');
        const metrics = await fetch(`${httpUrl}/metrics`, { headers });
        assert(metrics.status === 200, 'metrics status');
        const snapshot = await metrics.json();
        assert(snapshot.replay.frames === 0, 'empty replay buffer');
        assert(typeof snapshot.replay.headLsn === 'string', 'head lsn');
        const missing = await fetch(`${httpUrl}/nope`, { headers });
        assert(missing.status === 404, 'unknown path');
        await missing.body?.cancel();
        const post = await fetch(`${httpUrl}/metrics`, {
          method: 'POST',
          headers,
        });
        assert(post.status === 405, 'POST refused');
        await post.body?.cancel();
        // A scraper asks for text and gets the exposition, with the content
        // type a Prometheus server requires (specs/relay.md "Prometheus").
        const scraped = await fetch(`${httpUrl}/metrics`, {
          headers: { ...headers, accept: 'text/plain;version=0.0.4' },
        });
        assert(scraped.status === 200, 'exposition status');
        assertContains(
          scraped.headers.get('content-type') ?? '',
          'text/plain',
        );
        const exposition = await scraped.text();
        assertContains(exposition, '# TYPE cosmo_relay_leader gauge');
        assertContains(exposition, 'cosmo_relay_streaming 1');
        // …and `fetch`'s own wildcard accept still gets the JSON above.
        const stepDown = await fetch(`${httpUrl}/v1/step-down`, {
          method: 'POST',
          headers,
        });
        assert(stepDown.status === 409, 'step-down without --ha');
        assertContains((await stepDown.json()).error, 'needs --ha');
      });

      await t.step('a binary frame is refused by the listener', async () => {
        const raw = new WebSocket(wsUrl, [SUBPROTOCOL, tokenProtocol(TOKEN)]);
        const closed = new Promise<number>((resolve) => {
          raw.onclose = (event) => resolve(event.code);
        });
        raw.onopen = () => raw.send(new Uint8Array([1, 2, 3]));
        const code = await closed;
        assert(code === 1003, `closed with ${code}`);
      });

      const makeClient = (options: Record<string, unknown> = {}) =>
        createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          custom: custom as never,
          subscribe: {
            relay: { url: wsUrl, token: TOKEN },
            throttle: 40,
            emitUnchanged: true,
            ...options,
          },
        }) as Loose;

      await t.step('relay and slot are exclusive; the URL is checked', () => {
        for (
          const [subscribe, needle] of [
            [{ relay: { url: wsUrl }, slot: 'x' }, 'exclusive'],
            [{ relay: { url: 'not a url' } }, 'is not a URL'],
            [{ relay: { url: 'http://127.0.0.1:1/v1/stream' } }, 'ws://'],
          ] as const
        ) {
          try {
            createClient({
              connection: url,
              metadata,
              custom: custom as never,
              subscribe,
            });
            throw new Error(`expected createClient to reject ${needle}`);
          } catch (error) {
            assertContains((error as Error).message, needle);
          }
        }
      });

      await t.step('a wrong token is one loud error', async () => {
        const bad = makeClient({ relay: { url: wsUrl, token: 'wrong' } });
        const sub = watch(bad.label.findMany({ subscribe: true }), 'bad');
        // A live query always answers first…
        await sub.after('data', 0);
        // …and the transport failure names the relay.
        const failure = await sub.after('error', 0);
        assertContains(
          (failure.args[0] as Error).message,
          'cannot reach the relay',
        );
        sub.sub.destroy();
        await bad.$disconnect();
        const metrics = relay.relay.metrics();
        assert(metrics.connections === 0, 'the refused upgrade left nothing');
      });

      const clientA = makeClient();
      const clientB = makeClient();
      // Warm the pools (array-type catalog fetch happens once).
      await clientA.user.count();
      await clientB.user.count();

      let subA: ReturnType<typeof watch>;
      let subB: ReturnType<typeof watch>;

      await t.step('two clients, disjoint watch sets', async () => {
        subA = watch(clientA.user.findMany({ subscribe: true }), 'A');
        const first = await subA.next('data');
        const before = first.args[0].data.length;
        await until(
          () =>
            relay.relay.metrics().watched.some((w) =>
              w.table === 'public.users'
            ),
          'users in the decode union',
        );
        subB = watch(clientB.label.findMany({ subscribe: true }), 'B');
        await subB.next('data');
        // B's read ran before its stream started, and the start's floor
        // (B194) covers whatever committed in between, users or not: a
        // write before it lands would refresh B once. Its mark is B's
        // first; dropped when B's snapshot covers it, else B reads again —
        // either way B is settled before the write.
        await until(
          () => clientB.$metrics().live.marks >= 1,
          "B's stream started",
        );
        if (clientB.$metrics().live.deduped === 0) await subB.after('data', 1);
        await admin`insert into users (name, email, tags, settings)
                    values ('relayed', 'relayed@x', '{}', '{}')`;
        await subA.until((rows) => rows.length === before + 1);
        await subB.quiet('data', 300, 'B does not watch users');
        await admin`insert into labels (name) values ('via-relay')`;
        await subB.until((rows) =>
          rows.some((r: Loose) => r.name === 'via-relay')
        );
        const metrics = relay.relay.metrics();
        assert(
          metrics.connections === 2,
          `connections: ${metrics.connections}`,
        );
        assert(metrics.transactions >= 2, 'transactions counted');
        assert(metrics.frames >= 2, 'frames counted');
        const a = clientA.$metrics().live.relay;
        assert(a !== null && a.framesIn >= 1, 'framesIn counted');
        assert(a.reconnects === 0 && a.resets === 0, 'no reconnects yet');
        assert(typeof a.positionLsn === 'string', 'position tracked');
      });

      await t.step(
        'parser parity: values decode as the driver would',
        async () => {
          // An equality predicate on an int column routes through the trie
          // only when the wire value decoded to a number. `labels` carries
          // the default (primary-key) identity, so an update's old image
          // names its id and a change to another row is provably foreign.
          const [one, two] = await admin<{ id: number }[]>`
            insert into labels (name) values ('p-one'), ('p-two') returning id
          `;
          const three = watch(
            clientA.label.findMany({ where: { id: one.id }, subscribe: true }),
            'id3',
          );
          await three.next('data');
          await admin`update labels set name = 'three' where id = ${one.id}`;
          await three.until((rows) => rows[0]?.name === 'three');
          await admin`update labels set name = 'four' where id = ${two.id}`;
          await three.quiet('data', 300, 'a change to another row');
          three.sub.destroy();
        },
      );

      await t.step(
        'position frames keep a quiet connection current',
        async () => {
          const before = clientB.$metrics().live.relay.positionLsn;
          await admin`insert into users (name, email, tags, settings)
                    values ('quiet-for-B', 'quiet@x', '{}', '{}')`;
          await subA.until((rows) =>
            rows.some((r: Loose) => r.name === 'quiet-for-B')
          );
          await until(
            () => clientB.$metrics().live.relay.positionLsn !== before,
            'B learns the position without a frame it needed',
          );
        },
      );

      await t.step(
        'a marks-table insert travels as a whole-table mark (B247)',
        async () => {
          // What subscription-setup installed beside the fixture's
          // partitioned models (src/cli/marks.ts), written by hand: the
          // relay decodes it whoever watches, and forwards the table its
          // row names.
          const before = clientB.$metrics().live.marks;
          await admin`insert into __cosmo_marks (schema_name, table_name)
                      values ('public', 'labels')`;
          await until(
            () => clientB.$metrics().live.marks > before,
            'B marked by a mark on labels',
          );
        },
      );

      await t.step('a kicked connection resumes from the buffer', async () => {
        const idA = relay.relay.metrics().clients.find((c) =>
          c.watched.includes('public.users')
        )!.id;
        const errors = subA.count('error');
        assert(relay.relay.disconnect(idA, 'test'), 'kicked');
        const failure = await subA.after('error', errors);
        assertContains(
          (failure.args[0] as Error).message,
          'relay connection lost',
        );
        await admin`insert into users (name, email, tags, settings)
                    values ('after-kick', 'kick@x', '{}', '{}')`;
        await subA.until((rows) =>
          rows.some((r: Loose) =>
            r.name === 'after-kick'
          )
        );
        await until(
          () => clientA.$metrics().live.relay.reconnects === 1,
          'A reconnected',
        );
        const a = clientA.$metrics().live.relay;
        assert(
          a.resumed === 1,
          `resumed from the buffer: ${JSON.stringify(a)}`,
        );
        assert(a.resets === 0, 'no reset');
        assert(
          relay.relay.metrics().disconnects.test === 1,
          'disconnect reason counted',
        );
        assert(relay.relay.disconnect(99999) === false, 'unknown id');
      });

      await t.step('the kick endpoint reaches the same primitive', async () => {
        const headers = { authorization: `Bearer ${TOKEN}` };
        const idB = relay.relay.metrics().clients.find((c) =>
          c.watched.includes('public.labels')
        )!.id;
        const errors = subB.count('error');
        const kicked = await fetch(
          `${httpUrl}/v1/clients/${idB}/disconnect`,
          { method: 'POST', headers },
        );
        assert(kicked.status === 200, `kick → ${kicked.status}`);
        assert(
          (await kicked.json()).disconnected === idB,
          'the body names the connection',
        );
        await subB.after('error', errors);
        await admin`insert into labels (name) values ('after-http-kick')`;
        await subB.until((rows) =>
          rows.some((r: Loose) =>
            r.name === 'after-http-kick'
          )
        );
        const b = clientB.$metrics().live.relay;
        assert(b.reconnects === 1 && b.resets === 0, 'B resumed, nothing lost');
        const gone = await fetch(`${httpUrl}/v1/clients/99999/disconnect`, {
          method: 'POST',
          headers,
        });
        assert(gone.status === 404, 'no such connection');
        await gone.body?.cancel();
        const wrongVerb = await fetch(
          `${httpUrl}/v1/clients/${idB}/disconnect`,
          { headers },
        );
        assert(wrongVerb.status === 405, 'a kick is not a GET');
        await wrongVerb.body?.cancel();
      });

      await t.step('a relay restart on a durable slot resumes', async () => {
        const port = relay.port;
        const errors = subA.count('error');
        await relay.close();
        assertContains(logs.join('\n'), 'cosmo relay: stopped');
        const failure = await subA.after('error', errors);
        assertContains((failure.args[0] as Error).message, 'relay connection');
        // Committed while no relay runs: the slot retains it.
        await admin`insert into users (name, email, tags, settings)
                    values ('while-down', 'down@x', '{}', '{}')`;
        const again = await startRelay({
          ...base,
          listen: `127.0.0.1:${port}`,
          // A reconnects on its backoff schedule; if that lands after the
          // start-up grace, `users` joins the union past the retained insert
          // and the relay soundly answers "not resumed". The suite's 500 ms
          // is too short a promise on a loaded runner.
          graceMs: 10_000,
        });
        try {
          await subA.until((rows) =>
            rows.some((r: Loose) => r.name === 'while-down')
          );
          await until(
            () => clientA.$metrics().live.relay.reconnects === 2,
            'A reconnected to the restarted relay',
          );
          const a = clientA.$metrics().live.relay;
          assert(
            a.resumed === 2,
            `resumed after restart: ${JSON.stringify(a)}`,
          );
          assert(a.resets === 0, 'no reset');
          // The restarted relay's own log: resumed, not created.
          assertContains(logs.join('\n'), `slot ${SLOT} resumed`);
        } finally {
          await again.close();
        }
      });

      await t.step('$disconnect closes the socket', async () => {
        subA.sub.destroy();
        subB.sub.destroy();
        await clientA.$disconnect();
        await clientB.$disconnect();
      });

      // ---------------- temporary slot: resets ----------------

      await t.step(
        'a temporary slot: restart resets, recreation resets',
        async () => {
          const temp = await startRelay({
            ...base,
            temporary: true,
            token: null,
            insecureNoAuth: true,
          });
          let running = temp;
          try {
            await until(
              async () =>
                (await slotState(admin, temp.slot))?.streaming === true,
              'temporary slot streaming',
            );
            assertContains(logs.join('\n'), 'slot postgresjs_');
            const client = makeClient({
              relay: { url: `ws://127.0.0.1:${temp.port}/v1/stream` },
            });
            await client.user.count();
            const sub = watch(client.label.findMany({ subscribe: true }), 'T');
            await sub.next('data');
            await admin`insert into labels (name) values ('temp-1')`;
            await sub.until((rows) =>
              rows.some((r: Loose) => r.name === 'temp-1')
            );

            // The relay's walsender dies: the fork recreates the temporary
            // slot, history is gone, every connection gets `reset`.
            const state = await slotState(admin, temp.slot);
            await admin`select pg_terminate_backend(${state!.activePid})`;
            await until(
              () => client.$metrics().live.relay.resets === 1,
              'reset frame received',
            );
            assertContains(logs.join('\n'), 'recreated — history lost');
            // Everything was marked stale: a refresh follows without a write.
            await sub.next('data');
            await admin`insert into labels (name) values ('temp-2')`;
            await sub.until((rows) =>
              rows.some((r: Loose) => r.name === 'temp-2')
            );

            // Restart the relay: a fresh temporary slot at the current
            // position, so the reconnect cannot resume.
            const port = temp.port;
            const errors = sub.count('error');
            await temp.close();
            await sub.after('error', errors);
            await admin`insert into labels (name) values ('temp-3')`;
            running = await startRelay({
              ...base,
              temporary: true,
              token: null,
              insecureNoAuth: true,
              listen: `127.0.0.1:${port}`,
            });
            await sub.until((rows) =>
              rows.some((r: Loose) => r.name === 'temp-3')
            );
            await until(
              () => client.$metrics().live.relay.reconnects === 1,
              'reconnected to the restarted temporary relay',
            );
            const m = client.$metrics().live.relay;
            assert(m.resumed === 0, `not resumed: ${JSON.stringify(m)}`);
            sub.sub.destroy();
            await client.$disconnect();
          } finally {
            await running.close();
          }
        },
      );

      // ---------------- the CLI command ----------------

      await t.step('cosmo relay runs until a signal', async () => {
        const dir = makeProjectDir();
        writeFileSync(
          join(dir, 'cosmo.json'),
          JSON.stringify({
            url: 'env:RELAY_TEST_URL',
            relay: {
              listen: '127.0.0.1:0',
              slot: 'cosmo_relay_config',
              token: 'env:COSMO_RELAY_TOKEN',
              replayBytes: 1024,
              socketBytes: 1024,
              txBytes: 1024,
              // specs/relay-ha.md, read from the file here and overridden
              // by flags in the run below.
              ha: false,
              acquireInterval: 1000,
              grace: 500,
              takeoverGrace: 2000,
              stallTimeout: 30000,
            },
          }),
        );
        const env = { RELAY_TEST_URL: url, COSMO_RELAY_TOKEN: TOKEN };
        // Config and flag validation, before anything connects.
        const literal = await runCli(['relay', '--token', 'secret'], {
          cwd: dir,
          env,
        });
        assert(literal.code === 2, 'a literal token is refused');
        assertContains(literal.err, 'never the secret itself');
        const bytes = await runCli(['relay', '--replay-bytes', 'x'], {
          cwd: dir,
          env,
        });
        assert(bytes.code === 2, 'a bad byte count is refused');
        assertContains(bytes.err, '--replay-bytes must be a positive integer');
        // A duration past what a timer keeps fired at once (B385).
        for (const flag of ['--stall-timeout', '--failback-after']) {
          const long = await runCli(['relay', flag, '2592000000'], {
            cwd: dir,
            env,
          });
          assert(long.code === 2, `${flag}: a 30-day duration is refused`);
          assertContains(
            long.err,
            `${flag} must be at most 2147483647 (about 24.8 days, the longest a timer runs)`,
          );
        }
        const unset = await runCli(['relay'], {
          cwd: dir,
          env: { ...env, COSMO_RELAY_TOKEN: undefined },
        });
        assert(unset.code === 2, 'an unset token variable is refused');
        assertContains(
          unset.err,
          'relay.token points at env:COSMO_RELAY_TOKEN',
        );
        writeFileSync(
          join(dir, 'literal.json'),
          JSON.stringify({ relay: { token: 'plain' } }),
        );
        const inFile = await runCli(
          ['relay', '--config', join(dir, 'literal.json')],
          { cwd: dir, env },
        );
        assert(inFile.code === 2, 'a literal token in the file is refused');
        assertContains(inFile.err, 'credentials never live in the config file');

        // No config at all: every default, and the loopback-only no-auth
        // form, up to the publication check.
        const bare = await runCli([
          'relay',
          '--url',
          url,
          '--publication',
          'nope',
          '--insecure-no-auth',
          '--temporary',
        ]);
        assert(bare.code === 4, 'stops at the missing publication');
        assertContains(bare.err, 'publication "nope" does not exist');
        // The config's values, up to the same check.
        const fromConfig = await runCli(['relay', '--publication', 'nope'], {
          cwd: dir,
          env,
        });
        assert(fromConfig.code === 4, 'config values, same stop');
        assertContains(fromConfig.err, 'publication "nope" does not exist');

        // The command proper: every flag overriding the file, started, then
        // shut down by SIGTERM.
        const run = runCli([
          'relay',
          '--listen',
          '127.0.0.1:0',
          '--slot',
          'cosmo_relay_cli',
          '--replay-bytes',
          '4096',
          '--socket-bytes',
          '2048',
          '--tx-bytes',
          '1024',
          '--ha',
          '--acquire-interval',
          '200',
          '--grace',
          '300',
          '--takeover-grace',
          '1000',
          '--stall-timeout',
          '5000',
        ], { cwd: dir, env });
        await untilSlotStreaming(admin, 'cosmo_relay_cli');
        process.kill(process.pid, 'SIGTERM');
        const result = await run;
        assert(result.code === 0, `relay exit: ${result.code}\n${result.err}`);
        assertContains(result.err, 'cosmo relay: started listen=127.0.0.1:');
        assertContains(result.err, 'slot=cosmo_relay_cli');
        assertContains(result.err, 'ha=on');
        assertContains(result.err, 'SIGTERM — shutting down');
        assertContains(result.err, 'cosmo relay: stopped');
        const drop = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--drop-slot',
          'cosmo_relay_cli',
        ]);
        assert(drop.code === 0, `drop-slot: ${drop.err}`);
      });

      // The durable relay slot pins WAL until dropped.
      const drop = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--drop-slot',
        SLOT,
      ]);
      assert(drop.code === 0, `drop-slot: ${drop.err}`);
      await admin.end();
    },
  );
});
