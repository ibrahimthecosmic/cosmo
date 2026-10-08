// M4 live queries (plans/history/implementation-plan.md §M4): the acceptance
// matrix from specs/subscriptions.md — invalidation correctness per command ×
// replica-identity mode, equality-index narrowing, streamed-transaction
// aborts, reconnect reset, throttle bounds, and the reactive surfaces —
// against the fork's transaction stream on a real Postgres, driven through
// the full pipeline (pull → generate → createClient).
import { test } from '../runtime.ts';
import process from 'node:process';
import postgres from 'postgres';
import { CosmoError, createClient, type QueryEvent } from '../../src/mod.ts';
import { cacheOf } from '../../src/client/cache.ts';
import { assertThrows, sameValue } from './asserts.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  fixtureEntrySource,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  statementGate,
  untilStreaming,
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
 * of a type from the moment of the call, `atLeast()` on a count reached,
 * `quiet()` asserts none arrives. `budgetMs` is this watcher's default wait —
 * raise it for a client whose statements are deliberately slow. */
/** Every subscription `watch()` wrapped. A step that fails between creating
 * one and destroying it leaves it registered, and a live engine with a
 * registered subscription keeps its replication connection — which, once the
 * scratch database is dropped, reconnects forever and the test process never
 * exits (CI run 35311603267 hung 26 minutes after one failed step). The
 * teardown destroys whatever is left. */
const watched: Loose[] = [];

function watch(sub: Loose, label = 'sub', budgetMs = 8000) {
  watched.push(sub);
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
    next(type: string, timeoutMs = budgetMs): Promise<Watched> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `[${label}] timed out waiting for '${type}' (saw: ${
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
    seen(type: string, timeoutMs = budgetMs): Promise<Watched> {
      const past = events.find((e) => e.type === type);
      if (past !== undefined) return Promise.resolve(past);
      return this.next(type, timeoutMs);
    },
    /** The `n`th event of `type`, past or future. Unlike `next()` this cannot
     * miss an emission that landed before the wait was registered, so a wait
     * that follows a sleep — or any await that lets the event loop run — says
     * "reach this many" instead of "one more from now". */
    async atLeast(
      type: string,
      n: number,
      timeoutMs = budgetMs,
    ): Promise<Watched> {
      const deadline = Date.now() + timeoutMs;
      while (this.count(type) < n) {
        await this.next(type, Math.max(deadline - Date.now(), 0));
      }
      return events.filter((e) => e.type === type)[n - 1];
    },
  };
}

/** The shared fixture entry, extended for M4: a CustomSql column on the
 * REPLICA IDENTITY FULL table (drives the level-2 'all columns' path). */
function liveEntrySource(importSource: string): string {
  const base = fixtureEntrySource(importSource);
  const marker = 'export interface FriendShip extends FriendShipsBase {}';
  if (!base.includes(marker)) throw new Error('fixture entry drifted');
  return base
    .replace(
      marker,
      'export interface FriendShip extends FriendShipsBase {\n  noteLength: CustomSql<number>;\n}\n' +
        // M6: an int8 FK onto the int4 users.id — the decode families differ,
        // so join-key propagation must refuse (specs/subscription-index.md).
        'export interface BigRef extends BigRefsBase {}',
    )
    .replace('  FriendShipsBase,\n', '  BigRefsBase,\n  FriendShipsBase,\n')
    .replace(
      '  label: ModelEntry<Label>;\n',
      '  label: ModelEntry<Label>;\n  bigRef: ModelEntry<BigRef>;\n',
    );
}

test('M4 live queries', async (t) => {
  await withDatabase(
    'live',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      // A toastable column on the FULL-identity table (TOAST conservatism +
      // level-2 read-set tests); added before pull so the artifact knows it.
      await admin.unsafe(
        'ALTER TABLE friend_ships ADD COLUMN note text, ADD COLUMN meta jsonb',
      );
      await admin.unsafe(`UPDATE friend_ships SET meta = '{"k":1}'`);
      await admin.unsafe(
        'CREATE TABLE big_refs (id serial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users (id))',
      );
      const { metadata, metadataPath } = await generateFixtureArtifacts(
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

      // `custom` with a deliberately slow place.nameLength (~0.4s per
      // refresh): keeps a refresh in flight while writes commit around it.
      const slowCustom = {
        ...custom,
        place: {
          expressions: {
            distance: custom.place.expressions.distance,
            nameLength: {
              sql: (sql_: Loose) =>
                sql_`case when pg_sleep(0.4) is null then char_length(name) end`,
            },
          },
        },
        // …and a slow friendShip.noteLength: the FULL-identity table whose
        // wire updates can be count-neutral (the late-joiner step).
        friendShip: {
          expressions: {
            noteLength: {
              sql: (sql_: Loose) =>
                sql_`case when pg_sleep(0.4) is null then coalesce(char_length(note), 0) end`,
            },
          },
        },
      };

      let statements = 0;
      let lastStatement = '';
      const statementLog: string[] = [];
      /** What ran since `mark`, for a failed statement-count pin: an extra
       * statement is only diagnosable by its text. */
      const ranSince = (mark: number) =>
        statementLog.slice(mark).map((q) =>
          q.replace(/\s+/g, ' ').slice(0, 160)
        )
          .join('\n  ');
      const sql = postgres(url, {
        max: 1,
        debug: (_connection: unknown, query: string) => {
          // The engine probes `pg_publication_rel` once per table per
          // transport session to catch a table dropped out of a table-list
          // publication while live (specs/subscriptions.md "Schema drift
          // while live"). It rides the caller's pool, so it shows up here,
          // but it is not part of what any pin below measures: those are
          // about the read path's statement economy — one statement per
          // refresh, twins coalescing, a refresh reusing the compiled text.
          // Excluded for the same reason the array-type fetch is warmed
          // away below; the check itself is pinned in subscription_test.ts
          // ("subscription-setup: a recreated table under a running
          // client").
          if (query.includes('pg_publication_rel')) return;
          statements++;
          lastStatement = query;
          statementLog.push(query);
        },
        publications: 'cosmo',
      });
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        // The M4 matrix observes refreshes through `data` emits, unchanged
        // payloads included — opt out of emit suppression
        // (specs/subscription-index.md; suppress_test.ts pins the default).
        // It also pins the static (M6) floors on include tables, so dynamic
        // membership is off here (specs/subscription-membership.md;
        // membership_test.ts pins the default), and keyed refreshes are off
        // so every invalidation is answered by the whole statement — the
        // share groups, slim flights and late joiners this matrix is about
        // (specs/subscriptions.md "Keyed refresh"; keyed_test.ts pins the
        // default and its interaction with sharing).
        subscribe: {
          throttle: 40,
          emitUnchanged: true,
          membership: false,
          keyedRefreshCap: 0,
        },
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
          cache: CACHE_OPTIONS,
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
          '--metadata',
          metadataPath,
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

      // ---------------- the narrow publication (specs/relay.md "Step 1") --

      await t.step(
        'publication membership: a model the publication misses fails loudly',
        async () => {
          const [{ viaRoot, allTables }] = await admin`
            select pubviaroot as "viaRoot", puballtables as "allTables"
            from pg_publication where pubname = 'cosmo'
          `;
          assert(allTables === false, 'a table list, not FOR ALL TABLES');
          assert(viaRoot === true, 'publish_via_partition_root is on');
          // Membership is read when a client's transport starts: a model the
          // publication misses at that point is the "added a model, forgot
          // subscription-setup" case.
          await admin`alter publication cosmo drop table labels`;
          const fresh = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            custom: custom as never,
            subscribe: { throttle: 30 },
          }) as Loose;
          const lonely = watch(fresh.label.findMany({ subscribe: true }));
          // The initial answer is unconditional…
          await lonely.next('data');
          // …and the missing table is one actionable error.
          const failure = await lonely.seen('error');
          assertContains(
            (failure.args[0] as Error).message,
            'publication "cosmo" does not cover "public.labels"',
          );
          assertContains(
            (failure.args[0] as Error).message,
            'cosmo subscription-setup --publication cosmo',
          );
          // A model on a published table is unaffected.
          const fine = watch(fresh.payment.count({ subscribe: true }));
          await fine.next('data');
          await fine.quiet('error', 200, 'published tables pass');
          fine.sub.destroy();
          lonely.sub.destroy();
          // Reconciling puts the table back; the same client re-checks the
          // doubtful table on the next subscribe and goes live.
          const setup = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--metadata',
            metadataPath,
          ]);
          assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
          assertContains(setup.out, 'public.labels → added');
          const again = watch(fresh.label.count({ subscribe: true }));
          await again.next('data');
          const before = again.count('data');
          let n = 0;
          while (again.count('data') === before) {
            await admin`insert into labels (name) values (${
              'republished-' + n++
            })`;
            await sleep(250);
            assert(n < 30, 'republished table never went live');
          }
          await again.quiet('error', 200, 'no error once published');
          again.sub.destroy();
          await fresh.$disconnect();
        },
      );

      await t.step(
        'partitioned model: leaf changes arrive under the parent',
        async () => {
          const w = watch(client.pageView.count({ subscribe: true }));
          const before = (await w.next('data')).args[0] as number;
          await admin`insert into page_views (occurred_at, path)
                    values ('2026-06-01', '/relay')`;
          const after = await w.next('data');
          assert(after.args[0] === before + 1, 'partition insert refreshed');
          w.sub.destroy();
        },
      );

      await t.step(
        'materialized view: outside the publication, refreshed by $refresh',
        async () => {
          const w = watch(client.trendingArticle.count({ subscribe: true }));
          await w.next('data');
          // Not a publishable table: no membership check, no error.
          await w.quiet('error', 200, 'matview needs no publication entry');
          await client.trendingArticle.$refresh();
          await w.next('data');
          w.sub.destroy();
        },
      );

      // ---------------- statement cache (specs/statement-cache.md) --------

      await t.step(
        'statement cache: refreshes hit after the first compile',
        async () => {
          const cache = cacheOf(client)!;
          const w = watch(client.comment.findMany({
            where: { articleId: 2 },
            select: { id: true, content: true },
            orderBy: { id: 'asc' },
            subscribe: true,
          }));
          const initial = await w.next('data');
          const initialText = lastStatement;
          const before = (initial.args[0] as { data: unknown[] }).data.length;
          const { compiles, hits } = { ...cache.stats };
          await admin`insert into comments (user_id, article_id, content)
                    values (1, 2, 'cached refresh')`;
          const refreshed = await w.next('data');
          assert(
            (refreshed.args[0] as { data: unknown[] }).data.length ===
              before + 1,
            'refresh delivered the new row',
          );
          assert(
            cache.stats.compiles === compiles,
            `refresh compiled nothing (compiles ${compiles} → ${cache.stats.compiles})`,
          );
          assert(cache.stats.hits > hits, 'refresh was a cache hit');
          assert(
            lastStatement === initialText,
            'refresh statement text is identical to the first',
          );
          w.sub.destroy();
          await admin`delete from comments where content = 'cached refresh'`;
        },
      );

      // ---------------- emit contract ----------------

      await t.step(
        'emit contract: loading → data, 1 statement/refresh',
        async () => {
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
          assert(
            initial.args[0] === 2,
            `initial count (got ${initial.args[0]})`,
          );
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
        },
      );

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
        await Promise.all([three.next('data'), anyAll.next('data')]);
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

      await t.step(
        'update/delete narrowing follows replica identity',
        async () => {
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
        },
      );

      await t.step(
        'level 2: column read-sets under FULL + TOAST doubt',
        async () => {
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
        },
      );

      await t.step(
        'footprints span embeds; self-reads disable narrowing',
        async () => {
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

          // The join table is in the footprint — narrowed to the near join
          // column by the pinned root (specs/subscription-index.md "Include
          // precision"): UsersViaFriendShipsUser joins on friend_id, so a row
          // user 1 *owns* is provably outside the include, while a row
          // pointing at user 1 lands.
          await admin`insert into friend_ships (user_id, friend_id)
                    select 1, id from users where email = 'zed@x.com'`;
          await withFriends.quiet(
            'data',
            250,
            'join-key propagation on the join table',
          );
          await admin`insert into friend_ships (user_id, friend_id)
                    select id, 1 from users where email = 'zed@x.com'`;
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
        },
      );

      await t.step(
        'pageSize-0 embeds keep their tables in the footprint',
        async () => {
          await syncStream();
          // The embed compiles to a constant '[]', but a patch could raise
          // the page size (specs/query-compilation.md edge cases) — the
          // relation's tables still invalidate.
          const direct = watch(
            client.user.findOne({
              where: { id: 1 },
              include: { Articles: { pageSize: 0 } },
              subscribe: true,
            }),
            'direct-ps0',
          );
          const through = watch(
            client.user.findOne({
              where: { id: 1 },
              include: { UsersViaFriendShipsUser: { pageSize: 0 } },
              subscribe: true,
            }),
            'through-ps0',
          );
          await Promise.all([direct.next('data'), through.next('data')]);
          await admin`insert into articles (user_id, slug, tags, created_at)
                    values (1, 'ps0', '{}', now())`;
          await direct.next('data');
          await admin`insert into friend_ships (user_id, friend_id)
                    select 2, id from users where email = 'zed@x.com'`;
          await through.next('data');
          direct.sub.destroy();
          through.sub.destroy();
          // Leave later steps' data untouched.
          await admin`delete from articles where slug = 'ps0'`;
          await admin`delete from friend_ships
                    where user_id = 2
                      and friend_id = (select id from users where email = 'zed@x.com')`;
        },
      );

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
        // Two independent subscriptions' first reads race each other on the
        // pool, so either `data` can land first and the second wait would
        // miss an emission that already happened. `seen()` is the wait that
        // cannot: it takes the emission itself, past or future.
        const initial = await translated.seen('data');
        assert(initial.args[0].title === 'Halo', 'bn title');
        await untranslated.seen('data');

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

      await t.step(
        'matviews invalidate via $refresh, not replication',
        async () => {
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
        },
      );

      await t.step(
        'throttle: trailing edge, coalescing, last flag',
        async () => {
          await syncStream();
          // Per-subscription override widens the window (specs/subscriptions.md
          // knob surface).
          const slow = watch(client.comment.count({
            where: { articleId: 1 },
            subscribe: { throttle: 300 },
          }));
          await slow.seen('data');
          const baseline = slow.count('data');
          // Sustained writes: one refresh per window, not one per write.
          for (let i = 0; i < 6; i++) {
            await admin`insert into comments (user_id, article_id, content)
                      values (1, 1, ${'burst ' + i})`;
            await sleep(30);
          }
          // Wait on the cause, not the clock: the settled emit that reflects
          // every write. Slow replication on a loaded runner stretches the
          // burst over more windows than the writes took; that changes how
          // many refreshes ran, never whether they coalesced.
          const deadline = Date.now() + 8000;
          const lastData = () =>
            slow.events.filter((e) => e.type === 'data').pop()!;
          while (!(lastData().args[0] >= 8 && lastData().args[1] === true)) {
            await slow.next('data', Math.max(deadline - Date.now(), 0));
          }
          const emits = slow.count('data') - baseline;
          assert(
            emits >= 1 && emits < 6,
            `6 writes coalesce into fewer refreshes than writes (got ${emits})`,
          );
          const finalEmit = lastData();
          assert(
            finalEmit.args[1] === true,
            'final emit is settled (last=true)',
          );
          assert(finalEmit.args[0] >= 8, 'final emit reflects all writes');
          // Not pinned here: that a mid-burst emit carries last=false. It
          // does only when the next write reached the stream before the emit
          // went out, and a loaded runner's replication lag can deliver it
          // after (seen as `2/true 7/true 8/true`, each emit truthfully
          // settled). live_engine_test.ts pins the flag deterministically.
          slow.sub.destroy();
          await admin`delete from comments where content like 'burst %'`;
        },
      );

      await t.step('refresh concurrency is capped per client', async () => {
        await syncStream();
        // concurrency: 1 — the second stale refresh waits for the slot.
        const capped = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          custom: custom as never,
          subscribe: { throttle: 30, concurrency: 1, emitUnchanged: true },
        }) as Loose;
        const a = watch(capped.label.count({ subscribe: true }));
        const b = watch(capped.label.findMany({ subscribe: true }));
        await Promise.all([a.seen('data'), b.seen('data')]);
        // This client's own replication stream races the write — poll until
        // both stale refreshes flowed through the single slot.
        const aBefore = a.count('data');
        const bBefore = b.count('data');
        let n = 0;
        while (a.count('data') === aBefore || b.count('data') === bBefore) {
          await admin`insert into labels (name) values (${'cap-' + n++})`;
          await sleep(250);
          assert(n < 30, 'capped client never went live');
        }
        a.sub.destroy();
        b.sub.destroy();
        await capped.$execute.end();
      });

      await t.step('PaginatedResult: pages, count, navigation', async () => {
        await syncStream();
        await admin`insert into labels (name)
                    select 'page-' || i from generate_series(1, 7) i`;
        const w = watch(client.label.findMany({
          orderBy: { name: 'asc' },
          where: { name: { startsWith: 'page-' } },
          pageSize: 3,
          subscribe: true,
        }));
        const first = await w.seen('data');
        assert(first.args[0].count === 7, 'count rides the same statement');
        assert(first.args[0].data.length === 3, 'page slice');
        assert(w.sub.page === 1 && w.sub.pages === 3, 'pages derived');
        assert(w.sub.count === 7, 'count property');
        assert(w.sub.hasNext === true && w.sub.hasPrev === false, 'edges');
        assert(w.sub.pageSize === 3, 'pageSize property');

        w.sub.next();
        const second = await w.next('data');
        assert(w.sub.page === 2 && w.sub.hasPrev === true, 'next() moved');
        assert(second.args[0].data[0].name === 'page-4', 'second page rows');

        w.sub.last();
        const lastPage = await w.next('data');
        assert(w.sub.page === 3 && w.sub.hasNext === false, 'last()');
        assert(lastPage.args[0].data.length === 1, 'tail page');
        w.sub.next(); // no-op at the edge
        w.sub.first();
        await w.next('data');
        assert(w.sub.page === 1, 'first()');
        w.sub.prev(); // no-op at the edge

        // An out-of-range page still reports the true count (the wrapper
        // reads the unlimited CTE for count even when the slice is empty).
        w.sub.jump(9);
        const empty = await w.next('data');
        assert(empty.args[0].data.length === 0, 'beyond-range page is empty');
        assert(empty.args[0].count === 7, 'count still known on empty page');

        // Live count shift: a matching insert refreshes rows AND count.
        w.sub.jump(3);
        await w.next('data');
        await admin`insert into labels (name) values ('page-8')`;
        const grown = await w.next('data');
        assert(grown.args[0].count === 8, 'count refreshed live');
        assert(w.sub.pages === 3, 'pages recomputed');

        // jump misuse
        let threw = '';
        try {
          w.sub.jump(0);
        } catch (error) {
          threw = (error as Error).message;
        }
        assert(threw.includes('1-based'), 'jump(0) rejected');

        // No pageSize: one page holding everything, count = rows.
        const all = watch(client.label.findMany({ subscribe: true }));
        const allData = await all.seen('data');
        assert(
          all.sub.pages === 1 && all.sub.pageSize === Infinity,
          'single page',
        );
        assert(
          allData.args[0].count === allData.args[0].data.length,
          'count equals data length without pageSize',
        );

        w.sub.destroy();
        all.sub.destroy();
      });

      await t.step(
        'PaginatedResult with subscribe: { count: false } (B233)',
        async () => {
          // The labels `page-1`…`page-8` from the step above.
          const w = watch(client.label.findMany({
            orderBy: { name: 'asc' },
            where: { name: { startsWith: 'page-' } },
            pageSize: 3,
            subscribe: { count: false },
          }));
          const first = await w.seen('data');
          assert(!('count' in first.args[0]), 'no total in the payload');
          assert(first.args[0].data.length === 3, 'the page alone');
          assert(
            w.sub.hasNext === true && w.sub.hasPrev === false,
            'hasNext from the peek row',
          );
          w.sub.jump(3);
          const third = await w.next('data');
          assert(
            third.args[0].data.map((row: Loose) => row.name).join() ===
              'page-7,page-8',
            'the peek row never reaches the page',
          );
          assert(w.sub.hasNext === false, 'nothing past the last page');
          await admin`insert into labels (name) values ('page-9')`;
          const full = await w.next('data');
          assert(full.args[0].data.length === 3, 'the page filled');
          assert(w.sub.hasNext === false, 'still nothing past it');
          await admin`insert into labels (name) values ('page-99')`;
          await w.next('data');
          assert(w.sub.hasNext === true, 'a row past the page');
          await assertThrows(
            () => w.sub.last(),
            'last() needs the total',
            'last() refused',
          );
          w.sub.destroy();
          await admin`delete from labels where name in ('page-9', 'page-99')`;

          // Two members of one share group with different selects: each
          // payload is pruned to its own projection.
          const narrow = watch(client.label.findMany({
            select: { name: true },
            orderBy: { name: 'asc' },
            pageSize: 2,
            subscribe: { count: false },
          }));
          const wide = watch(client.label.findMany({
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
            pageSize: 2,
            subscribe: { count: false },
          }));
          const [n, w2] = await Promise.all([
            narrow.seen('data'),
            wide.seen('data'),
          ]);
          assert(
            Object.keys(n.args[0].data[0]).join() === 'name' &&
              Object.keys(w2.args[0].data[0]).sort().join() === 'id,name' &&
              !('count' in n.args[0]),
            'each member sees its own projection, and no total',
          );
          narrow.sub.destroy();
          wide.sub.destroy();

          const all = watch(
            client.label.findMany({ subscribe: { count: false } }),
          );
          await all.seen('data');
          assert(all.sub.hasNext === false, 'one page without pageSize');
          all.sub.destroy();

          const loose = client as Loose;
          await assertThrows(
            () =>
              loose.label.findOne({
                where: { id: 1 },
                subscribe: { count: false },
              }),
            'a live findOne has no total',
            'findOne refuses the knob',
          );
          await assertThrows(
            () =>
              loose.label.findMany({
                cursor: { id: 1 },
                take: 2,
                orderBy: { id: 'asc' },
                subscribe: { count: false },
              }),
            'a live cursor findMany has no total',
            'the cursor surface refuses it',
          );
          await assertThrows(
            () => loose.label.findMany({ subscribe: { count: 'no' } }),
            'subscribe.count must be true or false, got "no"',
            'a non-boolean',
          );
        },
      );

      await t.step(
        'count reuse: count-neutral refreshes run the page slice alone',
        async () => {
          await syncStream();
          // friend_ships is REPLICA IDENTITY FULL, so the wire says which
          // columns an update changed. The query filters on user_id and
          // orders by friend_id; `note` is projection only.
          const TOTAL = ') as n, pg_current_snapshot()';
          const w = watch(
            client.friendShip.findMany({
              where: { userId: 1 },
              orderBy: { friendId: 'asc' },
              select: { userId: true, friendId: true, note: true },
              pageSize: 2,
              subscribe: true,
            }),
            'reuse',
          );
          const initial = await w.seen('data');
          const total = initial.args[0].count as number;
          assert(total >= 2, 'seeded friendships of user 1');
          assert(lastStatement.includes(TOTAL), 'initial run counts');
          const reusedBefore = client.$metrics().live.countsReused;

          // A note change cannot move the total: the refresh runs without
          // count(*) and reports the previous one.
          await admin`update friend_ships set note = 'reuse-1'
                      where user_id = 1 and friend_id = 2`;
          const slim = await w.next('data');
          assert(slim.args[0].count === total, 'total carried over');
          assert(
            slim.args[0].data.some((row: Loose) => row.note === 'reuse-1'),
            'the page itself is fresh',
          );
          assert(
            !lastStatement.includes(TOTAL),
            `slice-only statement, got: ${lastStatement}`,
          );
          assert(
            client.$metrics().live.countsReused === reusedBefore + 1,
            'the reuse is counted',
          );

          // A delete may move the total: the full statement runs again and
          // the count follows.
          await admin`delete from friend_ships
                      where user_id = 1 and friend_id = 2`;
          const shrunk = await w.next('data');
          assert(shrunk.args[0].count === total - 1, 'count re-counted');
          assert(lastStatement.includes(TOTAL), 'full statement');
          await admin`insert into friend_ships (user_id, friend_id, note)
                      values (1, 2, 'reuse-1')`;
          const restored = await w.next('data');
          assert(restored.args[0].count === total, 'count back');

          // A change on a filter column is never neutral, even as an update.
          await admin`update friend_ships set user_id = 3
                      where user_id = 1 and friend_id = 2`;
          const moved = await w.next('data');
          assert(moved.args[0].count === total - 1, 'row left the filter');
          assert(lastStatement.includes(TOTAL), 'filter column ⇒ full');
          await admin`update friend_ships set user_id = 1
                      where user_id = 3 and friend_id = 2`;
          const back = await w.next('data');
          assert(back.args[0].count === total, 'row returned, re-counted');

          // groupBy reuses its group total the same way: count(note) reads
          // the column as an aggregate argument, so a note change reaches
          // the subscription but cannot move the set of groups (by user_id).
          const groups = watch(
            client.friendShip.groupBy({
              by: ['userId'],
              _count: { _all: true, note: true },
              orderBy: { userId: 'asc' },
              pageSize: 5,
              subscribe: true,
            }),
            'reuseGroups',
          );
          const initialGroups = await groups.seen('data');
          const groupTotal = initialGroups.args[0].count as number;
          const reusedBoth = client.$metrics().live.countsReused;
          await admin`update friend_ships set note = 'reuse-2'
                      where user_id = 1 and friend_id = 2`;
          const [slimAgain, slimGroups] = await Promise.all([
            w.next('data'),
            groups.next('data'),
          ]);
          assert(slimAgain.args[0].count === total, 'list total kept');
          assert(slimGroups.args[0].count === groupTotal, 'group total kept');
          assert(
            slimGroups.args[0].data.find((g: Loose) => g.userId === 1)._count
              .note >= 1,
            'group aggregates are fresh',
          );
          assert(
            client.$metrics().live.countsReused === reusedBoth + 2,
            'both paginated refreshes reused their totals',
          );

          w.sub.destroy();
          groups.sub.destroy();
        },
      );

      await t.step(
        'redundant marks: a transaction the refresh already saw is dropped',
        async () => {
          await syncStream();
          // concurrency: 1 with a hog held at a gate keeps the target's
          // refresh waiting for the slot while a second write commits; the
          // target's eventual statement sees both writes, so the mark the
          // second one placed mid-flight is redundant — no follow-up window.
          const gate = statementGate(url, 151);
          const gatedCustom = {
            ...custom,
            place: {
              expressions: {
                distance: custom.place.expressions.distance,
                nameLength: {
                  sql: (sql_: Loose) =>
                    sql_`case when pg_advisory_xact_lock_shared(151) is null then char_length(name) end`,
                },
              },
            },
          };
          const gated = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            custom: gatedCustom as never,
            subscribe: { throttle: 30, concurrency: 1, emitUnchanged: true },
          }) as Loose;
          const hog = watch(
            gated.place.findOne({
              where: { id: { gt: 0 } },
              orderBy: { id: 'asc' },
              select: { id: true, nameLength: true },
              subscribe: true,
            }),
            'hog',
          );
          const target = watch(
            gated.label.findMany({
              where: { name: { startsWith: 'dedup-' } },
              orderBy: { name: 'asc' },
              subscribe: true,
            }),
            'target',
          );
          await Promise.all([hog.seen('data'), target.seen('data')]);
          // This client's stream races the first write — poll until live.
          {
            const before = target.count('data');
            let n = 0;
            while (target.count('data') === before) {
              await admin`insert into labels (name)
                          values (${'dedup-warm-' + n++})`;
              await sleep(250);
              assert(n < 30, 'gated client never went live');
            }
            await sleep(500); // its follow-up windows settle
          }
          const dedupedBefore = gated.$metrics().live.deduped;
          const before = target.count('data');
          /** Run a write and wait until its mark reached the client. */
          const marked = async (write: () => Promise<unknown>) => {
            const before = gated.$metrics().live.marks;
            await write();
            for (let i = 0; gated.$metrics().live.marks === before; i++) {
              assert(i < 400, 'the write never marked a subscription');
              await sleep(25);
            }
          };
          // Occupy the only slot until the gate opens.
          await gate.shut();
          let emitted: Loose;
          try {
            await admin`insert into places (name, location)
                        values ('dedup-hog', ST_GeogFromText('POINT(0 0)'))`;
            await gate.untilHeld();
            // Opens the target's window; once it fires (30 ms, the client's
            // own timer), the refresh waits for the slot…
            await marked(() =>
              admin`insert into labels (name) values ('dedup-a')`
            );
            await sleep(300);
            // …and this commits while it waits: visible to the statement's
            // snapshot, so its mark must not schedule another refresh.
            await marked(() =>
              admin`insert into labels (name) values ('dedup-b')`
            );
            const next = target.next('data', 10000);
            await gate.open();
            emitted = await next;
          } finally {
            await gate.end();
          }
          const names = emitted.args[0].data.map((row: Loose) => row.name);
          assert(
            names.includes('dedup-a') && names.includes('dedup-b'),
            `one refresh carries both rows, got ${names.join(',')}`,
          );
          assert(emitted.args[1] === true, 'settled: nothing left pending');
          await target.quiet('data', 700, 'no follow-up refresh');
          assert(
            target.count('data') === before + 1,
            'exactly one refresh for the two writes',
          );
          assert(
            gated.$metrics().live.deduped > dedupedBefore,
            'the redundant mark was counted as dropped',
          );
          hog.sub.destroy();
          target.sub.destroy();
          await gated.$execute.end();
        },
      );

      await t.step(
        'CursorPaginatedResult: window, peeks, re-anchoring',
        async () => {
          await syncStream();
          const rows = await client.label.findMany({
            where: { name: { startsWith: 'page-' } },
            orderBy: { name: 'asc' },
          });
          assert(rows.length === 8, 'seeded');
          const w = watch(client.label.findMany({
            cursor: { id: rows[0].id },
            take: 3,
            orderBy: { name: 'asc' },
            where: { name: { startsWith: 'page-' } },
            subscribe: true,
          }));
          const first = await w.seen('data');
          assert(first.args[0].data.length === 3, 'window size');
          assert(first.args[0].data[0].name === 'page-1', 'anchored inclusive');
          assert(w.sub.hasNext === true, 'peek sees more ahead');
          assert(w.sub.hasPrev === false, 'nothing before the first row');
          assert(w.sub.startCursor.id === rows[0].id, 'startCursor');
          assert(w.sub.endCursor.id === rows[2].id, 'endCursor');

          // next(): re-anchor at endCursor (inclusive — Prisma parity).
          w.sub.next();
          const second = await w.next('data');
          assert(second.args[0].data[0].name === 'page-3', 'anchored at end');
          assert(w.sub.hasPrev === true, 'rows exist before the new anchor');

          // prev(): walk backward from startCursor; rows come back in user
          // order and the peek maps to hasPrev.
          w.sub.prev();
          const back = await w.next('data');
          assert(
            back.args[0].data[2].name === 'page-3',
            'backward window ends at anchor',
          );
          assert(
            back.args[0].data[0].name === 'page-1',
            'backward rows in user order',
          );
          assert(
            w.sub.hasNext === true,
            'forward rows exist beyond the window',
          );

          // skip excludes the anchor row (the Prisma idiom).
          const skipped = watch(client.label.findMany({
            cursor: { id: rows[0].id },
            take: 2,
            skip: 1,
            orderBy: { name: 'asc' },
            where: { name: { startsWith: 'page-' } },
            subscribe: true,
          }));
          const skipData = await skipped.seen('data');
          assert(skipData.args[0].data[0].name === 'page-2', 'skip walks past');
          assert(
            skipped.sub.hasPrev === true,
            'skipped lead-in row counts as prev',
          );

          // A deleted anchor row is the null-cursor state, not an error.
          const doomed = await client.label.create({
            data: { name: 'page-0' },
          });
          const anchored = watch(client.label.findMany({
            cursor: { id: doomed.id },
            take: 2,
            orderBy: { name: 'asc' },
            subscribe: true,
          }));
          const before = await anchored.seen('data');
          assert(before.args[0].data.length === 2, 'live window');
          await admin`delete from labels where id = ${doomed.id}`;
          let empty = await anchored.next('data');
          if ((empty.args[0].data as Loose[]).length > 0) {
            empty = await anchored.next('data');
          }
          assert(
            (empty.args[0].data as Loose[]).length === 0,
            'window emptied',
          );
          assert(
            anchored.sub.startCursor === null &&
              anchored.sub.endCursor === null,
            'null-cursor state',
          );
          assert(
            anchored.sub.hasNext === false && anchored.sub.hasPrev === false,
            'no peeks without an anchor',
          );
          anchored.sub.next(); // no-op on the null-cursor state
          anchored.sub.prev();

          // A patch is for filter and order (B130): one that leaves out the
          // cursor restarts from the cursor the surface was opened on, reading
          // forward, and keeps the window size — here after a prev() had
          // turned the window backward.
          w.sub.patch({
            where: { name: { startsWith: 'page-' } },
            orderBy: { name: 'asc' },
          });
          const restarted = await w.next('data');
          assert(
            (w.sub.query as Loose).cursor.id === rows[0].id &&
              (w.sub.query as Loose).take === 3,
            'the opening cursor and take carried over',
          );
          assert(
            restarted.args[0].data.map((row: Loose) => row.name).join() ===
              'page-1,page-2,page-3',
            'the window restarted from the top',
          );
          // A patch naming a cursor but no take keeps the window size.
          w.sub.patch({
            where: { name: { startsWith: 'page-' } },
            orderBy: { name: 'asc' },
            cursor: { id: rows[1].id },
          });
          const moved = await w.next('data');
          assert(
            (w.sub.query as Loose).take === 3 &&
              moved.args[0].data[0].name === 'page-2',
            'take carried beside a new cursor',
          );

          w.sub.destroy();
          skipped.sub.destroy();
          anchored.sub.destroy();
        },
      );

      await t.step('live groupBy, aggregate, count surfaces', async () => {
        await syncStream();
        const groups = watch(client.payment.groupBy({
          by: ['status'],
          _count: true,
          _sum: { fee: true, amount: true },
          orderBy: { status: 'asc' },
          pageSize: 2,
          subscribe: true,
        }));
        const first = await groups.seen('data');
        assert(first.args[0].data.length <= 2, 'group page slice');
        const statusGroups =
          (await client.payment.groupBy({ by: ['status'], _count: true }))
            .length;
        assert(
          groups.sub.count === statusGroups,
          `total group count (got ${groups.sub.count}, expected ${statusGroups})`,
        );
        const row = first.args[0].data[0];
        assert(typeof row._count === 'number', 'group _count decodes');
        assert(typeof row._sum.fee === 'bigint', 'bigint sum survives jsonb');
        assert(typeof row._sum.amount === 'string', 'decimal sum stays exact');

        await admin`insert into payments
                      (user_id, amount, fee, processing_time, settles_at,
                       paid_on, local_ts, status)
                    values (1, 9, 2, '1h', '10:00', '2026-08-01',
                            '2026-08-01T10:00:00', 'expired')`;
        await groups.next('data');
        assert(groups.sub.count >= 4, 'new group counted live');

        const agg = watch(client.payment.aggregate({
          _count: true,
          _sum: { fee: true },
          where: { status: 'expired' },
          subscribe: true,
        }));
        const aggFirst = await agg.seen('data');
        assert(aggFirst.args[0]._count === 1, 'aggregate initial');
        await admin`insert into payments
                      (user_id, amount, fee, processing_time, settles_at,
                       paid_on, local_ts, status)
                    values (1, 9, 3, '1h', '10:00', '2026-08-01',
                            '2026-08-01T10:00:00', 'expired')`;
        const aggNext = await agg.next('data');
        assert(aggNext.args[0]._count === 2, 'aggregate refreshed');
        assert(aggNext.args[0]._sum.fee === 5n, 'bigint sum refreshed');

        groups.sub.destroy();
        agg.sub.destroy();
      });

      await t.step('patch: replace, re-register, re-validate', async () => {
        await syncStream();
        const w = watch(client.comment.count({
          where: { articleId: 1 },
          subscribe: true,
        }));
        await w.seen('data');
        w.sub.patch({ where: { articleId: 3 } });
        const patched = await w.next('data');
        assert(w.count('patch') === 1, 'patch event emitted');
        assert(w.count('loading') === 2, 'patch re-emits loading');
        const onThree = Number(
          await client.comment.count({
            where: { articleId: 3 },
          }),
        );
        assert(patched.args[0] === onThree, 'patched query answers');
        assert(
          (w.sub.query as Loose).where.articleId === 3,
          'query property follows the patch',
        );
        // Re-registration follows: article-1 changes no longer land…
        await admin`insert into comments (user_id, article_id, content)
                    values (1, 1, 'post-patch')`;
        await w.quiet('data', 250, 'old registration gone');
        // …article-3 changes do.
        await admin`insert into comments (user_id, article_id, content)
                    values (1, 3, 'post-patch-3')`;
        await w.next('data');

        // groupBy patches re-validate `by` at runtime.
        const groups = watch(client.payment.groupBy({
          by: ['status'],
          _count: true,
          subscribe: true,
        }));
        await groups.seen('data');
        let refused = '';
        try {
          groups.sub.patch({ where: { isTest: false } });
        } catch (error) {
          refused = (error as Error).message;
        }
        assert(refused.includes('by'), 'groupBy patch without by refused');
        groups.sub.patch({ by: ['isTest'], _count: true });
        const regrouped = await groups.next('data');
        assert(
          regrouped.args[0].data[0].isTest !== undefined,
          'patched groupBy answers with the new shape',
        );

        // Offset lists cannot patch into cursor mode.
        const list = watch(
          client.label.findMany({ pageSize: 2, subscribe: true }),
        );
        await list.seen('data');
        let modeError = '';
        try {
          list.sub.patch({
            cursor: { id: 1 },
            take: 2,
            orderBy: { id: 'asc' },
          });
        } catch (error) {
          modeError = (error as Error).message;
        }
        assert(modeError.includes('cursor mode'), 'mode switch refused');

        // A patch keeps the page size and returns to page 1 (B130): the
        // live-queries guide patches a paginated list, then jumps.
        list.sub.jump(2);
        await list.next('data');
        list.sub.patch({ orderBy: { name: 'desc' } });
        await list.next('data');
        assert(
          list.sub.pageSize === 2 && list.sub.page === 1,
          `pageSize kept, back on page 1 (got ${list.sub.pageSize}, ${list.sub.page})`,
        );
        list.sub.jump(2); // "`page` requires `pageSize`" before B130
        const second = await list.next('data');
        assert(second.args[0].data.length <= 2, 'page 2 of 2-row pages');

        w.sub.destroy();
        groups.sub.destroy();
        list.sub.destroy();
      });

      // B366: a patch the runtime refuses throws and leaves the live query on
      // its old one, still refreshing — on every surface, and on navigation.
      await t.step('a refused patch keeps the old query (B366)', async () => {
        await syncStream();
        const anchor = await client.label.findMany({
          orderBy: { id: 'asc' },
          pageSize: 1,
        });
        const subs = {
          offset: watch(client.label.findMany({
            orderBy: { id: 'asc' },
            pageSize: 50,
            subscribe: true,
          })),
          cursor: watch(client.label.findMany({
            cursor: { id: anchor[0].id },
            take: 50,
            orderBy: { id: 'asc' },
            subscribe: true,
          })),
          one: watch(client.label.findOne({
            where: { id: anchor[0].id },
            subscribe: true,
          })),
        };
        const refusals: [keyof typeof subs, Loose][] = [
          ['offset', { where: { nme: 'x' } }],
          ['cursor', { where: { name: { in: 3 } } }],
          ['one', { where: { id: { in: 3 } } }],
        ];
        for (const [kind, bad] of refusals) {
          await subs[kind].seen('data');
          let refused: unknown;
          try {
            subs[kind].sub.patch(bad);
          } catch (error) {
            refused = error;
          }
          assert(refused instanceof CosmoError, `${kind}: the patch throws`);
          assert(subs[kind].count('patch') === 0, `${kind}: no patch event`);
          assert(
            JSON.stringify(subs[kind].sub.query.where ?? {}) ===
              JSON.stringify(kind === 'one' ? { id: anchor[0].id } : {}),
            `${kind}: the old query stays`,
          );
        }
        let jumped: unknown;
        try {
          subs.offset.sub.jump(0);
        } catch (error) {
          jumped = error;
        }
        assert(jumped instanceof CosmoError, 'an invalid page throws');
        const before = {
          offset: subs.offset.count('data'),
          cursor: subs.cursor.count('data'),
          one: subs.one.count('data'),
        };
        await admin`update labels set name = name || '!' where id = ${
          anchor[0].id
        }`;
        const [renamed] = await admin<{ name: string }[]>`
          select name from labels where id = ${anchor[0].id}
        `;
        for (const kind of ['offset', 'cursor', 'one'] as const) {
          const fresh = await subs[kind].atLeast('data', before[kind] + 1);
          const value = fresh.args[0];
          const row = kind === 'one' ? value : value.data[0];
          assert(
            row.name === renamed.name,
            `${kind}: the old query refreshed, got ${JSON.stringify(row)}`,
          );
          assert(subs[kind].count('error') === 0, `${kind}: no error`);
          subs[kind].sub.destroy();
        }
        await admin`update labels set name = rtrim(name, '!') where id = ${
          anchor[0].id
        }`;
      });

      // B373: a live query never runs inside `$transaction`.
      await t.step(
        'subscribe on a transaction client throws (B373)',
        async () => {
          await client.$transaction((tx: Loose) => {
            for (
              const open of [
                () => tx.label.findMany({ subscribe: true }),
                () => tx.label.findOne({ where: { id: 1 }, subscribe: true }),
                () => tx.label.count({ subscribe: true }),
                () => tx.label.aggregate({ _count: true, subscribe: true }),
                () =>
                  tx.label.groupBy({
                    by: ['name'],
                    _count: true,
                    subscribe: true,
                  }),
              ]
            ) {
              let refused: Loose;
              try {
                open().destroy?.();
              } catch (error) {
                refused = error;
              }
              assert(
                refused instanceof CosmoError &&
                  refused.reason === 'invalid-state' &&
                  refused.message.includes('open it on the root client'),
                `refused: ${refused?.message}`,
              );
            }
            return Promise.resolve();
          });
        },
      );

      await t.step('destroy semantics + refresh failure retry', async () => {
        await syncStream();
        const w = watch(client.label.count({ subscribe: true }));
        await w.seen('data');
        w.sub.destroy();
        w.sub.destroy(); // idempotent
        for (
          const call of [
            () => w.sub.patch({}),
            () => w.sub.reload(),
          ]
        ) {
          let refused = '';
          try {
            call();
          } catch (error) {
            refused = (error as Error).message;
          }
          assert(refused.includes('destroyed'), 'destroyed surface refuses');
        }

        // A refresh that fails emits `error` and stays stale — retried,
        // backed off, with one `error` for the streak (B149; an
        // execution-time CustomSql failure keeps compile valid).
        const failing = watch(client.place.findOne({
          where: { id: 1 },
          select: { id: true, distance: { args: { from: 'junk' } } },
          subscribe: { throttle: 60 },
        }));
        await failing.seen('error');
        const errors = client.$metrics().live.refreshErrors;
        for (let n = 0; client.$metrics().live.refreshErrors === errors; n++) {
          assert(n < 200, 'the failing refresh never retried');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert(failing.count('error') === 1, 'one error for the streak');
        assert(failing.count('data') === 0, 'no data from failing refreshes');
        failing.sub.destroy();
      });

      await t.step('replica-identity drift degrades loudly, once', async () => {
        await syncStream();
        const warns: string[] = [];
        const prevWarn = console.warn;
        console.warn = (...parts: unknown[]) => warns.push(parts.join(' '));
        try {
          await admin`alter table friend_ships replica identity default`;
          const w = watch(client.friendShip.count({
            where: { userId: 999 },
            subscribe: true,
          }));
          await w.seen('data');
          // Metadata says FULL, the stream now is not: warn + level 1 — the
          // non-matching predicate refreshes anyway.
          await admin`update friend_ships set note = 'drift-1'
                      where user_id = 1 and friend_id = 2`;
          await w.next('data');
          await admin`update friend_ships set note = 'drift-2'
                      where user_id = 1 and friend_id = 2`;
          await w.next('data');
          assert(
            warns.length === 1,
            `drift warns exactly once (${warns.length})`,
          );
          assertContains(warns[0], 'replica identity of public.friend_ships');
          assertContains(warns[0], 'cosmo pull');
          w.sub.destroy();
        } finally {
          console.warn = prevWarn;
          await admin`alter table friend_ships replica identity full`;
        }
      });

      await t.step('truncate invalidates every listed relation', async () => {
        await syncStream();
        const labels = watch(client.label.count({ subscribe: true }));
        const joins = watch(client.articleLabel.count({ subscribe: true }));
        await Promise.all([labels.seen('data'), joins.seen('data')]);
        // api_keys rides the same truncate with no subscription on it — the
        // consumer skips unwatched relations.
        await admin`truncate labels, article_labels, api_keys`;
        const [l, j] = await Promise.all([
          labels.next('data'),
          joins.next('data'),
        ]);
        assert(l.args[0] === 0 && j.args[0] === 0, 'both truncated to zero');
        labels.sub.destroy();
        joins.sub.destroy();
      });

      await t.step('streamed transactions: buffering and aborts', async () => {
        await syncStream();
        // Force streaming: decode buffers spill at 64kB instead of 64MB.
        await admin`alter system set logical_decoding_work_mem = '64kB'`;
        await admin`select pg_reload_conf()`;
        try {
          const labels = watch(client.label.count({ subscribe: true }));
          const keys = watch(client.apiKey.count({ subscribe: true }));
          const counters = client.counter; // written inside the aborted subxact
          const countersBefore = Number(await counters.count());
          await Promise.all([labels.seen('data'), keys.seen('data')]);

          // Subtransaction rollback: its changes stream, then an abort
          // marker discards exactly that buffer (specs/subscriptions.md
          // commit discipline). Multi-statement scripts need a dedicated
          // max-1 connection (driver UNSAFE_TRANSACTION guard).
          const single = postgres(url, { max: 1, prepare: false });
          await single.unsafe(`
            BEGIN;
            INSERT INTO labels (name)
              SELECT 'stream-' || i || repeat('x', 512)
              FROM generate_series(1, 300) i;
            SAVEPOINT sp1;
            INSERT INTO counters DEFAULT VALUES;
            INSERT INTO labels (name)
              SELECT 'doomed-' || i || repeat('y', 512)
              FROM generate_series(1, 300) i;
            ROLLBACK TO SAVEPOINT sp1;
            INSERT INTO api_keys (token, label) VALUES ('stream-key', 'sk');
            COMMIT;
          `);
          const [settledLabels] = await Promise.all([
            labels.next('data'),
            keys.next('data'),
          ]);
          assert(
            settledLabels.args[0] === 300,
            `only the committed inserts count (got ${settledLabels.args[0]})`,
          );
          assert(
            Number(await counters.count()) === countersBefore,
            'the aborted subtransaction persisted nothing',
          );
          // The counters sentinel never saw the aborted insert: its count
          // only moves with the syncStream barrier below.
          const seenBefore = sentinelSeen;
          await syncStream();
          assert(
            sentinelSeen === seenBefore + 1,
            'abort marker discarded the subxact buffer',
          );

          // Top-level abort: the iterator rejects, the whole buffer drops.
          // The transaction stays open until the walsender has streamed part
          // of it. Sent as one script, on Postgres 18 the abort never reached
          // the iterator (likely decoded after its ROLLBACK and skipped whole)
          // and this step passed without running the path it is for. 13
          // streams nothing at all (the fork speaks proto v1).
          const labelsBefore = labels.count('data');
          const [{ version }] = await admin<{ version: number }[]>`
            select current_setting('server_version_num')::int as version
          `;
          const streamed = async () => {
            const [{ n }] = await admin<{ n: number }[]>`
              select coalesce(sum(stream_txns), 0)::int as n
              from pg_stat_replication_slots
            `;
            return n;
          };
          const streamedBefore = version >= 140000 ? await streamed() : 0;
          await single.unsafe(`
            BEGIN;
            INSERT INTO labels (name)
              SELECT 'ghost-' || i || repeat('z', 512)
              FROM generate_series(1, 300) i;
          `);
          if (version >= 140000) {
            const deadline = Date.now() + 8000;
            while ((await streamed()) === streamedBefore) {
              assert(Date.now() < deadline, 'the open transaction streamed');
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
          }
          await single.unsafe('ROLLBACK');
          await labels.quiet('data', 400, 'rolled-back stream marks nothing');
          assert(labels.count('data') === labelsBefore, 'no ghost refresh');

          await single.end();
          labels.sub.destroy();
          keys.sub.destroy();
        } finally {
          await admin`alter system reset logical_decoding_work_mem`;
          await admin`select pg_reload_conf()`;
        }
      });

      await t.step(
        'reconnect: at-most-once ⇒ mark everything stale',
        async () => {
          await syncStream();
          const a = watch(client.label.count({ subscribe: true }));
          const b = watch(client.payment.count({ subscribe: true }));
          await Promise.all([a.seen('data'), b.seen('data')]);
          const aData = a.count('data');
          const bData = b.count('data');
          await admin`select pg_terminate_backend(pid)
                    from pg_stat_activity where backend_type = 'walsender'`;
          // No writes at all — the reconnect itself must refresh everything.
          await Promise.all([a.next('data'), b.next('data')]);
          assert(
            a.count('data') > aData && b.count('data') > bData,
            'reconnect marked all subscriptions stale',
          );
          // One error per outage (specs/client-lifecycle.md), cosmo-worded.
          for (const w of [a, b]) {
            assert(
              w.count('error') === 1,
              `one error per outage, got ${w.count('error')}`,
            );
            assertContains(
              (w.events.find((e) => e.type === 'error')!.args[0] as Error)
                .message,
              'replication stream lost',
            );
          }
          // The re-established stream keeps delivering.
          await syncStream();
          await admin`insert into labels (name) values ('after-reconnect')`;
          await a.next('data');
          a.sub.destroy();
          b.sub.destroy();
        },
      );

      await t.step('surface + footprint edge matrix', async () => {
        await syncStream();

        // Synchronous compile-time misuse (the compile runs at registration).
        for (
          const [make, fragment] of [
            [
              () => client.label.findMany({ page: 2, subscribe: true }),
              'requires `pageSize`',
            ],
            [
              () =>
                client.payment.groupBy({
                  by: ['status'],
                  page: 2,
                  subscribe: true,
                }),
              'requires `pageSize`',
            ],
            [
              () =>
                client.label.findMany({
                  cursor: { id: 1 },
                  take: 0,
                  orderBy: { id: 'asc' },
                  subscribe: true,
                }),
              'non-zero integer',
            ],
            [
              () =>
                client.apiKey.findMany({
                  cursor: { token: 'tok' },
                  take: 1,
                  orderBy: { token: 'asc' },
                  subscribe: true,
                }),
              'has no primary key',
            ],
          ] as [() => Loose, string][]
        ) {
          let message = '';
          try {
            make();
          } catch (error) {
            message = (error as Error).message;
          }
          assert(message.includes(fragment), `sync misuse: ${fragment}`);
        }

        // findOne live can answer null; a patch on the plain surfaces
        // re-validates trivially and re-answers.
        const nobody = watch(
          client.user.findOne({
            where: { id: -1 },
            select: { id: true },
            subscribe: true,
          }),
          'nobody',
        );
        const nothing = await nobody.seen('data');
        assert(nothing.args[0] === null, 'live findOne answers null');
        nobody.sub.patch({ where: { id: 1 } });
        const somebody = await nobody.next('data');
        assert(somebody.args[0].id === 1, 'patched findOne answers');
        nobody.sub.destroy();

        const counted = watch(
          client.label.count({ subscribe: true }),
          'counted',
        );
        await counted.seen('data');
        counted.sub.patch({});
        await counted.next('data');
        counted.sub.destroy();

        const agged = watch(
          client.payment.aggregate({
            _count: true,
            subscribe: true,
          }),
          'agged',
        );
        await agged.seen('data');
        agged.sub.patch({ _count: true, where: { isTest: false } });
        await agged.next('data');
        agged.sub.destroy();

        // Offset-list patch validation: each cursor-mode field refuses.
        const list = watch(
          client.label.findMany({ pageSize: 2, subscribe: true }),
        );
        await list.seen('data');
        for (const bad of [{ take: 2 }, { skip: 1 }] as Loose[]) {
          let refused = '';
          try {
            list.sub.patch(bad);
          } catch (error) {
            refused = (error as Error).message;
          }
          assert(refused.includes('cursor mode'), 'offset patch re-validated');
        }
        list.sub.patch({ where: { name: { startsWith: 'x' } }, pageSize: 2 });
        await list.next('data');
        // prev() off an interior page.
        list.sub.patch({ pageSize: 1 });
        await list.next('data');
        if (list.sub.pages > 1) {
          list.sub.jump(2);
          await list.next('data');
          list.sub.prev();
          await list.next('data');
          assert(list.sub.page === 1, 'prev() moved back');
        }
        list.sub.destroy();

        // Cursor patch validation: each malformed shape refuses.
        const anchorRow = await client.payment.findMany({ pageSize: 1 });
        const cursorSub = watch(client.payment.findMany({
          cursor: { id: anchorRow[0].id },
          take: 2,
          orderBy: { id: 'asc' },
          subscribe: true,
        }));
        await cursorSub.seen('data');
        for (
          const bad of [
            { cursor: { id: anchorRow[0].id }, take: 2, page: 1 },
            { cursor: { id: anchorRow[0].id }, take: 2, pageSize: 5 },
            { cursor: { id: anchorRow[0].id }, take: 'x' },
          ] as Loose[]
        ) {
          let refused = '';
          try {
            cursorSub.sub.patch(bad);
          } catch (error) {
            refused = (error as Error).message;
          }
          assert(
            refused.includes('CursorPaginatedResult'),
            'cursor patch shape',
          );
        }
        cursorSub.sub.destroy();

        // Cursor projections: injected PKs ride internally under select and
        // omit alike — cursors resolve, rows stay clean.
        const labelRows = await client.label.findMany({
          orderBy: { id: 'asc' },
          pageSize: 2,
        });
        const selected = watch(client.label.findMany({
          cursor: { id: labelRows[0].id },
          take: 1,
          orderBy: { id: 'asc' },
          select: { name: true },
          subscribe: true,
        }));
        const selectedData = await selected.seen('data');
        assert(selectedData.args[0].data[0].id === undefined, 'pk stripped');
        assert(
          selected.sub.startCursor.id === labelRows[0].id,
          'cursor from internal pk',
        );
        const omitted = watch(client.label.findMany({
          cursor: { id: labelRows[0].id },
          take: 1,
          orderBy: { id: 'asc' },
          omit: { id: true },
          subscribe: true,
        }));
        const omittedData = await omitted.seen('data');
        assert(
          omittedData.args[0].data[0].id === undefined,
          'omitted pk stripped',
        );
        assert(
          omitted.sub.endCursor.id === labelRows[0].id,
          'cursor despite omit',
        );
        selected.sub.destroy();
        omitted.sub.destroy();

        // Cursor live on a soft-deletable, translated model: the outside
        // probe carries the visibility predicate and the i18n lateral.
        const articles = await client.article.findMany({
          orderBy: { id: 'asc' },
          pageSize: 1,
        });
        const translatedCursor = watch(client.article.findMany({
          cursor: { id: articles[0].id },
          take: 2,
          orderBy: { title: 'asc' },
          where: { title: { contains: 'l' } },
          lang: 'en',
          subscribe: true,
        }));
        await translatedCursor.seen('data');
        translatedCursor.sub.destroy();

        // groupBy live: soft-delete + where + having + agg-block orderBy +
        // undefined orderBy entries + a decoded (bigint) group key.
        const richGroups = watch(client.article.groupBy({
          by: ['userId'],
          _count: true,
          where: { userId: { gt: 0 } },
          having: { _count: { id: { gte: 1 } } },
          orderBy: {
            _count: { id: 'desc', userId: undefined },
            userId: undefined,
          },
          subscribe: true,
        }));
        const rich = await richGroups.seen('data');
        assert(rich.args[0].data.length >= 1, 'grouped with having');
        richGroups.sub.destroy();
        // Grouping by a translated column rides the i18n lateral.
        const titled = watch(client.article.groupBy({
          by: ['title'],
          _count: true,
          lang: 'en',
          subscribe: true,
        }));
        const titledData = await titled.seen('data');
        assert(titledData.args[0].data.length >= 1, 'grouped by shadow prop');
        titled.sub.destroy();
        const feeGroups = watch(client.payment.groupBy({
          by: ['fee'],
          _count: true,
          subscribe: true,
        }));
        const fees = await feeGroups.seen('data');
        assert(
          typeof fees.args[0].data[0].fee === 'bigint',
          'bigint group key decodes from jsonb',
        );
        feeGroups.sub.destroy();

        // Equality-extraction families: Date keys, `date`-typed truncation,
        // case-insensitive uuids — precise narrowing end-to-end.
        const uuid = crypto.randomUUID();
        const byUuid = watch(
          client.payment.count({
            where: { id: uuid.toUpperCase() },
            subscribe: true,
          }),
          'byUuid',
        );
        const byDay = watch(
          client.payment.count({
            where: { paidOn: new Date('2026-08-15T10:30:00Z') },
            subscribe: true,
          }),
          'byDay',
        );
        const byDate = watch(
          client.user.count({
            where: { createdAt: new Date('2026-01-03T00:00:00Z') },
            withDeleted: true,
            subscribe: true,
          }),
          'byDate',
        );
        await Promise.all([
          byUuid.seen('data'),
          byDay.seen('data'),
          byDate.seen('data'),
        ]);
        await admin`insert into payments
                      (id, user_id, amount, fee, processing_time, settles_at,
                       paid_on, local_ts, status)
                    values (${uuid}, 1, 1, 1, '1h', '10:00', '2026-08-15',
                            '2026-08-15T10:00:00', 'pending')`;
        await Promise.all([byUuid.next('data'), byDay.next('data')]);
        await byDate.quiet('data', 200, 'date-key narrowing drops misses');
        byUuid.sub.destroy();
        byDay.sub.destroy();
        byDate.sub.destroy();

        // Extraction skips that still compile: relation blocks, OR blocks,
        // shadow props, CustomSql, tsvector, json
        // equality, object'd in-lists — all register broad, answer, die.
        for (
          const make of [
            () =>
              client.comment.count({
                where: { User: { id: 1 } },
                subscribe: true,
              }),
            () =>
              client.comment.count({
                where: { articleId: { gt: 0 } },
                subscribe: true,
              }),
            () =>
              client.user.count({
                where: { createdAt: { eq: '2026-01-03T00:00:00Z' } },
                withDeleted: true,
                subscribe: true,
              }),
            () =>
              client.comment.count({
                where: { OR: [{ articleId: 1 }, { articleId: 3 }] },
                subscribe: true,
              }),
            () =>
              client.article.count({
                where: { title: 'Hello' },
                subscribe: true,
              }),
            () =>
              client.place.count({
                where: { nameLength: { eq: 3 } },
                subscribe: true,
              }),
            () =>
              client.article.count({
                where: { search: { query: 'hello' } },
                subscribe: true,
              }),
            () =>
              client.payment.count({
                where: { processingTime: '01:00:00' },
                subscribe: true,
              }),
            () =>
              client.payment.count({
                where: { userId: { isNull: true } },
                subscribe: true,
              }),
          ]
        ) {
          const w = watch(make());
          await w.seen('data');
          w.sub.destroy();
        }
        // Values of the wrong carrier used to register broad (the driver
        // coerced a non-boolean to false, and stringified the rest); they
        // are refused before any subscription exists (B139, B144).
        for (
          const [make, fragment] of [
            [
              () =>
                client.payment.count({
                  where: { isTest: 'notbool' as never },
                  subscribe: true,
                }),
              '`where.isTest` expects true or false, got "notbool"',
            ],
            [
              () =>
                client.user.count({
                  where: { name: { in: ['Alice', undefined as never] } },
                  withDeleted: true,
                  subscribe: true,
                }),
              '`where.name.in[1]` expects a string value, got undefined',
            ],
            [
              () =>
                client.user.count({
                  where: { name: { in: [{ bogus: true } as never] } },
                  withDeleted: true,
                  subscribe: true,
                }),
              '`where.name.in[0]` expects a string value, got an object',
            ],
          ] as const
        ) {
          await assertThrows(make, fragment, fragment);
        }

        // A fraction against an integer column is refused before any
        // subscription exists (B150).
        await assertThrows(
          () =>
            client.payment.count({
              where: { fee: { in: [1.5 as never] } },
              subscribe: true,
            }),
          '`where.fee.in[0]` expects a whole number, got 1.5',
          'a fraction in a bigint list',
        );
        // Non-canonicalizable equality values register broad; where the
        // value also breaks SQL, the refresh error surfaces per contract.
        for (
          const make of [
            () =>
              client.user.count({
                where: { ratio: { in: ['abc' as never] } },
                withDeleted: true,
                subscribe: true,
              }),
          ]
        ) {
          const w = watch(make());
          await w.seen('error');
          w.sub.destroy();
        }
        // An element of the wrong carrier is refused before any
        // subscription exists (B144), where it used to register and error.
        await assertThrows(
          () =>
            client.payment.count({
              where: { status: { in: [{ bad: 1 } as never] } },
              subscribe: true,
            }),
          '`where.status.in[0]` expects an enum value, got an object',
          'an object in an enum list',
        );
        // A date the driver cannot bind is refused before any subscription
        // exists (B136), where it used to register and then error.
        await assertThrows(
          () =>
            client.user.count({
              where: { createdAt: { eq: 'not a date' } },
              withDeleted: true,
              subscribe: true,
            }),
          '`where.createdAt.eq` expects a Date or a date string',
          'an unbindable date',
        );

        // Non-identity predicates stay candidates through updates AND
        // deletes (the delivered images cannot disprove them).
        const byName = watch(
          client.user.count({
            where: { name: 'Nobody Whatsoever' },
            withDeleted: true,
            subscribe: true,
          }),
          'byName',
        );
        const byEmail = watch(
          client.user.count({
            where: { email: 'temp2@x.com' },
            withDeleted: true,
            subscribe: true,
          }),
          'byEmail',
        );
        // Identity predicate that matches nothing: with no old tuple both
        // sides read the (non-matching) new row — dropped precisely.
        const byOther = watch(
          client.user.count({
            where: { email: 'byother@nowhere' },
            withDeleted: true,
            subscribe: true,
          }),
          'byOther',
        );
        await Promise.all([
          byName.seen('data'),
          byEmail.seen('data'),
          byOther.seen('data'),
        ]);
        // No identity column changed ⇒ no old tuple ⇒ identity predicates
        // read the new row for both sides — still a candidate here.
        await admin`update users set tiny = 7 where email = 'temp2@x.com'`;
        await Promise.all([byName.next('data'), byEmail.next('data')]);
        await byOther.quiet('data', 200, 'null-old identity precision');
        byEmail.sub.destroy();
        byOther.sub.destroy();
        await admin`delete from users where email = 'temp2@x.com'`;
        await byName.next('data');
        byName.sub.destroy();

        // FULL update that rewrites the predicate column itself: level 2
        // keeps the reader, and both complete images disprove the match —
        // dropped with full precision.
        const fs999 = watch(
          client.friendShip.count({
            where: { userId: 999 },
            subscribe: true,
          }),
          'fs999',
        );
        await fs999.seen('data');
        await admin`update friend_ships set user_id = 3
                    where user_id = 2 and friend_id = 1`;
        await fs999.quiet('data', 250, 'both old and new images disprove');
        await admin`update friend_ships set user_id = 2
                    where user_id = 3 and friend_id = 1`;
        fs999.sub.destroy();

        // Schema drift beyond the artifact: a column added after `pull`
        // shows up in FULL images — unknown to the matcher ⇒ it counts as
        // changed. A no-predicate count reads no columns at all, so level 2
        // proves an update cannot affect it; the CustomSql reader ('all'
        // columns) stays a candidate.
        await admin.unsafe('ALTER TABLE friend_ships ADD COLUMN extra text');
        const fsSub = watch(
          client.friendShip.count({ subscribe: true }),
          'fsSub',
        );
        const fsAll = watch(
          client.friendShip.findMany({
            select: { userId: true, noteLength: true },
            subscribe: true,
          }),
          'fsAll',
        );
        await Promise.all([fsSub.seen('data'), fsAll.seen('data')]);
        await admin`update friend_ships set extra = 'x'
                    where user_id = 1 and friend_id = 2`;
        await fsAll.next('data');
        await admin`update friend_ships set extra = 'y'
                    where user_id = 1 and friend_id = 2`;
        await fsAll.next('data');
        await fsSub.quiet(
          'data',
          200,
          'a column-less count is provably unaffected by updates',
        );
        fsSub.sub.destroy();
        fsAll.sub.destroy();

        // A mark landing while its refresh runs schedules one more window
        // (bounded staleness): a deliberately slow CustomSql expression
        // keeps the refresh in flight while a second write commits.
        const slowClient = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          custom: slowCustom as never,
          subscribe: { throttle: 40, emitUnchanged: true },
        }) as Loose;
        const slowSub = watch(
          slowClient.place.findOne({
            where: { id: { gt: 0 } },
            orderBy: { id: 'asc' },
            select: { id: true, nameLength: true },
            subscribe: true,
          }),
          'slowSub',
        );
        await slowSub.seen('data');
        {
          const before = slowSub.count('data');
          let n = 0;
          while (slowSub.count('data') === before) {
            await admin`insert into places (name, location)
                        values (${'slow-' + n++},
                                ST_GeogFromText('POINT(0 0)'))`;
            await sleep(300);
            assert(n < 30, 'slow client never went live');
          }
          // Open a window, then land a committed write while its ~0.4s
          // refresh is still in flight — the walker schedules exactly one
          // follow-up window instead of dropping or stacking refreshes.
          await admin`insert into places (name, location)
                      values ('slow-a', ST_GeogFromText('POINT(0 0)'))`;
          await sleep(200);
          await admin`insert into places (name, location)
                      values ('slow-b', ST_GeogFromText('POINT(0 0)'))`;
          await slowSub.next('data', 10000);
          await sleep(900); // any follow-up window settles
        }
        slowSub.sub.destroy();
        await slowClient.$execute.end();

        // reload() cancels a pending throttle window; destroy() clears one.
        // The barrier is the mark itself, not syncStream(): markStale()
        // counts a mark in the tick it arms the window, while the sentinel
        // round trip can outlast the 500ms on a loaded runner — the window
        // then fires first, the step still passes on that refresh's data,
        // and the cancel path goes unexercised (a coverage-gate miss).
        async function windowArmed(marksBefore: number): Promise<void> {
          const deadline = Date.now() + 10_000;
          while (client.$metrics().live.marks === marksBefore) {
            assert(Date.now() < deadline, 'the mark never landed');
            await sleep(5);
          }
        }
        const windowed = watch(
          client.label.count({
            subscribe: { throttle: 500 },
          }),
          'windowed',
        );
        await windowed.seen('data');
        let marksBefore = client.$metrics().live.marks;
        await admin`insert into labels (name) values ('window-1')`;
        await windowArmed(marksBefore); // the 500ms window is pending
        const beforeReload = windowed.count('data');
        windowed.sub.reload();
        await windowed.next('data');
        assert(windowed.count('data') === beforeReload + 1, 'reload refreshed');
        await windowed.quiet('data', 700, 'reload cancelled the window');
        marksBefore = client.$metrics().live.marks;
        await admin`insert into labels (name) values ('window-2')`;
        await windowArmed(marksBefore);
        windowed.sub.destroy(); // pending window cleared, no late fire
        await windowed.quiet('data', 700, 'destroy cleared the window');
      });

      // ---------------- M5: trie routing ----------------

      await t.step(
        'trie: discriminants, branch sharing, adaptive reorder',
        async () => {
          await syncStream();
          // Two discriminant columns on comments: article_id (3 regs — the
          // same-value pair a1/a1b shares one branch) then user_id (2 regs);
          // u3 rides the article-level wildcard, `both` sits two levels deep.
          const a1 = watch(
            client.comment.count({ where: { articleId: 1 }, subscribe: true }),
            'a1',
          );
          const a1b = watch(
            client.comment.findMany({
              where: { articleId: 1 },
              subscribe: true,
            }),
            'a1b',
          );
          const u3 = watch(
            client.comment.count({ where: { userId: 3 }, subscribe: true }),
            'u3',
          );
          const both = watch(
            client.comment.count({
              where: { articleId: 1, userId: 3 },
              subscribe: true,
            }),
            'both',
          );
          await Promise.all(
            [a1, a1b, u3, both].map((w) => w.seen('data')),
          );

          await admin`insert into comments (user_id, article_id, content)
                    values (3, 1, 'trie-hit-all')`;
          await Promise.all([a1, a1b, u3, both].map((w) => w.next('data')));

          // article=3 routes past the article=1 branch; only the wildcard
          // level is descended, and u3's user=3 branch matches.
          await admin`insert into comments (user_id, article_id, content)
                    values (3, 3, 'trie-wildcard')`;
          await u3.next('data');
          await a1.quiet('data', 250, 'article=3 skips the article=1 branch');
          assert(
            both.count('data') === 2,
            'two-level reg needs both branches to match',
          );

          // article=1, user=1: the shared branch fires for both a1 regs; the
          // user level disproves u3 (wildcard path) and `both` (branch path).
          await admin`insert into comments (user_id, article_id, content)
                    values (1, 1, 'trie-branch-only')`;
          await Promise.all([a1.next('data'), a1b.next('data')]);
          await u3.quiet('data', 250, 'user branch disproves the wildcard reg');
          assert(both.count('data') === 2, 'user level disproves both-reg');

          // FULL identity: an update rewriting the predicated column routes
          // through BOTH images' branches — the row left one predicate's
          // match set and entered the other's.
          const f2 = watch(
            client.friendShip.count({ where: { userId: 2 }, subscribe: true }),
            'f2',
          );
          const f3 = watch(
            client.friendShip.count({ where: { userId: 3 }, subscribe: true }),
            'f3',
          );
          await Promise.all([f2.seen('data'), f3.seen('data')]);
          await admin`update friend_ships set user_id = 3
                    where user_id = 2 and friend_id = 1`;
          await Promise.all([f2.next('data'), f3.next('data')]);
          await admin`update friend_ships set user_id = 2
                    where user_id = 3 and friend_id = 1`;
          await Promise.all([f2.next('data'), f3.next('data')]);
          f2.sub.destroy();
          f3.sub.destroy();

          // Adaptive reorder: dropping every article_id reg leaves user_id
          // as the only (and first) discriminant — routing stays precise
          // through the rebuild.
          a1.sub.destroy();
          a1b.sub.destroy();
          both.sub.destroy();
          await admin`insert into comments (user_id, article_id, content)
                    values (3, 3, 'trie-reordered-hit')`;
          await u3.next('data');
          await admin`insert into comments (user_id, article_id, content)
                    values (1, 1, 'trie-reordered-miss')`;
          await u3.quiet('data', 250, 'reordered trie still disproves');
          u3.sub.destroy();
          await admin`delete from comments where content like 'trie-%'`;
        },
      );

      // ---------------- M5: share groups ----------------

      await t.step(
        'share groups: coalesced statements, supersets, re-keying',
        async () => {
          await syncStream();
          await sleep(120); // drain trailing sentinel windows

          // Tier-1 exact twins (count): the 40ms window leads, the 400ms
          // window rides — one statement, two emits.
          const cntA = watch(
            client.comment.count({
              where: { articleId: 2 },
              subscribe: { throttle: 40 },
            }),
            'cntA',
          );
          const cntB = watch(
            client.comment.count({
              where: { articleId: 2 },
              subscribe: { throttle: 400 },
            }),
            'cntB',
          );
          await Promise.all([cntA.seen('data'), cntB.seen('data')]);
          let mark = statements;
          await admin`insert into comments (user_id, article_id, content)
                    values (1, 2, 'share-tier1')`;
          await Promise.all([cntA.next('data'), cntB.next('data')]);
          assert(
            statements - mark === 1,
            `tier-1 twins coalesce into one statement (got ${
              statements - mark
            })`,
          );

          // patch() re-keys: diverged twins refresh apart…
          cntB.sub.patch({ where: { articleId: 1 } });
          await cntB.next('data');
          mark = statements;
          await admin`insert into comments (user_id, article_id, content)
                    values (1, 2, 'share-diverged')`;
          await cntA.next('data');
          await cntB.quiet('data', 250, 'diverged twin no longer rides');
          assert(
            statements - mark === 1,
            'diverged twin refreshes alone',
          );
          // …and re-coalesce on patching back.
          cntB.sub.patch({ where: { articleId: 2 } });
          await cntB.next('data');
          await sleep(100);
          mark = statements;
          await admin`insert into comments (user_id, article_id, content)
                    values (1, 2, 'share-rejoined')`;
          await Promise.all([cntA.next('data'), cntB.next('data')]);
          assert(
            statements - mark === 1,
            `re-keyed twins coalesce again (got ${statements - mark})`,
          );
          // Destroying one twin leaves the survivor refreshing alone.
          cntB.sub.destroy();
          mark = statements;
          await admin`delete from comments where content like 'share-%'`;
          await cntA.next('data');
          assert(statements - mark === 1, 'survivor refreshes alone');
          cntA.sub.destroy();

          // Tier-2 findOne pair: differing scalar selects share one superset
          // statement; each emit is narrowed to its own projection. The
          // undefined select entry is contractually skipped.
          const foA = watch(
            client.user.findOne({
              where: { id: 1 },
              select: { id: true, name: true, nickname: undefined },
              subscribe: { throttle: 40 },
            }),
            'foA',
          );
          const foB = watch(
            client.user.findOne({
              where: { id: 1 },
              select: { id: true, email: true },
              subscribe: { throttle: 400 },
            }),
            'foB',
          );
          const [foAInit, foBInit] = await Promise.all([
            foA.seen('data'),
            foB.seen('data'),
          ]);
          assert(
            !('email' in foAInit.args[0]) && foAInit.args[0].name !== undefined,
            'initial solo run already projects to the own select',
          );
          assert(!('name' in foBInit.args[0]), 'twin projection disjoint');
          mark = statements;
          await admin`update users set name = 'Shared One' where id = 1`;
          const [foAData, foBData] = await Promise.all([
            foA.next('data'),
            foB.next('data'),
          ]);
          assert(
            statements - mark === 1,
            `tier-2 superset executes once (got ${statements - mark})`,
          );
          assert(
            foAData.args[0].name === 'Shared One' &&
              !('email' in foAData.args[0]),
            'leader payload narrowed to its select',
          );
          assert(
            foBData.args[0].email !== undefined &&
              !('name' in foBData.args[0]),
            'rider payload narrowed to its select',
          );
          foA.sub.destroy();
          foB.sub.destroy();
          await admin`update users set name = 'Alice' where id = 1`;

          // Tier-2 cursor pair: same window, differing selects.
          const cuA = watch(
            client.user.findMany({
              cursor: { id: 1 },
              take: 3,
              orderBy: { id: 'asc' },
              select: { id: true, name: true },
              subscribe: { throttle: 40 },
            }),
            'cuA',
          );
          const cuB = watch(
            client.user.findMany({
              cursor: { id: 1 },
              take: 3,
              orderBy: { id: 'asc' },
              select: { id: true, email: true },
              subscribe: { throttle: 400 },
            }),
            'cuB',
          );
          await Promise.all([cuA.seen('data'), cuB.seen('data')]);
          mark = statements;
          await admin`update users set nickname = nickname where id = 1`;
          const [cuAData, cuBData] = await Promise.all([
            cuA.next('data'),
            cuB.next('data'),
          ]);
          assert(
            statements - mark === 1,
            `cursor twins coalesce (got ${statements - mark})`,
          );
          assert(
            cuAData.args[0].data.every((row: Loose) => !('email' in row)) &&
              cuBData.args[0].data.every((row: Loose) => !('name' in row)),
            'cursor rows narrowed per member',
          );
          cuA.sub.destroy();
          cuB.sub.destroy();

          // Omit-mode list pair with an identical include: the superset is
          // the omit intersection (here: nothing omitted); include-derived
          // props survive every member's projection.
          const omA = watch(
            client.user.findMany({
              orderBy: { id: 'asc' },
              include: { Comments: true },
              omit: { email: true },
              subscribe: { throttle: 40 },
            }),
            'omA',
          );
          const omB = watch(
            client.user.findMany({
              orderBy: { id: 'asc' },
              include: { Comments: true },
              omit: { name: true },
              subscribe: { throttle: 400 },
            }),
            'omB',
          );
          await Promise.all([omA.seen('data'), omB.seen('data')]);
          mark = statements;
          await admin`update users set nickname = nickname where id = 1`;
          const [omAData, omBData] = await Promise.all([
            omA.next('data'),
            omB.next('data'),
          ]);
          assert(
            statements - mark === 1,
            `omit twins coalesce (got ${statements - mark})`,
          );
          const omARow = omAData.args[0].data[0];
          const omBRow = omBData.args[0].data[0];
          assert(
            !('email' in omARow) && omARow.name !== undefined &&
              Array.isArray(omARow.Comments),
            'omit member keeps include props, drops its omit',
          );
          assert(
            !('name' in omBRow) && omBRow.email !== undefined &&
              Array.isArray(omBRow.Comments),
            'twin omit member projects independently',
          );
          omA.sub.destroy();
          omB.sub.destroy();

          // Bare + narrow: the projectionless member widens the superset to
          // everything and needs no narrowing of its own.
          const bareA = watch(
            client.label.findMany({
              orderBy: { id: 'asc' },
              subscribe: { throttle: 40 },
            }),
            'bareA',
          );
          const narrowB = watch(
            client.label.findMany({
              orderBy: { id: 'asc' },
              select: { id: true },
              subscribe: { throttle: 400 },
            }),
            'narrowB',
          );
          await Promise.all([bareA.seen('data'), narrowB.seen('data')]);
          mark = statements;
          await admin`insert into labels (name) values ('share-bare')`;
          const [bareData, narrowData] = await Promise.all([
            bareA.next('data'),
            narrowB.next('data'),
          ]);
          assert(
            statements - mark === 1,
            `bare + narrow coalesce (got ${statements - mark}):\n  ${
              ranSince(mark)
            }`,
          );
          assert(
            bareData.args[0].data.every((row: Loose) => row.name !== undefined),
            'bare member emits unprojected rows',
          );
          assert(
            narrowData.args[0].data.every((row: Loose) => !('name' in row)),
            'narrow member strips the superset extras',
          );
          bareA.sub.destroy();
          narrowB.sub.destroy();
          await admin`delete from labels where name = 'share-bare'`;
        },
      );

      await t.step(
        'share groups: failure isolation, mid-ride churn',
        async () => {
          await syncStream();
          // A dedicated client whose user resolver is controllable: fail on
          // the Nth call, run slow while armed, fire a one-shot hook.
          let resolverCalls = 0;
          let failOn = -1;
          let slowUntil = 0;
          let onCall: (() => void) | null = null;
          const flakyCustom = {
            ...custom,
            user: {
              resolvers: {
                totalFBFriends: {
                  resolve: async (rows: { id: number }[]) => {
                    resolverCalls++;
                    if (onCall !== null) {
                      const hook = onCall;
                      onCall = null;
                      hook();
                    }
                    if (resolverCalls === failOn) {
                      throw new Error('flaky resolver');
                    }
                    if (Date.now() < slowUntil) await sleep(300);
                    return rows.map((row) => row.id * 10);
                  },
                },
                mutualFriends: custom.user.resolvers.mutualFriends,
              },
            },
          };
          const flaky = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            custom: flakyCustom as never,
            subscribe: { throttle: 40, emitUnchanged: true },
          }) as Loose;
          const query = {
            where: { id: { gt: 0 } },
            orderBy: { id: 'asc' },
            select: { id: true, totalFBFriends: true },
          };
          // Every wait here rides a resolver that sleeps 300ms per call
          // while armed; budget for that, not for a fast statement.
          const fA = watch(
            flaky.user.findMany({ ...query, subscribe: true }),
            'fA',
            20000,
          );
          const fB = watch(
            flaky.user.findMany({ ...query, subscribe: { throttle: 400 } }),
            'fB',
            20000,
          );
          let fC: Loose;
          let badA: Loose;
          let badB: Loose;
          // Wait for this client to go quiet rather than for a fixed stretch:
          // the windows here are 40ms and 400ms, and a refresh, ride or mark
          // still in the pipe would land in the next scenario's counts.
          const drain = async () => {
            const live = () => flaky.$metrics().live;
            for (;;) {
              const m = live();
              await sleep(600);
              const n = live();
              if (
                n.refreshes === m.refreshes && n.rides === m.rides &&
                n.marks === m.marks
              ) return;
            }
          };
          await Promise.all([fA.seen('data'), fB.seen('data')]);
          try {
            // This client's own replication stream races the first write.
            const beforeA = fA.count('data');
            const beforeB = fB.count('data');
            let n = 0;
            while (fA.count('data') === beforeA) {
              await admin`update users set nickname = nickname where id = 1`;
              await sleep(250);
              assert(n++ < 30, 'flaky client never went live');
            }
            while (fB.count('data') === beforeB) {
              await sleep(50);
              assert(n++ < 60, 'rider twin never caught up');
            }
            await drain();

            // Rider-only finish failure: the leader's resolver call succeeds,
            // the rider's throws — leader data, rider error, and the rider
            // retries ALONE at its own next window (its group mate is fresh).
            let fAData = fA.count('data');
            let fBData = fB.count('data');
            failOn = resolverCalls + 2;
            await admin`update users set nickname = nickname where id = 1`;
            await fA.next('data');
            await fB.next('error');
            await fB.next('data'); // the solo retry succeeds
            assert(
              fA.count('data') === fAData + 1,
              'leader unaffected by rider failure',
            );
            await drain();

            // Leader finish failure: riders still get their data; the leader
            // emits error and its own next window retries.
            fAData = fA.count('data');
            failOn = resolverCalls + 1;
            await admin`update users set nickname = nickname where id = 1`;
            await fA.next('error');
            await fB.next('data');
            await fA.next('data'); // the walker's retry window
            assert(fA.count('data') === fAData + 1, 'leader recovered');
            await drain();

            // Destroyed mid-ride: the leader's finish destroys the rider after
            // it was collected — its emit is skipped and its ride closes on a
            // gone registration.
            fBData = fB.count('data');
            onCall = () => fB.sub.destroy();
            await admin`update users set nickname = nickname where id = 1`;
            await fA.next('data');
            await fB.seen('destroy');
            await sleep(500);
            assert(fB.count('data') === fBData, 'destroyed rider never emits');

            // A mark landing mid-ride reschedules the rider (and the leader):
            // the armed resolver keeps the shared refresh in flight while a
            // second write commits.
            fC = watch(
              flaky.user.findMany({ ...query, subscribe: { throttle: 400 } }),
              'fC',
              20000,
            );
            await fC.seen('data');
            await drain();
            fAData = fA.count('data');
            const fCData = fC.count('data');
            slowUntil = Date.now() + 2000;
            // The hook fires inside the resolver, so the first refresh is
            // provably past dispatch when the second write commits: a
            // wall-clock wait let a late mark coalesce into that refresh
            // under load, and one refresh emits once, not twice.
            const inFlight = new Promise<void>((resolve, reject) => {
              const timer = setTimeout(
                () => reject(new Error('the churn refresh never dispatched')),
                20000,
              );
              onCall = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            await admin`update users set nickname = nickname where id = 1`;
            await inFlight;
            await admin`update users set nickname = nickname where id = 1`;
            await fA.atLeast('data', fAData + 2);
            await fC.atLeast('data', fCData + 2);
            slowUntil = 0;
            assert(
              fA.count('data') === fAData + 2 &&
                fC.count('data') === fCData + 2,
              'mid-ride mark yields exactly one follow-up refresh each',
            );

            // A shared statement failure reaches every participant, and every
            // participant stays stale (retried at its own window).
            const badQuery = {
              where: { id: 1 },
              select: { id: true, distance: { args: { from: 'junk' } } },
            };
            badA = watch(
              flaky.place.findOne({ ...badQuery, subscribe: true }),
              'badA',
            );
            badB = watch(
              flaky.place.findOne({
                ...badQuery,
                subscribe: { throttle: 400 },
              }),
              'badB',
            );
            await Promise.all([badA.seen('error'), badB.seen('error')]);
            // Both keep retrying, backed off, and each says so once per
            // failure streak (B149): the retries show in the counter only.
            const errors = flaky.$metrics().live.refreshErrors;
            for (
              let n = 0;
              flaky.$metrics().live.refreshErrors < errors + 2;
              n++
            ) {
              assert(n < 200, 'the failing refreshes never retried');
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert(
              badA.count('error') === 1 && badB.count('error') === 1,
              'one error per streak',
            );
          } finally {
            for (const w of [fA, fB, fC, badA, badB]) w?.sub.destroy();
            await flaky.$execute.end();
          }
        },
      );

      await t.step(
        'share groups: late joiners ride the statement in flight',
        async () => {
          await syncStream();
          // The slow place.nameLength (~0.4s per row) keeps a statement in
          // flight long enough to subscribe into it; this client's own
          // metrics count leaders (refreshes) and everyone served by another
          // member's statement (rides) — specs/subscription-index.md "Late
          // joiners".
          const slow = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            custom: slowCustom as never,
            // Whole-statement refreshes, like the matrix's main client:
            // slim flights and late joiners are what these steps pin
            // (keyed_test.ts owns the keyed path).
            subscribe: {
              throttle: 40,
              emitUnchanged: true,
              keyedRefreshCap: 0,
            },
          }) as Loose;
          const live = () => slow.$metrics().live;
          const query = {
            where: { id: { in: [1, 2] } },
            orderBy: { id: 'asc' },
            select: { id: true, nameLength: true },
          };
          const open: Loose[] = [];
          const sub = (subscription: Loose, label: string) => {
            // pg_sleep(0.4) per row per statement — every wait needs room.
            const w = watch(subscription, label, 20000);
            open.push(w);
            return w;
          };
          // Wait for this client to go quiet: no refresh, ride or mark for a
          // stretch longer than the slow statement — every timed scenario
          // below assumes no flight is in progress when it starts.
          const settle = async () => {
            for (;;) {
              const m = live();
              await sleep(1200);
              const n = live();
              if (
                n.refreshes === m.refreshes && n.rides === m.rides &&
                n.marks === m.marks
              ) return;
            }
          };
          /** Poll a condition instead of guessing at it with the clock. */
          const until = async (ready: () => boolean, what: string) => {
            for (let n = 0; !ready(); n++) {
              assert(n < 2000, what);
              await sleep(10);
            }
          };
          const expect = (
            before: Loose,
            refreshes: number,
            rides: number,
            what: string,
          ) => {
            const now = live();
            assert(
              now.refreshes - before.refreshes === refreshes &&
                now.rides - before.rides === rides,
              `${what}: expected +${refreshes} refreshes / +${rides} rides, got +${
                now.refreshes - before.refreshes
              } / +${now.rides - before.rides}`,
            );
          };
          try {
            // Page-load fan-in: a twin created while the first's initial
            // statement is in flight rides it — one statement, two answers,
            // no shared result objects.
            let before = live();
            const a = sub(
              slow.place.findMany({ ...query, subscribe: true }),
              'lateA',
            );
            const b = sub(
              slow.place.findMany({ ...query, subscribe: { throttle: 400 } }),
              'lateB',
            );
            const [dataA, dataB] = await Promise.all([
              a.seen('data'),
              b.seen('data'),
            ]);
            expect(before, 1, 1, 'initial fan-in');
            assert(
              sameValue(dataA.args[0], dataB.args[0]),
              'both answered from the same rows',
            );
            assert(
              dataA.args[0].data[0] !== dataB.args[0].data[0],
              'each participant emits its own objects',
            );
            // Exact kinds join on the whole query.
            before = live();
            const cA = sub(
              slow.place.count({ where: query.where, subscribe: true }),
              'cntA',
            );
            const cB = sub(
              slow.place.count({ where: query.where, subscribe: true }),
              'cntB',
            );
            await Promise.all([cA.seen('data'), cB.seen('data')]);
            expect(before, 1, 1, 'count twins');
            cA.sub.destroy();
            cB.sub.destroy();
            // Aggregate and groupBy twins likewise (their finishes copy the
            // wrapper row whole when the rows are shared).
            before = live();
            const aggQuery = { _count: true, where: query.where };
            const groupQuery = {
              by: ['name'],
              _count: true,
              where: query.where,
              orderBy: { name: 'asc' },
              pageSize: 5,
            };
            const kinds = [
              sub(
                slow.place.aggregate({ ...aggQuery, subscribe: true }),
                'aggA',
              ),
              sub(
                slow.place.aggregate({ ...aggQuery, subscribe: true }),
                'aggB',
              ),
              sub(
                slow.place.groupBy({ ...groupQuery, subscribe: true }),
                'grpA',
              ),
              sub(
                slow.place.groupBy({ ...groupQuery, subscribe: true }),
                'grpB',
              ),
            ];
            await Promise.all(kinds.map((w) => w.seen('data')));
            expect(before, 2, 2, 'aggregate and groupBy twins');
            const firstData = (w: Loose) =>
              w.events.find((e: Watched) => e.type === 'data')!.args[0];
            assert(
              sameValue(firstData(kinds[2]), firstData(kinds[3])),
              'groupBy twins agree',
            );
            for (const w of kinds) w.sub.destroy();

            // A projection the in-flight superset does not cover runs its
            // own statement — which is then the flight later arrivals join.
            before = live();
            a.sub.reload(); // {id, nameLength} in flight
            const wide = sub(
              slow.place.findMany({
                ...query,
                select: { ...query.select, name: true },
                subscribe: { throttle: 400 },
              }),
              'wide',
            );
            const narrow = sub(
              slow.place.findMany({
                ...query,
                select: { id: true },
                subscribe: { throttle: 400 },
              }),
              'narrow',
            );
            const [, wideData, narrowData] = await Promise.all([
              a.next('data'),
              wide.seen('data'),
              narrow.seen('data'),
            ]);
            expect(before, 2, 1, 'uncovered projection leads, covered joins');
            assert(
              typeof wideData.args[0].data[0].name === 'string',
              'the wide member got its own column',
            );
            assert(
              Object.keys(narrowData.args[0].data[0]).join() === 'id',
              'the joiner is projected to its own select',
            );
            wide.sub.destroy();
            narrow.sub.destroy();
            await settle();

            // A paginated member never joins a count-less statement.
            // friend_ships is REPLICA IDENTITY FULL, so a `note` update
            // (projection only) is count-neutral and the leader's refresh
            // runs the slice alone (slim); `fresh` subscribes while that
            // statement is in flight and leads its own, with the total.
            const fsQuery = {
              where: { userId: 1 },
              orderBy: { friendId: 'asc' },
              select: { userId: true, friendId: true, noteLength: true },
              pageSize: 2,
            };
            before = live();
            const fa = sub(
              slow.friendShip.findMany({ ...fsQuery, subscribe: true }),
              'fsA',
            );
            const fb = sub(
              slow.friendShip.findMany({
                ...fsQuery,
                subscribe: { throttle: 400 },
              }),
              'fsB',
            );
            await Promise.all([fa.seen('data'), fb.seen('data')]);
            expect(before, 1, 1, 'friendship twins fan in');
            {
              // This client's own replication stream races the first write.
              const seen = fa.count('data');
              let n = 0;
              while (fa.count('data') === seen) {
                await admin`update friend_ships set note = ${'late-' + n++}
                            where user_id = 1 and friend_id = 2`;
                await sleep(300);
                assert(n < 30, 'slow client never went live');
              }
              await settle();
            }
            before = live();
            const faData = fa.count('data');
            const fbData = fb.count('data');
            await admin`update friend_ships set note = 'late-slim'
                        where user_id = 1 and friend_id = 2`;
            // Subscribe inside fa's slim statement: the counter is bumped at
            // dispatch, so this waits for that flight rather than guessing at
            // it with the clock — overshooting used to leave `fresh` leading
            // a flight of its own with nothing to join.
            await until(
              () => live().refreshes > before.refreshes,
              'fa never led the slim refresh',
            );
            const fresh = sub(
              slow.friendShip.findMany({
                ...fsQuery,
                subscribe: { throttle: 100 },
              }),
              'fresh',
            );
            await Promise.all([
              fa.atLeast('data', faData + 1),
              fb.atLeast('data', fbData + 1),
              fresh.seen('data'),
            ]);
            expect(before, 2, 1, 'fresh member leads despite the flight');
            assert(
              live().countsReused - before.countsReused === 1,
              'the leader reused its total',
            );
            assert(fresh.sub.count >= 2, 'the fresh member counted for itself');
            await settle();

            // A leader destroyed mid-flight leaves nothing to join: the
            // marks a joiner would inherit went with it.
            before = live();
            a.sub.reload();
            const k = sub(
              slow.place.findMany({ ...query, subscribe: { throttle: 400 } }),
              'k',
            );
            a.sub.destroy();
            const m = sub(
              slow.place.findMany({ ...query, subscribe: { throttle: 400 } }),
              'm',
            );
            await Promise.all([k.seen('data'), m.seen('data')]);
            expect(before, 2, 1, 'joiner served, late arrival leads');

            // A shared statement that fails fails its joiners too; each
            // retries at its own window.
            before = live();
            const badQuery = {
              where: { id: 1 },
              select: { id: true, distance: { args: { from: 'junk' } } },
            };
            const badA = sub(
              slow.place.findOne({ ...badQuery, subscribe: true }),
              'badA',
            );
            const badB = sub(
              slow.place.findOne({
                ...badQuery,
                subscribe: { throttle: 400 },
              }),
              'badB',
            );
            await Promise.all([badA.seen('error'), badB.seen('error')]);
            assert(
              live().rides - before.rides >= 1,
              'the joiner shared the failure',
            );
            badA.sub.destroy();
            badB.sub.destroy();
          } finally {
            for (const w of open) w.sub.destroy();
            await slow.$execute.end();
          }

          // Participants of one execution never alias: json, array and
          // GeoJSON values are copied per reader (decode.ts `shared`), so a
          // consumer mutating its own payload cannot reach a twin's.
          const jsonQuery = {
            where: { id: 1 },
            select: { id: true, settings: true, tags: true },
          };
          const jA = watch(
            client.user.findOne({ ...jsonQuery, subscribe: true }),
            'jsonA',
          );
          const jB = watch(
            client.user.findOne({
              ...jsonQuery,
              subscribe: { throttle: 400 },
            }),
            'jsonB',
          );
          const [initialA, initialB] = await Promise.all([
            jA.seen('data'),
            jB.seen('data'),
          ]);
          assert(
            sameValue(initialA.args[0], initialB.args[0]) &&
              initialA.args[0].settings !== initialB.args[0].settings &&
              initialA.args[0].tags !== initialB.args[0].tags,
            'joiner decodes its own copies',
          );
          await admin`update users set nickname = nickname where id = 1`;
          const [rideA, rideB] = await Promise.all([
            jA.next('data'),
            jB.next('data'),
          ]);
          rideA.args[0].settings.mutated = true;
          rideA.args[0].tags.push('mutated');
          assert(
            !('mutated' in rideB.args[0].settings) &&
              !rideB.args[0].tags.includes('mutated'),
            'a rider decodes its own copies',
          );
          jA.sub.destroy();
          jB.sub.destroy();
        },
      );

      await t.step(
        'string-URL clients get a configured connection',
        async () => {
          const viaUrl = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            custom: custom as never,
            subscribe: { throttle: 30 },
          }) as Loose;
          const w = watch(viaUrl.label.count({ subscribe: true }));
          await w.seen('data');
          // This client's own replication stream races the first write — poll.
          const before = w.count('data');
          let n = 0;
          while (w.count('data') === before) {
            await admin`insert into labels (name) values (${'via-url-' + n++})`;
            await sleep(250);
            assert(n < 30, 'via-url client never went live');
          }
          w.sub.destroy();
          await viaUrl.$execute.end();
        },
      );

      // ---------------- transport filtering (backlog B36) -------

      await t.step(
        'the transport decodes only the tables the trie watches',
        async () => {
          const filtered = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            custom: custom as never,
            subscribe: { throttle: 30 },
          }) as Loose;
          // What cosmo hands the fork (specs/subscriptions.md "Transport
          // filtering"): the trie's table set, asked per change.
          const decodes = (filtered.$execute.options as Loose)
            .subscribe_tables as (schema: string, table: string) => boolean;
          assert(!decodes('public', 'labels'), 'nothing watched yet');
          const labels = watch(
            filtered.label.count({ subscribe: true }),
            'filtered',
          );
          await labels.seen('data');
          assert(decodes('public', 'labels'), 'a registered table decodes');
          assert(
            !decodes('public', 'big_refs'),
            'an unregistered one does not',
          );
          // This client's own stream races the first write — poll.
          const before = labels.count('data');
          let n = 0;
          while (labels.count('data') === before) {
            await admin`insert into labels (name) values (${'b36-' + n++})`;
            await sleep(250);
            assert(n < 30, 'filtered client never went live');
          }
          // pgoutput announces each relation once per session: big_refs is
          // announced *here*, while the predicate still says no.
          await admin`insert into big_refs (user_id) values (1)`;
          await sleep(300);
          // Registering it now must be honored from its very next change. A
          // verdict remembered at announcement time (fork < 3.8.1) is silent
          // staleness: the mark never arrives and this query sits on the rows
          // it first read, forever.
          const refs = watch(
            filtered.bigRef.count({ subscribe: true }),
            'widened',
          );
          await refs.seen('data');
          assert(decodes('public', 'big_refs'), 'the set widened');
          const widened = refs.next('data');
          await admin`insert into big_refs (user_id) values (1)`;
          await widened;
          // …and destroying the last query on a table narrows it again.
          refs.sub.destroy();
          assert(!decodes('public', 'big_refs'), 'the set narrowed');
          labels.sub.destroy();
          await filtered.$execute.end();
          // Leave later steps' data untouched.
          await admin`delete from big_refs`;
          await admin`delete from labels where name like 'b36-%'`;
        },
      );

      // ---------------- M6: include precision ----------------

      await t.step(
        'include precision: nested wheres + join-key propagation',
        async () => {
          await syncStream();
          const newArticle = (userId: number, slug: string) =>
            admin`insert into articles (user_id, slug, tags, created_at)
                  values (${userId}, ${slug}, '{}', now())`;
          const newComment = (userId: number, articleId: number) =>
            admin`insert into comments (user_id, article_id, content)
                  values (${userId}, ${articleId}, 'm6')`;

          // hasMany: a pinned root PK narrows the include table to its FK.
          const mine = watch(
            client.user.findOne({
              where: { id: 1 },
              include: { Articles: true, Comments: undefined },
              subscribe: true,
            }),
            'has-many',
          );
          // hasMany + nested where: both conjuncts AND on comments.
          const filtered = watch(
            client.article.findOne({
              where: { id: 1 },
              include: { Comments: { where: { userId: 2 } } },
              subscribe: true,
            }),
            'nested-where',
          );
          // Depth 2: nested where still extracts, propagation stops at hop 1.
          const deep = watch(
            client.user.findOne({
              where: { id: 1 },
              include: {
                Articles: { include: { Comments: { where: { userId: 2 } } } },
              },
              subscribe: true,
            }),
            'depth-2',
          );
          await Promise.all([
            mine.next('data'),
            filtered.next('data'),
            deep.next('data'),
          ]);

          await newArticle(2, 'm6-other');
          await mine.quiet('data', 250, "another author's article");
          await newArticle(1, 'm6-mine');
          await mine.next('data');

          await newComment(1, 1); // join hit, nested miss
          await newComment(2, 3); // nested hit, join miss
          await filtered.quiet('data', 250, 'one conjunct failing suffices');
          await deep.quiet('data', 250, 'depth-2 nested where misses');
          await newComment(2, 1);
          await Promise.all([filtered.next('data'), deep.next('data')]);
          for (const w of [mine, filtered, deep]) w.sub.destroy();

          // belongsTo: a pinned FK narrows the target to its PK; a pinned
          // root PK cannot (the far value is data-dependent).
          await syncStream();
          const byArticle = watch(
            client.comment.findMany({
              where: { articleId: 3 },
              include: { Article: true },
              subscribe: true,
            }),
            'belongs-to',
          );
          const byId = watch(
            client.comment.findMany({
              where: { id: 1 },
              include: { Article: true },
              subscribe: true,
            }),
            'belongs-to-unpinned',
          );
          await Promise.all([byArticle.next('data'), byId.next('data')]);
          const byIdRefresh = byId.next('data');
          await newArticle(2, 'm6-unrelated');
          await byArticle.quiet('data', 250, 'unrelated article');
          await byIdRefresh;
          await admin`update articles set tags = '{m6}' where id = 3`;
          await byArticle.next('data');
          byArticle.sub.destroy();
          byId.sub.destroy();

          // through: the join table narrows on the near column, the far
          // target stays at the floor; at depth 2 nothing propagates.
          // Earlier steps truncate labels — mint the one we attach up front
          // (a labels insert is itself a far-target floor refresh).
          const [{ id: spare }] = await admin`insert into labels (name)
                      values ('m6-spare') returning id`;
          await syncStream();
          const labels = watch(
            client.article.findOne({
              where: { id: 1 },
              include: { LabelsViaArticleLabels: true },
              subscribe: true,
            }),
            'through',
          );
          const deepLabels = watch(
            client.user.findOne({
              where: { id: 1 },
              include: {
                Articles: { include: { LabelsViaArticleLabels: true } },
              },
              subscribe: true,
            }),
            'through-depth-2',
          );
          await Promise.all([labels.next('data'), deepLabels.next('data')]);
          const deepRefresh = deepLabels.next('data');
          await admin`insert into article_labels (article_id, label_id)
                      values (3, ${spare})`;
          await labels.quiet('data', 250, 'other article labelled');
          await deepRefresh;
          await admin`insert into labels (name) values ('m6')`;
          await labels.next('data');
          await admin`insert into article_labels (article_id, label_id)
                      select 1, id from labels where name = 'm6'`;
          await labels.next('data');
          labels.sub.destroy();
          deepLabels.sub.destroy();

          // Polymorphic: a pinned root propagates to no arm.
          await syncStream();
          const rev = watch(
            client.revision.findOne({
              where: { id: 1 },
              include: { Record: true },
              subscribe: true,
            }),
            'polymorphic',
          );
          await rev.next('data');
          await admin`update videos set title = 'M6 cooking' where id = 2`;
          await rev.next('data');
          rev.sub.destroy();

          // An include plus its own _count is one reference (B92): the
          // pinned root's join key bounds both, so another author's article
          // is silent; a lone _count keeps propagation and takes its own
          // where; `_count: true` references every list relation.
          await syncStream();
          const twice = watch(
            client.user.findOne({
              where: { id: 1 },
              include: {
                Articles: true,
                _count: { select: { Articles: true } },
              },
              subscribe: true,
            }),
            'two-references',
          );
          const counted = watch(
            client.user.findOne({
              where: { id: 1 },
              select: {
                id: true,
                _count: {
                  select: {
                    Articles: { where: { slug: 'hello' } },
                    Comments: undefined,
                  },
                },
              },
              subscribe: true,
            }),
            'lone-count',
          );
          const countAll = watch(
            client.user.findOne({
              where: { id: 1 },
              include: { _count: true },
              subscribe: true,
            }),
            'count-all',
          );
          await Promise.all([
            twice.next('data'),
            counted.next('data'),
            countAll.next('data'),
          ]);
          await newArticle(2, 'm6-twice');
          await twice.quiet('data', 250, 'include + _count: other author');
          await counted.quiet('data', 250, 'count: other author');
          await countAll.quiet('data', 250, 'count-all: other author');
          const countAllRefresh = countAll.next('data');
          const twiceRefresh = twice.next('data');
          await newArticle(1, 'm6-not-hello');
          await counted.quiet('data', 250, 'count: nested slug miss');
          await countAllRefresh;
          await twiceRefresh;
          await admin`update articles set tags = '{m6}' where id = 1`;
          await counted.next('data');
          for (const w of [twice, counted, countAll]) w.sub.destroy();

          // Decode-family mismatch (int8 FK → int4 PK): no propagation.
          await syncStream();
          await admin`insert into big_refs (user_id) values (1)`;
          const mismatch = watch(
            client.bigRef.findMany({
              where: { userId: 1 },
              include: { User: true },
              subscribe: true,
            }),
            'family-mismatch',
          );
          const matched = watch(
            client.comment.findMany({
              where: { userId: 1 },
              include: { User: true },
              subscribe: true,
            }),
            'family-match',
          );
          await Promise.all([mismatch.next('data'), matched.next('data')]);
          await admin`insert into users (name, email, tags, settings)
                      values ('M6', 'm6@x.com', '{}', '{}')`;
          await mismatch.next('data');
          await matched.quiet('data', 250, 'users.id = 1 excludes a new user');
          mismatch.sub.destroy();
          matched.sub.destroy();

          // Leave later steps' data untouched.
          await admin`delete from comments where content = 'm6'`;
          await admin`delete from article_labels
                      where label_id in (select id from labels where name like 'm6%')`;
          await admin`delete from labels where name like 'm6%'`;
          await admin`delete from articles where slug like 'm6-%'`;
          await admin`update articles set tags = '{t1}' where id = 1`;
          await admin`update articles set tags = '{t1,t2}' where id = 3`;
          await admin`update videos set title = 'Cooking pasta' where id = 2`;
        },
      );

      for (const sub of watched) sub.destroy(); // idempotent; see `watched`
      sentinel.destroy();
      await sleep(50);
      await sql.end();
      await admin.end();
    },
  );
});

test('live: a subscription destroyed mid-refresh raises nothing (B104)', async (t) => {
  // specs/subscriptions.md "A subscription destroyed while its refresh waits
  // or runs": queued behind the concurrency cap, joined to a statement in
  // flight, after its statement returned, and inside its finish. None of
  // them may throw, emit, or count as a refresh error — and an unhandled
  // rejection exits the process on Deno and Node alike.
  await withDatabase(
    'live_destroy',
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

      // Fired when a live statement returns, before its rows reach the
      // subscription — the moment a socket-close teardown can land on.
      let onLive: (() => void) | undefined;
      // Fired inside the finish, by an app resolver.
      let onResolve: (() => void) | undefined;
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) => {
                onResolve?.();
                return rows.map((row) => row.id * 10);
              },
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
      };
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: url,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        subscribe: { throttle: 20, selfWrite: false },
        onQuery: (event: QueryEvent) => {
          if (event.live) onLive?.();
        },
      });
      const writer = postgres(url, { prepare: false });
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => void rejections.push(reason);
      process.on('unhandledRejection', onRejection);
      const metrics = () => ({ ...client.$metrics().live });
      /** Wait for `flag()`, then let whatever was in flight land. */
      const until = async (flag: () => boolean, what: string) => {
        for (let i = 0; i < 400 && !flag(); i++) await sleep(25);
        assert(flag(), `timed out waiting for ${what}`);
        await sleep(150);
      };

      try {
        await t.step('a burst destroyed together', async () => {
          // Forty distinct queries, so forty statements: eight take the
          // default concurrency slots and thirty-two queue for one.
          const burst = Array.from(
            { length: 40 },
            (_, i) =>
              watch(
                client.label.findMany({
                  where: { id: { gt: -1 - i } },
                  subscribe: true,
                }),
                `burst-${i}`,
              ),
          );
          await Promise.all(burst.map((w) => w.seen('data')));
          await untilStreaming(writer);
          const before = metrics();
          let returned = 0;
          onLive = () => {
            if (returned++ === 0) { for (const w of burst) w.sub.destroy(); }
          };
          await writer`insert into labels (name) values ('burst')`;
          await until(() => returned > 0, 'the burst to refresh');
          onLive = undefined;
          const after = metrics();
          assert(
            after.refreshes - before.refreshes <= 8,
            `only the refreshes holding a slot ran: ${
              after.refreshes - before.refreshes
            }`,
          );
          assert(
            after.refreshErrors === before.refreshErrors,
            'a refresh cut short by its own destroy is not an error',
          );
          assert(
            burst.every((w) => w.count('error') === 0),
            'nothing reached a subscriber',
          );
          assert(rejections.length === 0, `unhandled: ${rejections}`);
        });

        await t.step('a late joiner destroyed while it waits', async () => {
          const lead = watch(
            client.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
            'lead',
          );
          const joiner = watch(
            client.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
            'joiner',
          );
          await Promise.all([lead.seen('data'), joiner.seen('data')]);
          const before = metrics();
          const leadData = lead.count('data');
          const joinerData = joiner.count('data');
          // The lead's statement is still the group's flight: the joiner's
          // refresh attaches to it, then the joiner goes.
          onLive = () => {
            onLive = undefined;
            joiner.sub.reload();
            joiner.sub.destroy();
          };
          lead.sub.reload();
          await lead.atLeast('data', leadData + 1);
          await sleep(100);
          const after = metrics();
          assert(after.rides - before.rides === 1, 'the joiner joined');
          assert(after.refreshes - before.refreshes === 1, 'one statement');
          assert(
            after.refreshErrors === before.refreshErrors,
            'and no error',
          );
          assert(
            joiner.count('data') === joinerData &&
              joiner.count('error') === 0,
            'the joiner emitted nothing',
          );
          lead.sub.destroy();
          assert(rejections.length === 0, `unhandled: ${rejections}`);
        });

        await t.step('destroyed after its statement returned', async () => {
          const w = watch(
            client.label.findMany({
              where: { name: { startsWith: 'b' } },
              subscribe: true,
            }),
            'returned',
          );
          await w.seen('data');
          const before = metrics();
          let fired = false;
          onLive = () => {
            onLive = undefined;
            fired = true;
            w.sub.destroy();
          };
          w.sub.reload();
          await until(() => fired, 'the statement');
          const after = metrics();
          assert(after.refreshes - before.refreshes === 1, 'it was issued');
          assert(
            after.refreshErrors === before.refreshErrors,
            'its rows were dropped, not failed on',
          );
          assert(
            w.count('data') === 1 && w.count('error') === 0,
            'nothing emitted',
          );
          assert(rejections.length === 0, `unhandled: ${rejections}`);
        });

        await t.step('destroyed while its finish runs', async () => {
          const w = watch(
            client.user.findMany({
              select: { id: true, totalFBFriends: true },
              subscribe: true,
            }),
            'finish',
          );
          await w.seen('data');
          const before = metrics();
          let fired = false;
          onResolve = () => {
            onResolve = undefined;
            fired = true;
            w.sub.destroy();
          };
          w.sub.reload();
          await until(() => fired, 'the resolver');
          const after = metrics();
          assert(
            after.refreshErrors === before.refreshErrors,
            'the projection never ran for it',
          );
          assert(
            w.count('data') === 1 && w.count('error') === 0,
            'nothing emitted',
          );
          assert(rejections.length === 0, `unhandled: ${rejections}`);
        });
      } finally {
        process.off('unhandledRejection', onRejection);
        for (const sub of watched) sub.destroy();
        await client.$disconnect();
        await writer.end();
      }
    },
  );
});
