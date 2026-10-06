// B22 step 3 — relay-side matching (specs/relay-matching.md): a client that
// opts in registers its footprints and the relay sends stale marks instead
// of rows. The acceptance is parity — the same writes move the same
// subscriptions as they do in `tx` mode, on the same relay, in the same
// run — plus the mechanisms that make it safe: the registration
// acknowledgement, rows mode keeping dynamic-membership precision, replay
// as `tx` frames, and the deduplication that makes N apps cost one match.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { startRelay } from '../../src/cli/relay.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  untilSlotStreaming,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const SLOT = 'cosmo_relay_match_e2e';
const TOKEN = 'match-token';

/** The fixture's Custom columns need resolvers before createClient will
 * build a client at all. */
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
      nameLength: {
        // The race step arms this: a refresh that reads places, then waits
        // on an advisory lock the test holds — so a write can commit after
        // its snapshot and before its rows return, for as long as the test
        // needs (specs/relay-membership.md "The exposure window"). A lock,
        // not a sleep: a sleep made the window a wall-clock bet (B89).
        sql: (sql_: Loose) =>
          slowStatement
            ? sql_`case when pg_advisory_xact_lock_shared(8989) is null
                   then char_length(name) end`
            : sql_`char_length(name)`,
      },
    },
  },
};

let slowStatement = false;
/** The advisory lock key the parked refresh waits on — spelled as a
 * literal in the fragment above, so keep the two in step. */
const RACE_LOCK = 8989;

interface Seen {
  type: string;
  args: Loose[];
}

function watch(sub: Loose, label = 'sub') {
  const events: Seen[] = [];
  const waiters: { ok: (e: Seen) => boolean; resolve: () => void }[] = [];
  for (const type of ['data', 'error', 'loading']) {
    sub.on(type, (...args: Loose[]) => {
      const event = { type, args };
      events.push(event);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].ok(event)) waiters.splice(i, 1)[0].resolve();
      }
    });
  }
  const wait = (ok: (e: Seen) => boolean, why: string, ms = 8000) => {
    if (events.some(ok)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `[${label}] timed out: ${why} (saw ${
                events.map((e) => e.type).join(',')
              })`,
            ),
          ),
        ms,
      );
      waiters.push({
        ok,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  };
  return {
    sub,
    events,
    rows: () => {
      const last = [...events].reverse().find((e) => e.type === 'data');
      return last === undefined ? [] : last.args[0].data;
    },
    count: (type = 'data') => events.filter((e) => e.type === type).length,
    until: (check: (rows: Loose) => boolean, why: string, ms = 8000) =>
      wait((e) => e.type === 'data' && check(e.args[0].data), why, ms),
    next: (type = 'data', ms = 8000) => wait((e) => e.type === type, type, ms),
    /** No further `data` for `ms` — the change was provably not ours. */
    async quiet(ms: number, why: string) {
      const before = this.count();
      await sleep(ms);
      assert(
        this.count() === before,
        `[${label}] ${why}: expected silence, got ${
          this.count() - before
        } more data`,
      );
    },
    /** Wait until one more `data` than now has arrived. */
    async moved(why: string, ms = 8000) {
      const before = this.count();
      await wait(
        (e) => e.type === 'data' && this.count() > before,
        why,
        ms,
      );
    },
  };
}

/** A relay-mode client whose socket is up: `ready` advanced its position.
 * The initial read of a live query is unconditional and does not wait for
 * the transport, so a write issued before this point can commit before the
 * relay knows the connection exists — the relay-mode twin of waiting for a
 * streaming walsender in direct mode. */
function connected(client: Loose, why: string): Promise<void> {
  return until(() => client.$metrics().live.relay.positionLsn !== null, why);
}

async function until(
  check: () => boolean,
  why: string,
  ms = 8000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error(`timed out: ${why}`);
}

test('B22 step 3 relay matching', async (t) => {
  await withDatabase(
    'relay_match',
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
      const relay = await startRelay({
        url,
        publication: 'cosmo',
        listen: '127.0.0.1:0',
        slot: SLOT,
        temporary: false,
        token: TOKEN,
        insecureNoAuth: false,
        replayBytes: 64 * 1024 * 1024,
        socketBytes: 8 * 1024 * 1024,
        // Small, so the B330 step's transaction crosses it; every other
        // step's transactions are a few rows.
        txBytes: 64 * 1024,
        log: (line: string) => logs.push(line),
        positionDelayMs: 100,
        lingerMs: 300,
        graceMs: 500,
      });
      await untilSlotStreaming(admin, SLOT);
      const wsUrl = `ws://127.0.0.1:${relay.port}/v1/stream`;

      const makeClient = (
        matching: boolean,
        extra: Record<string, unknown> = {},
      ) =>
        createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          custom: custom as never,
          subscribe: {
            relay: {
              url: wsUrl,
              token: TOKEN,
              ...(matching ? { matching: true } : {}),
            },
            throttle: 40,
            emitUnchanged: true,
            ...extra,
          },
        }) as Loose;

      const matched = makeClient(true);
      const plain = makeClient(false);

      // One long-lived subscription on `articles` for the whole run: the
      // table then never leaves the relay's decode union, which is what
      // makes the replay step's resume deterministic rather than a race
      // with the linger (specs/relay.md "Resumability").
      const resident = watch(
        matched.article.findMany({ where: { id: -1 }, subscribe: true }),
        'resident',
      );

      try {
        await resident.next();
        await connected(matched, 'the matching client is connected');

        // ---------------- parity ----------------

        await t.step(
          'the same writes move the same subscriptions in both modes',
          async () => {
            const [alice] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('m3-alice', 'm3-alice@x', '{}', '{}') returning id
            `;
            const [bob] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('m3-bob', 'm3-bob@x', '{}', '{}') returning id
            `;
            const query = (client: Loose) =>
              client.article.findMany({
                where: { userId: alice.id },
                orderBy: { id: 'asc' },
                subscribe: true,
              });
            const a = watch(query(matched), 'matched');
            const b = watch(query(plain), 'plain');
            await a.next();
            await b.next();
            await connected(matched, 'the matching client is connected');
            await connected(plain, 'the tx-mode client is connected');
            // The first connect carries the registrations in its `hello`,
            // so the count lands with `ready` rather than synchronously.
            await until(
              () => matched.$metrics().live.relay.registrations >= 1,
              "the relay holds the matching client's registration",
            );

            // A row the query holds: both modes refresh.
            await admin`insert into articles (user_id, slug, tags)
                        values (${alice.id}, 'm3-one', '{}')`;
            await a.until((rows) => rows.length === 1, 'matched sees the row');
            await b.until((rows) => rows.length === 1, 'plain sees the row');

            // A row for another author: the relay proves it is foreign, and
            // so does the in-process matcher — neither refreshes.
            await admin`insert into articles (user_id, slug, tags)
                        values (${bob.id}, 'm3-two', '{}')`;
            await a.quiet(400, "another author's article");
            await b.quiet(1, "another author's article (in-process)");

            // An update to the held row moves both.
            await admin`update articles set slug = 'm3-one-b'
                        where slug = 'm3-one'`;
            await a.until((rows) => rows[0]?.slug === 'm3-one-b', 'matched');
            await b.until((rows) => rows[0]?.slug === 'm3-one-b', 'plain');
            assert(
              a.count() === b.count(),
              `same number of emits: ${a.count()} vs ${b.count()}`,
            );

            const m = matched.$metrics().live.relay;
            assert(m.marksIn > 0, `mark frames arrived (${m.marksIn})`);
            assert(m.marked > 0, `marks arrived (${m.marked})`);
            assert(
              plain.$metrics().live.relay.marksIn === 0,
              'the tx-mode client gets transactions, not marks',
            );
            a.sub.destroy();
            b.sub.destroy();
          },
        );

        // ---------------- the registration gate ----------------

        await t.step(
          'a subscription created on an already-watched table misses nothing',
          async () => {
            const [carol] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('m3-carol', 'm3-carol@x', '{}', '{}') returning id
            `;
            // `articles` is already in this connection's watch set, so only
            // the registration acknowledgement can close the window between
            // the initial read and the relay knowing this query.
            const fresh = watch(
              matched.article.findMany({
                where: { userId: carol.id },
                subscribe: true,
              }),
              'fresh',
            );
            await fresh.next();
            await admin`insert into articles (user_id, slug, tags)
                        values (${carol.id}, 'm3-gate', '{}')`;
            await fresh.until(
              (rows) => rows.length === 1,
              'the change right after the first read still marks it',
            );
            fresh.sub.destroy();
          },
        );

        // ------- membership (specs/relay-membership.md) -------

        await t.step(
          'a query with dynamic membership narrows in the relay',
          async () => {
            const [dave] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('m3-dave', 'm3-dave@x', '{}', '{}') returning id
            `;
            const [article] = await admin<{ id: number }[]>`
              insert into articles (user_id, slug, tags)
              values (${dave.id}, 'm3-membership', '{}') returning id
            `;
            // The include gains membership conjuncts on `comments` after the
            // first refresh, and they travel upstream: the relay matches the
            // busy table too, and no row image crosses for it.
            // The root `where` must not pin the join key, or M6 propagates
            // it as a static conjunct and there is no membership to ship:
            // a prefix match leaves the parent set to the result.
            const w = watch(
              matched.user.findMany({
                where: { name: { startsWith: 'm3-dave' } },
                include: { Comments: true },
                subscribe: true,
              }),
              'membership',
            );
            await w.next();
            await until(
              () => relay.relay.metrics().matching.membership > 0,
              "the relay holds this query's parent keys",
            );
            const before = relay.relay.metrics().matching;
            // A comment by another user is outside the key set: silent —
            // and matched by the relay, which is the point.
            await admin`insert into comments (user_id, article_id, content)
                        values (1, ${article.id}, 'm3-outside')`;
            await w.quiet(400, 'a comment by another user');
            const after = relay.relay.metrics().matching;
            assert(
              after.matched > before.matched,
              'the relay routed it through its own trie',
            );
            assert(
              after.exposures > before.exposures,
              'and answered the floor, for the window this query was not in',
            );
            assert(
              matched.$metrics().live.relay.exposed === 0,
              'which the app dropped, because it was not exposed',
            );
            // One by this user is inside it: it refreshes.
            await admin`insert into comments (user_id, article_id, content)
                        values (${dave.id}, ${article.id}, 'm3-inside')`;
            await w.until(
              (rows) =>
                rows[0]?.Comments?.some((c: Loose) =>
                  c.content === 'm3-inside'
                ) === true,
              'its own comment arrives',
            );
            w.sub.destroy();
          },
        );

        await t.step(
          'a child write during the statement rides an exposure mark',
          async () => {
            // The window the keys upstream have to cover: a child write
            // committed after a refresh's snapshot and before the relay has
            // the key set that refresh produces. Nothing but the relay's
            // exposure mark can route it.
            const [racer] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('m3-not-racer', 'm3-racer@x', '{}', '{}') returning id
            `;
            const [place] = await admin<{ id: number }[]>`
              insert into places (user_id, name, location)
              values (${racer.id}, 'm3 home',
                      ST_GeographyFromText('SRID=4326;POINT(1 1)'))
              returning id
            `;
            // Membership narrows an *update* only where the old image shows
            // the join column (specs/subscription-membership.md): without a
            // complete identity every update on the child table is doubtful
            // and routes anyway, here as elsewhere.
            await admin.unsafe('ALTER TABLE places REPLICA IDENTITY FULL');
            const w = watch(
              matched.user.findMany({
                where: { name: 'm3-racer' },
                include: {
                  Places: {
                    select: { id: true, name: true, nameLength: true },
                  },
                },
                subscribe: true,
              }),
              'race',
            );
            await w.next();
            assert(w.rows().length === 0, 'nobody is m3-racer yet');
            const exposedBefore = matched.$metrics().live.relay.exposed;
            // Session-level, on one reserved connection, so the unlock
            // lands on the session that holds it.
            const lock = await admin.reserve();
            await lock`select pg_advisory_lock(${RACE_LOCK})`;
            let locked = true;
            slowStatement = true;
            try {
              const emits = w.count();
              // The root change brings the parent in, so the refresh is
              // issued with `places.user_id ∈ {}` still registered.
              await admin`update users set name = 'm3-racer'
                          where id = ${racer.id}`;
              // A waiter on the lock is a statement past its snapshot: from
              // here the window is open, and stays open until the unlock.
              const deadline = Date.now() + 12000;
              for (;;) {
                const waiting = await admin`
                  select 1 from pg_locks
                  where locktype = 'advisory' and objid = ${RACE_LOCK}
                    and not granted`;
                if (waiting.length > 0) break;
                if (Date.now() > deadline) {
                  throw new Error('timed out: the refresh never parked');
                }
                await sleep(20);
              }
              await admin`update places set name = 'm3 raced'
                          where id = ${place.id}`;
              // The relay still holds the empty key set — the refresh that
              // replaces it has not returned — so the write can reach the
              // app only as an exposure mark.
              await until(
                () => matched.$metrics().live.relay.exposed > exposedBefore,
                'the child write rode an exposure mark',
                12000,
              );
              slowStatement = false;
              await lock`select pg_advisory_unlock(${RACE_LOCK})`;
              locked = false;
              await until(
                () => w.count() > emits,
                'the parked refresh emitted',
                12000,
              );
              const stale = w.rows();
              assert(
                stale[0]?.Places?.[0]?.name === 'm3 home',
                `the parked statement predates the rename (${
                  JSON.stringify(stale[0]?.Places)
                })`,
              );
              slowStatement = false;
              await w.until(
                (rows) => rows[0]?.Places?.[0]?.name === 'm3 raced',
                'the exposure mark marked a rerun, and it shows the rename',
              );
            } finally {
              slowStatement = false;
              if (locked) await lock`select pg_advisory_unlock(${RACE_LOCK})`;
              lock.release();
            }
            // Settled again: a place of another user is outside the keys.
            await w.quiet(400, 'nothing more');
            await admin`update places set name = 'Berlin M3' where id = 1`;
            await w.quiet(400, 'an outside parent after the resync');
            w.sub.destroy();
            await admin`update places set name = 'Berlin' where id = 1`;
            await admin.unsafe('ALTER TABLE places REPLICA IDENTITY DEFAULT');
          },
        );

        await t.step(
          'one transaction can mark a query through both halves',
          async () => {
            const [fred] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('m3-fred', 'm3-fred@x', '{}', '{}') returning id
            `;
            const [article] = await admin<{ id: number }[]>`
              insert into articles (user_id, slug, tags)
              values (${fred.id}, 'm3-both', '{}') returning id
            `;
            const w = watch(
              matched.user.findMany({
                where: { id: fred.id },
                include: { Comments: true },
                subscribe: true,
              }),
              'both-halves',
            );
            await w.next();
            await sleep(150); // the resync puts `comments` in rows mode
            // `users` is matched by the relay, `comments` by the app: one
            // commit touches both, and the two verdicts merge into one mark.
            await admin.begin(async (tx: Loose) => {
              await tx`update users set name = 'm3-fred-2'
                       where id = ${fred.id}`;
              await tx`insert into comments (user_id, article_id, content)
                       values (${fred.id}, ${article.id}, 'm3-both-halves')`;
            });
            await w.until(
              (rows) =>
                rows[0]?.name === 'm3-fred-2' &&
                rows[0]?.Comments?.some((c: Loose) =>
                    c.content === 'm3-both-halves'
                  ) === true,
              'both halves of the transaction are reflected',
            );
            w.sub.destroy();
          },
        );

        await t.step(
          'a table that loses membership goes back to being matched',
          async () => {
            // With a cap of one, the first refresh registers membership on
            // `comments` (rows mode); a second matching parent puts the hop
            // over the cap, it falls to the floor, and the table goes back to
            // the relay's trie.
            const capped = makeClient(true, { membershipCap: 1 });
            const warns: string[] = [];
            const realWarn = console.warn;
            console.warn = (...parts: unknown[]) => warns.push(parts.join(' '));
            try {
              await admin`insert into users (name, email, tags, settings)
                          values ('m3-cap-one', 'm3-cap1@x', '{}', '{}')`;
              const w = watch(
                capped.user.findMany({
                  where: { name: { startsWith: 'm3-cap-' } },
                  include: { Comments: true },
                  subscribe: true,
                }),
                'capped',
              );
              await w.next();
              await connected(capped, 'the capped client is connected');
              await sleep(150); // membership registered: one parent, one key
              assert(warns.length === 0, 'within the cap, silent');

              await admin`insert into users (name, email, tags, settings)
                          values ('m3-cap-two', 'm3-cap2@x', '{}', '{}')`;
              await w.until(
                (rows) => rows.length === 2,
                'the second parent arrives',
              );
              await until(
                () => warns.length === 1,
                'the hop went over the cap and said so',
              );
              assertContains(warns[0], 'membershipCap (1)');
              // Back at the floor, so the relay matches `comments` again —
              // any comment now refreshes it, which is the floor's contract.
              await admin`insert into comments (user_id, article_id, content)
                          values (1, 1, 'm3-cap-floor')`;
              await w.moved('a floored include refreshes on any write');
              w.sub.destroy();
            } finally {
              console.warn = realWarn;
              await capped.$disconnect();
            }
          },
        );

        await t.step(
          'a keyed mark names the rows a refresh can splice',
          async () => {
            // Keyed refresh needs a complete old image, so give the table
            // one; the relay then proves an update placement-neutral and
            // sends the row's key with the mark (specs/subscriptions.md
            // "Keyed refresh"), which the app splices.
            await admin.unsafe('ALTER TABLE labels REPLICA IDENTITY FULL');
            try {
              const [label] = await admin<{ id: number }[]>`
                insert into labels (name) values ('m3-keyed') returning id
              `;
              const w = watch(
                matched.label.findMany({
                  where: { id: label.id },
                  orderBy: { id: 'asc' },
                  pageSize: 10,
                  subscribe: true,
                }),
                'keyed',
              );
              await w.next();
              await sleep(80);
              await admin`update labels set name = 'm3-keyed-2'
                          where id = ${label.id}`;
              await w.until(
                (rows) => rows[0]?.name === 'm3-keyed-2',
                'the keyed mark refreshed the row',
              );
              assert(
                matched.$metrics().live.keyed > 0,
                'and it was a keyed refresh, not a whole statement',
              );
              w.sub.destroy();
            } finally {
              await admin.unsafe(
                'ALTER TABLE labels REPLICA IDENTITY DEFAULT',
              );
            }
          },
        );

        await t.step(
          'a generated column on the wire matches as an ordinary column',
          async () => {
            // Postgres 18 streams a stored generated column once the
            // publication publishes it (subscription-setup does, backlog
            // B82) — so under FULL both images carry `search`; older servers
            // never stream it. Either way the relay and the in-process
            // matcher agree: a write that moves `search` refreshes a query
            // filtering on it, one that moves nothing a query reads stays
            // quiet. (A search column is never selected — B335.)
            await admin.unsafe('ALTER TABLE videos REPLICA IDENTITY FULL');
            const baseline = relay.relay.metrics().matching;
            try {
              const reads = (client: Loose, where: Loose) =>
                client.video.findMany({
                  where: { id: 1, ...where },
                  select: { id: true, title: true },
                  subscribe: true,
                });
              const title = watch(reads(matched, {}), 'generated-title');
              const filter = { search: { query: 'b82' } };
              const search = watch(
                reads(matched, filter),
                'generated-search',
              );
              const plainSearch = watch(
                reads(plain, filter),
                'generated-search-plain',
              );
              await title.next();
              await search.next();
              await plainSearch.next();
              await sleep(80);
              assert(search.rows().length === 0, 'no b82 yet');
              // `search` reads meta.description; nothing reads meta itself.
              await admin`update videos
                          set meta = '{"description":"b82 at sea"}'
                          where id = 1`;
              await search.until(
                (rows) => rows.length === 1,
                'the relay marked the generated column moving',
              );
              await plainSearch.until(
                (rows) => rows.length === 1,
                'so did the in-process matcher',
              );
              await title.quiet(400, 'a query that reads neither column');
              await admin`update videos
                          set meta = '{"description":"sailing the sea"}'
                          where id = 1`;
              await search.until((rows) => rows.length === 0, 'and back');
              title.sub.destroy();
              search.sub.destroy();
              plainSearch.sub.destroy();
              // The next step counts registrations from where this one
              // found them.
              await until(() => {
                const m = relay.relay.metrics().matching;
                return m.subscriptions === baseline.subscriptions &&
                  m.registrations === baseline.registrations;
              }, "the relay dropped this step's registrations");
            } finally {
              await admin.unsafe(
                'ALTER TABLE videos REPLICA IDENTITY DEFAULT',
              );
            }
          },
        );

        // ---------------- dedup ----------------

        await t.step(
          'two apps asking one question cost one match',
          async () => {
            const before = relay.relay.metrics().matching;
            const second = makeClient(true);
            try {
              const query = (client: Loose) =>
                client.label.findMany({ where: { id: 1 }, subscribe: true });
              const a = watch(query(matched), 'dedup-a');
              const b = watch(query(second), 'dedup-b');
              await a.next();
              await b.next();
              await connected(second, 'the second client is connected');
              await until(() => {
                const m = relay.relay.metrics().matching;
                return m.subscriptions >= 2 && m.connections >= 2;
              }, 'both registrations landed');
              // The second app's question is the first app's question, byte
              // for byte: one more subscription behind the same entry.
              const m = relay.relay.metrics().matching;
              assert(
                m.subscriptions === before.subscriptions + 2 &&
                  m.registrations === before.registrations + 1,
                `dedup: ${
                  m.subscriptions - before.subscriptions
                } subscriptions behind ${
                  m.registrations - before.registrations
                } registration`,
              );
              await admin`update labels set name = 'm3-dedup' where id = 1`;
              await a.until((rows) => rows[0]?.name === 'm3-dedup', 'a moved');
              await b.until((rows) => rows[0]?.name === 'm3-dedup', 'b moved');
              a.sub.destroy();
              b.sub.destroy();
            } finally {
              await second.$disconnect();
            }
          },
        );

        // ---------------- doubt, and replay ----------------

        await t.step(
          'a transaction past txBytes reaches both modes (B330)',
          async () => {
            // One past V8's string limit used to throw at encode, leave
            // every app at its old answer and pin the slot. Past txBytes
            // the relay keeps no rows: its tables go out whole-table.
            const [erin] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('b330-erin', 'b330-erin@x', '{}', '{}') returning id
            `;
            const query = (client: Loose) =>
              client.article.count({
                where: { userId: erin.id },
                subscribe: true,
              });
            const a = watch(query(matched), 'matched');
            const b = watch(query(plain), 'plain');
            await a.next();
            await b.next();
            const before = relay.relay.metrics().oversized;
            await admin`insert into articles (user_id, slug, tags)
                        select ${erin.id}, 'b330-' || n || repeat('x', 100), '{}'
                        from generate_series(1, 2000) n`;
            // A count emits the number itself.
            const counted = (w: Loose) => () =>
              w.events.some((e: Loose) =>
                e.type === 'data' && e.args[0] === 2000
              );
            await until(counted(a), 'matched counts every row');
            await until(counted(b), 'plain counts every row');
            assert(
              relay.relay.metrics().oversized === before + 1,
              'sent whole-table',
            );
            a.sub.destroy();
            b.sub.destroy();
          },
        );

        await t.step('a truncate reaches the floor', async () => {
          const w = watch(
            matched.label.findMany({ where: { id: 1 }, subscribe: true }),
            'truncate',
          );
          await w.next();
          await admin`truncate article_labels, labels restart identity cascade`;
          await w.until((rows) => rows.length === 0, 'truncate marked it');
          w.sub.destroy();
        });

        await t.step(
          'a kicked connection replays as transactions and keeps matching',
          async () => {
            // `articles` has been watched continuously by `resident`, so the
            // relay can prove the connection's `since` is covered.
            await sleep(150); // a position frame, so `since` tracks the head
            const [erin] = await admin<{ id: number }[]>`
              insert into users (name, email, tags, settings)
              values ('m3-erin', 'm3-erin@x', '{}', '{}') returning id
            `;
            const w = watch(
              matched.article.findMany({
                where: { userId: erin.id },
                subscribe: true,
              }),
              'replay',
            );
            await w.next();
            const before = matched.$metrics().live.relay.reconnects;
            const id = relay.relay.metrics().clients.find((c: Loose) =>
              c.watched.includes('public.articles')
            )!.id;
            assert(relay.relay.disconnect(id, 'test'), 'kicked');
            // Committed while it was away: the replay carries it as a `tx`
            // frame, which the app matches with its own registration.
            await admin`insert into articles (user_id, slug, tags)
                        values (${erin.id}, 'm3-replay', '{}')`;
            await w.until(
              (rows) =>
                rows.some((r: Loose) => r.slug === 'm3-replay'),
              'the replayed transaction still marks it',
            );
            await until(
              () => matched.$metrics().live.relay.reconnects > before,
              'reconnected',
            );
            assert(
              matched.$metrics().live.relay.resumed > 0,
              'resumed from the buffer',
            );
            // And matching resumes afterwards.
            await admin`insert into articles (user_id, slug, tags)
                        values (${erin.id}, 'm3-after', '{}')`;
            await w.until(
              (rows) => rows.some((r: Loose) => r.slug === 'm3-after'),
              'live marks again after the reconnect',
            );
            w.sub.destroy();
          },
        );

        await t.step(
          'the read cache rides the same registrations',
          async () => {
            // specs/read-cache.md "Interactions": a cache entry is a
            // registration like any other, so a matching relay evicts it
            // without knowing a cache is behind it.
            const withCache = createClient({
              cache: {
                ...CACHE_OPTIONS,
                reads: { ttl: 60_000, models: ['article'] },
              },
              connection: url,
              metadata,
              custom: custom as never,
              subscribe: {
                relay: { url: wsUrl, token: TOKEN, matching: true },
                throttle: 40,
              },
            }) as Loose;
            try {
              const stats = () => withCache.$metrics().readCache;
              const statements = () =>
                withCache.$metrics().statements.count as number;
              const query = { where: { userId: 1 }, orderBy: { id: 'asc' } };
              for (let attempt = 0; attempt < 400; attempt++) {
                await withCache.article.findMany(query);
                if (stats().admitted > 0) break;
                await sleep(25);
              }
              assert(stats().admitted > 0, 'the relay-mode client admitted');
              const spent = statements();
              await withCache.article.findMany(query);
              assert(statements() === spent, 'and served a hit');

              const evicted = stats().evicted;
              await admin`update articles set slug = slug || '-r' where id = 1`;
              for (let attempt = 0; attempt < 400; attempt++) {
                if (stats().evicted > evicted) break;
                await sleep(25);
              }
              assert(
                stats().evicted > evicted,
                'a mark the relay matched evicted the entry',
              );
              const after = statements();
              await withCache.article.findMany(query);
              assert(statements() > after, 'so the next read ran');
            } finally {
              // $disconnect deregisters the cache's registrations with the
              // relay, which is the half a direct-mode client never exercises.
              await withCache.$disconnect();
            }
          },
        );

        // Every membership resync above went through the delta path — the
        // client asks for it in `hello` and the relay agrees — so this is
        // the end-to-end proof that a swap said as "these keys moved" lands
        // on the registration the app holds (specs/relay-membership.md
        // "The delta"). The steps before it are what checks the *results*
        // are right; this checks they got there the cheap way.
        await t.step('membership swaps travelled as deltas', () => {
          const m = relay.relay.metrics().matching;
          assert(m.deltas > 0, `swaps applied as a delta: ${m.deltas}`);
          assert(
            m.resends === 0,
            'and none of them missed the registration it was diffed against',
          );
          const client = matched.$metrics().live.relay!;
          assert(
            client.deltas === m.deltas,
            `the two sides agree on how many there were (${client.deltas} vs ${m.deltas})`,
          );
          assert(
            client.deltaBytes > 0,
            `and the app recorded the saving (${client.deltaBytes} bytes)`,
          );
          assert(client.resends === 0, 'with nothing asked for again');
        });

        await t.step('the relay reports what it matched', () => {
          const m = relay.relay.metrics().matching;
          assert(m.connections >= 1, 'matching connections');
          assert(m.matched > 0, `changes routed: ${m.matched}`);
          assert(m.marks > 0, `marks produced: ${m.marks}`);
          assert(m.tables > 0, `tables with registrations: ${m.tables}`);
          // The lifecycle log is unchanged by matching.
          assertContains(logs.join('\n'), 'cosmo relay: connection');
        });
      } finally {
        resident.sub.destroy();
        await matched.$disconnect();
        await plain.$disconnect();
        await relay.close();
        // The durable relay slot pins WAL — and the database — until dropped.
        const drop = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--drop-slot',
          SLOT,
        ]);
        assert(drop.code === 0, `drop-slot: ${drop.err}`);
        await admin.end();
      }
    },
  );
});
