// M4 live queries (plans/implementation-plan.md §M4): the acceptance matrix
// from specs/subscriptions.md — invalidation correctness per command ×
// replica-identity mode, equality-index narrowing, streamed-transaction
// aborts, reconnect reset, throttle bounds, and the reactive surfaces —
// against the fork's transaction stream on a real Postgres, driven through
// the full pipeline (pull → generate → createClient).
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  fixtureEntrySource,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Watched {
  type: string;
  args: Loose[];
}

/** Attach to every subscription event; `next()` resolves on the next event
 * of a type from the moment of the call, `quiet()` asserts none arrives. */
function watch(sub: Loose) {
  const events: Watched[] = [];
  const waiters: {
    predicate: (event: Watched) => boolean;
    resolve: (event: Watched) => void;
  }[] = [];
  for (const type of ['data', 'error', 'loading', 'patch', 'destroy']) {
    sub.on(type, (...args: Loose[]) => {
      const event = { type, args };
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
                `timed out waiting for '${type}' (saw: ${
                  events.map((e) => e.type).join(',')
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
    async quiet(type: string, ms: number, label: string): Promise<void> {
      const before = events.filter((e) => e.type === type).length;
      await sleep(ms);
      const after = events.filter((e) => e.type === type).length;
      assert(
        after === before,
        `${label}: expected no '${type}' events, got ${after - before}`,
      );
    },
    count(type: string): number {
      return events.filter((e) => e.type === type).length;
    },
    /** First event of `type`, past or future — for waits that race the
     * action that caused them (transport errors vs. the initial data). */
    seen(type: string, timeoutMs = 8000): Promise<Watched> {
      const past = events.find((e) => e.type === type);
      if (past !== undefined) return Promise.resolve(past);
      return this.next(type, timeoutMs);
    },
  };
}

/** The shared fixture entry, extended for M4: a CustomSql column on the
 * REPLICA IDENTITY FULL table (drives the level-2 'all columns' path). */
function liveEntrySource(importSource: string): string {
  const base = fixtureEntrySource(importSource);
  const marker = 'export interface FriendShip extends FriendShipsBase {}';
  if (!base.includes(marker)) throw new Error('fixture entry drifted');
  return base.replace(
    marker,
    'export interface FriendShip extends FriendShipsBase {\n  noteLength: CustomSql<number>;\n}',
  );
}

Deno.test('M4 live queries', async (t) => {
  await withDatabase(
    'live',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      // A toastable column on the FULL-identity table (TOAST conservatism +
      // level-2 read-set tests); added before pull so the artifact knows it.
      await admin.unsafe('ALTER TABLE friend_ships ADD COLUMN note text');
      const { dir: _dir, metadata } = await generateFixtureArtifacts(
        url,
        liveEntrySource,
      );

      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) =>
                rows.map((row) => row.id * 10),
            },
            mutualFriends: {
              resolve: (rows: { id: number }[], args: { withUserId: number }) =>
                rows.map((row) => row.id + args.withUserId),
            },
          },
        },
        place: {
          expressions: {
            distance: {
              sql: (sql_: Loose, args: { from: unknown }) =>
                sql_`ST_Distance(location, ST_SetSRID(ST_GeomFromGeoJSON(${
                  JSON.stringify(args.from)
                }), 4326)::geography)`,
            },
            nameLength: { sql: (sql_: Loose) => sql_`char_length(name)` },
          },
        },
        friendShip: {
          expressions: {
            noteLength: {
              sql: (sql_: Loose) => sql_`coalesce(char_length(note), 0)`,
            },
          },
        },
      };

      let statements = 0;
      const sql = postgres(url, {
        max: 1,
        debug: () => statements++,
        publications: 'cosmo',
      });
      const client = createClient({
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      }) as Loose;
      // Warm the connection (array-type catalog fetch happens once).
      await client.user.count();

      // A long-lived broad sentinel on `counters` turns "did the stream
      // process everything up to here?" into an awaitable barrier: a
      // counters insert, being the newest transaction, is only reflected in
      // the sentinel after every earlier transaction was consumed.
      let sentinel: Loose;
      let sentinelSeen = -1;
      let counterRows = Number(await client.counter.count());
      const sentinelWaiters: (() => void)[] = [];
      async function syncStream(): Promise<void> {
        await admin`insert into counters default values`;
        counterRows++;
        while (sentinelSeen < counterRows) {
          await Promise.race([
            new Promise<void>((wake) => sentinelWaiters.push(wake)),
            sleep(500),
          ]);
        }
      }

      // ---------------- publication verify: lazy, loud, retriable --------

      await t.step('publication verify is lazy, loud, retriable', async () => {
        const early = watch(client.user.findOne({
          where: { id: 1 },
          subscribe: true,
        }));
        // The initial answer is unconditional — a live query answers first…
        const initial = await early.next('data');
        assert(initial.args[0].id === 1, 'initial data despite no publication');
        // …and the missing publication surfaces as an actionable error.
        const failure = await early.seen('error');
        assertContains(
          (failure.args[0] as Error).message,
          'cosmo subscription-setup --publication cosmo',
        );
        early.sub.destroy();

        // A hand-constructed instance must carry the publications option.
        const bare = postgres(url, { prepare: false });
        const bareClient = createClient({
          connection: bare,
          metadata,
          custom: custom as never,
        }) as Loose;
        const misconfigured = watch(
          bareClient.label.findMany({ subscribe: true }),
        );
        const optionError = await misconfigured.seen('error');
        assertContains(
          (optionError.args[0] as Error).message,
          "publications: 'cosmo'",
        );
        misconfigured.sub.destroy();
        await bare.end();

        // Provision (the CLI owns this — specs/cli.md), then a fresh
        // subscribe retries the transport and goes live.
        const setup = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--publication',
          'cosmo',
        ]);
        assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
        sentinel = client.counter.count({ subscribe: true }) as Loose;
        sentinel.on('data', (n: number) => {
          sentinelSeen = n;
          sentinelWaiters.splice(0).forEach((wake) => wake());
        });
        sentinel.on(
          'error',
          (e: Error) => console.error('sentinel error', e.message),
        );
        // The replication stream races the first writes (a subscriber only
        // joins at the next transaction after the slot is live) — poll until
        // a counters insert provably flowed end-to-end.
        const target = counterRows + 1;
        while (sentinelSeen < target) {
          await admin`insert into counters default values`;
          counterRows++;
          await Promise.race([
            new Promise<void>((wake) => sentinelWaiters.push(wake)),
            sleep(400),
          ]);
        }
        counterRows = Math.max(counterRows, sentinelSeen);
        await sleep(150); // drain trailing sentinel windows
      });

      // ---------------- emit contract ----------------

      await t.step('emit contract: loading → data, 1 statement/refresh', async () => {
        await sleep(120); // let any trailing sentinel window settle
        const before = statements;
        const w = watch(client.comment.count({
          where: { articleId: 1 },
          subscribe: true,
        }));
        const initial = await w.next('data');
        assert(
          statements - before === 1,
          `initial refresh is ONE statement (got ${statements - before})`,
        );
        assert(w.events[0].type === 'loading', 'loading precedes data');
        assert(initial.args[0] === 2, `initial count (got ${initial.args[0]})`);
        assert(initial.args[1] === true, 'settled emit carries last=true');

        const mid = statements;
        await admin`insert into comments (user_id, article_id, content)
                    values (1, 1, 'live one')`;
        const refreshed = await w.next('data');
        assert(refreshed.args[0] === 3, 'count refreshed');
        assert(
          statements - mid === 1,
          `refresh is ONE statement (got ${statements - mid})`,
        );

        // reload(): immediate, bypasses the window, still one statement.
        const reloadMark = statements;
        w.sub.reload();
        const reloaded = await w.next('data');
        assert(reloaded.args[0] === 3, 'reload re-answers');
        assert(statements - reloadMark === 1, 'reload is one statement');

        w.sub.destroy();
        const destroyed = w.events[w.events.length - 1];
        assert(destroyed.type === 'destroy', 'destroy event emitted');
        await admin`delete from comments where content = 'live one'`;
        await w.quiet('data', 200, 'destroyed subscription stays silent');
      });

      // ---------------- level 3: equality narrowing ----------------

      await t.step('equality narrowing routes inserts precisely', async () => {
        await syncStream();
        const one = watch(client.comment.findMany({
          where: { articleId: 1 },
          subscribe: true,
        }));
        const three = watch(client.comment.findMany({
          where: { articleId: 3 },
          subscribe: true,
        }));
        const anyAll = watch(client.comment.findMany({ subscribe: true }));
        await Promise.all([
          one.next('data'),
          three.next('data'),
          anyAll.next('data'),
        ]);

        await admin`insert into comments (user_id, article_id, content)
                    values (2, 3, 'narrow me')`;
        await three.next('data');
        await anyAll.next('data');
        await one.quiet('data', 250, 'non-matching equality subscription');

        // IN predicates join the index with one branch per value.
        const inList = watch(client.payment.findMany({
          where: { status: { in: ['failed', 'disputed'] } },
          subscribe: true,
        }));
        await inList.next('data');
        await admin`insert into payments
                      (user_id, amount, fee, processing_time, settles_at,
                       paid_on, local_ts, status)
                    values (1, 5, 1, '1h', '10:00', '2026-08-01',
                            '2026-08-01T10:00:00', 'settled')`;
        await inList.quiet('data', 250, 'IN miss');
        await admin`insert into payments
                      (user_id, amount, fee, processing_time, settles_at,
                       paid_on, local_ts, status)
                    values (1, 6, 1, '1h', '10:00', '2026-08-01',
                            '2026-08-01T10:00:00', 'disputed')`;
        await inList.next('data');

        // Null predicate values are indexable ({ col: null } ⇒ IS NULL).
        const orphan = watch(client.payment.count({
          where: { userId: null },
          subscribe: true,
        }));
        await orphan.next('data');
        await admin`insert into payments
                      (user_id, amount, fee, processing_time, settles_at,
                       paid_on, local_ts, status)
                    values (1, 7, 1, '1h', '10:00', '2026-08-01',
                            '2026-08-01T10:00:00', 'pending')`;
        await orphan.quiet('data', 250, 'null-pred vs non-null insert');
        await admin`insert into payments
                      (user_id, amount, fee, processing_time, settles_at,
                       paid_on, local_ts, status)
                    values (null, 8, 1, '1h', '10:00', '2026-08-01',
                            '2026-08-01T10:00:00', 'pending')`;
        await orphan.next('data');

        for (const w of [one, three, anyAll, inList, orphan]) w.sub.destroy();
      });

      await t.step('update/delete narrowing follows replica identity', async () => {
        await syncStream();
        // Default identity (PK): a non-identity predicate column may have
        // LEFT the match set invisibly — the subscription must stay a
        // candidate even when the new row misses (doubt ⇒ refresh).
        const one = watch(client.comment.count({
          where: { articleId: 1 },
          subscribe: true,
        }));
        await one.next('data');
        await admin`update comments set content = content || '!'
                    where article_id = 3 and content = 'narrow me'`;
        await one.next('data'); // over-invalidation by design

        // REPLICA IDENTITY USING INDEX (users → email): identity-keyed
        // predicates are precise on delete and across identity changes.
        await admin`insert into users (name, email, tags, settings)
                    values ('Temp', 'temp@x.com', '{}', '{}'),
                           ('Other', 'other@x.com', '{}', '{}')`;
        await syncStream();
        const temp = watch(client.user.count({
          where: { email: 'temp@x.com' },
          withDeleted: true,
          subscribe: true,
        }));
        const other = watch(client.user.count({
          where: { email: 'other@x.com' },
          withDeleted: true,
          subscribe: true,
        }));
        await Promise.all([temp.next('data'), other.next('data')]);

        // Identity change: old key tuple is delivered — both sides precise.
        await admin`update users set email = 'temp2@x.com'
                    where email = 'temp@x.com'`;
        await temp.next('data');
        await other.quiet('data', 250, 'identity-precise update narrowing');

        // Delete: the delivered row is the old key tuple.
        await admin`delete from users where email = 'other@x.com'`;
        await other.next('data');
        await temp.quiet('data', 250, 'identity-precise delete narrowing');

        // REPLICA IDENTITY FULL: complete old rows — precise both sides
        // even on non-identity columns.
        const fs5 = watch(client.friendShip.count({
          where: { userId: 999 },
          subscribe: true,
        }));
        await fs5.next('data');
        await admin`update friend_ships set note = 'x'
                    where user_id = 1 and friend_id = 2`;
        await fs5.quiet('data', 250, 'FULL precision drops non-matching');

        for (const w of [one, temp, other, fs5]) w.sub.destroy();
      });

      await t.step('level 2: column read-sets under FULL + TOAST doubt', async () => {
        await syncStream();
        // Reads only the key columns — an update to `note` verifiably
        // changes nothing it reads: dropped.
        const keysOnly = watch(client.friendShip.findMany({
          select: { userId: true, friendId: true },
          subscribe: true,
        }));
        // Reads the toastable column: an unchanged-TOAST update arrives as
        // `undefined` (unknown ⇒ changed ⇒ candidate).
        const readsNote = watch(client.friendShip.findMany({
          select: { userId: true, note: true },
          subscribe: true,
        }));
        // CustomSql makes the read set unknowable ('all'): always candidate.
        const viaSql = watch(client.friendShip.findMany({
          select: { userId: true, noteLength: true },
          subscribe: true,
        }));
        await Promise.all([
          keysOnly.next('data'),
          readsNote.next('data'),
          viaSql.next('data'),
        ]);

        const big = 'x'.repeat(64) +
          Array.from(
            { length: 4000 },
            () => Math.random().toString(36).slice(2),
          ).join('');
        await admin`update friend_ships set note = ${big}
                    where user_id = 1 and friend_id = 3`;
        await Promise.all([readsNote.next('data'), viaSql.next('data')]);
        keysOnly.events.length = 0;

        // Touch only created_at: the TOASTed note arrives undefined on the
        // new image ⇒ counts as changed ⇒ note-readers stay candidates;
        // key-only readers verifiably read nothing that changed.
        await admin`update friend_ships set created_at = now()
                    where user_id = 1 and friend_id = 3`;
        await Promise.all([readsNote.next('data'), viaSql.next('data')]);
        await keysOnly.quiet(
          'data',
          250,
          'level-2 drop: reads none of the changed columns',
        );

        for (const w of [keysOnly, readsNote, viaSql]) w.sub.destroy();
      });

      await t.step('footprints span embeds; self-reads disable narrowing', async () => {
        await syncStream();
        // where { id } would be indexable — but the self-through include
        // reads users rows the root predicate never filtered, so equality
        // narrowing turns off (any user change refreshes).
        const withFriends = watch(client.user.findOne({
          where: { id: 1 },
          include: { UsersViaFriendShipsUser: { select: { id: true } } },
          subscribe: true,
        }));
        // The plain sibling keeps its equality index.
        const plain = watch(client.user.findOne({
          where: { id: 1 },
          select: { id: true, name: true },
          subscribe: true,
        }));
        await Promise.all([withFriends.next('data'), plain.next('data')]);

        await admin`insert into users (name, email, tags, settings)
                    values ('Zed', 'zed@x.com', '{}', '{}')`;
        await withFriends.next('data');
        await plain.quiet('data', 250, 'root equality still narrows');

        // The join table is in the footprint: a friend_ships change lands.
        await admin`insert into friend_ships (user_id, friend_id)
                    select 1, id from users where email = 'zed@x.com'`;
        await withFriends.next('data');

        // Polymorphic arms are all in the footprint.
        const rev = watch(client.revision.findMany({
          include: { Record: true },
          subscribe: true,
        }));
        await rev.next('data');
        await admin`update videos set title = 'Sailing ships' where id = 1`;
        await rev.next('data');

        for (const w of [withFriends, plain, rev]) w.sub.destroy();
      });

      await t.step('i18n shadow tables are footprint members', async () => {
        await syncStream();
        const translated = watch(client.article.findOne({
          where: { id: 1 },
          select: { id: true, title: true },
          lang: 'bn',
          subscribe: true,
        }));
        const untranslated = watch(client.article.findOne({
          where: { id: 1 },
          select: { id: true, slug: true },
          subscribe: true,
        }));
        const initial = await translated.next('data');
        assert(initial.args[0].title === 'Halo', 'bn title');
        await untranslated.next('data');

        await admin`update articles_i18n set title = 'Halo!'
                    where article_id = 1 and lang = 'bn'`;
        const refreshed = await translated.next('data');
        assert(refreshed.args[0].title === 'Halo!', 'shadow change re-read');
        await untranslated.quiet(
          'data',
          250,
          'shadow-only change misses shadow-free footprints',
        );
        translated.sub.destroy();
        untranslated.sub.destroy();
      });

      await t.step('matviews invalidate via $refresh, not replication', async () => {
        await syncStream();
        const trending = watch(client.trendingArticle.findMany({
          subscribe: true,
        }));
        const first = await trending.next('data');
        const seen = (first.args[0].data as Loose[]).length;
        await admin`insert into articles (user_id, slug, tags)
                    values (1, 'm4-live', '{}')`;
        await trending.quiet('data', 250, 'replication skips matviews');
        await client.trendingArticle.$refresh();
        const after = await trending.next('data');
        assert(
          (after.args[0].data as Loose[]).length === seen + 1,
          '$refresh marks the matview subscription stale',
        );
        trending.sub.destroy();
      });

      sentinel.destroy();
      await sleep(50);
      await sql.end();
      await admin.end();
    },
  );
});
