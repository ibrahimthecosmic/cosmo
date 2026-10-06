// M6 emit suppression (specs/subscription-index.md "Emit suppression",
// specs/subscriptions.md emit contract): a refresh whose final payload is
// unchanged since the last settled `data` emit stays silent — the SELECT
// still runs (over-invalidation costs a statement, never a render) — while
// the settled-marker guarantee, explicit refreshes (reload / patch /
// navigation), error recovery, unhashable payloads and per-member hashing
// inside share groups all keep emitting. Driven through the full pipeline
// (pull → generate → createClient) against the fork's transaction stream.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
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

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Watched {
  type: string;
  args: Loose[];
}

/** Attach to every subscription event; `next()` resolves on the next event
 * of a type from the moment of the call, `quiet()` asserts none arrives. */
function watch(sub: Loose, label = 'sub') {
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
    count(type: string): number {
      return events.filter((e) => e.type === type).length;
    },
  };
}

test('M6 emit suppression', async (t) => {
  await withDatabase(
    'suppress',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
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

      // A controllable user resolver: hold one call at a gate (lets a write
      // land mid-refresh), fail once on demand, or hand back unserializable
      // values (functions) to defeat the payload hash.
      let hold: { entered: () => void; released: Promise<void> } | undefined;
      let failNext = false;
      let returnFunctions = false;
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: async (rows: { id: number }[]) => {
                if (failNext) {
                  failNext = false;
                  throw new Error('m6 resolver failure');
                }
                const gate = hold;
                hold = undefined;
                if (gate !== undefined) {
                  gate.entered();
                  await gate.released;
                }
                return rows.map((row) =>
                  returnFunctions ? () => row.id : row.id * 10
                );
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

      let statements = 0;
      const sql = postgres(url, {
        max: 1,
        debug: () => statements++,
        publications: 'cosmo',
      });
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        subscribe: { throttle: 40 },
      }) as Loose;
      await client.user.count(); // warm the connection (catalog fetch)

      /** Poll until the engine placed a mark it had not at `before` — the
       * write behind it reached the client (backlog B185). */
      async function marked(before: number): Promise<void> {
        for (let i = 0; client.$metrics().live.marks === before; i++) {
          assert(i < 400, 'the write never marked a subscription');
          await sleep(25);
        }
      }

      /** Poll until `n` more statements ran than at `mark`. */
      async function refreshed(
        mark: number,
        n = 1,
        timeoutMs = 3000,
      ): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        while (statements < mark + n) {
          if (Date.now() > deadline) return false;
          await sleep(15);
        }
        return true;
      }

      // ---------------- the core rule ----------------

      await t.step(
        'unchanged refresh runs its statement, emits nothing',
        async () => {
          const w = watch(
            client.comment.findMany({
              where: { articleId: 1 },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'comments',
          );
          try {
            const initial = await w.next('data');
            assert(initial.args[0].data.length === 2, 'initial window');
            assert(initial.args[1] === true, 'initial emit is settled');

            // One no-op write once the stream is live. A same-value update:
            // replication still delivers it, the equality index keeps the
            // subscription (article_id = 1), the refresh runs — and the payload
            // is byte-identical. Not a retry loop: under load a retried write's
            // late refresh landed in the next segment's count.
            await untilStreaming(admin);
            let mark = statements;
            await admin`update comments set content = content where id = 1`;
            assert(await refreshed(mark), 'the no-op write refreshed');
            await w.quiet('data', 300, 'unchanged payload is not re-emitted');

            // A real change emits (and re-arms the hash on the new payload)…
            mark = statements;
            await admin`insert into comments (user_id, article_id, content)
                    values (2, 1, 'm6-changed')`;
            const changed = await w.next('data');
            assert(
              changed.args[0].data.length === 3,
              'changed payload emitted',
            );
            assert(changed.args[1] === true, 'settled');
            assert(statements - mark === 1, 'one statement for the change');

            // …after which the same no-op is silent again.
            mark = statements;
            await admin`update comments set content = content where id = 1`;
            assert(await refreshed(mark), 'refresh ran after the second no-op');
            await w.quiet('data', 300, 'still silent on unchanged payload');

            // reload(): an explicit ask always answers, unchanged or not.
            mark = statements;
            w.sub.reload();
            const reloaded = await w.next('data');
            assert(reloaded.args[0].data.length === 3, 'reload re-answers');
            assert(statements - mark === 1, 'reload is one statement');

            // patch() with the same query: `patch` → `loading` → unconditional data.
            w.sub.patch({ where: { articleId: 1 }, orderBy: { id: 'asc' } });
            const patched = await w.next('data');
            assert(
              patched.args[0].data.length === 3,
              'patch re-answers unchanged',
            );
            assert(
              w.count('patch') === 1 && w.count('loading') >= 2,
              'patch flow',
            );
          } finally {
            // A failure above must not leave this subscription live: the
            // twins step below would count its refresh (as one gate run did).
            w.sub.destroy();
            await admin`delete from comments where content = 'm6-changed'`;
          }
        },
      );

      // ---------------- settled-marker guarantee ----------------

      await t.step(
        'a non-settled emit makes the next refresh unconditional',
        async () => {
          const u = watch(
            client.user.findMany({
              where: { id: { gt: 0 } },
              orderBy: { id: 'asc' },
              select: { id: true, name: true, totalFBFriends: true },
              subscribe: true,
            }),
            'users',
          );
          const initial = await u.next('data');
          const originalName = initial.args[0].data[0].name as string;
          let release = () => {};
          try {
            // Hold the resolver, change a projected value, and place a no-op
            // write's mark while the refresh is held inside the resolver: the
            // emit carries last=false (a rerun is pending). Released on the
            // engine's mark count, not a clock — a slow stream otherwise
            // lets the refresh finish first (backlog B185).
            const entered = new Promise<void>((resolve) => {
              hold = {
                entered: resolve,
                released: new Promise<void>((open) => release = open),
              };
            });
            await admin`update users set name = 'm6-burst' where id = 1`;
            await Promise.race([
              entered,
              sleep(8000).then(() => {
                throw new Error('the burst refresh never reached the resolver');
              }),
            ]);
            const marks = client.$metrics().live.marks;
            await admin`update users set name = name where id = 1`;
            await marked(marks);
            release();
            const burst = await u.next('data');
            assert(burst.args[0].data[0].name === 'm6-burst', 'burst payload');
            assert(burst.args[1] === false, 'mid-burst emit is non-settled');

            // The rerun's payload is identical — it still emits, settled.
            const settledEmit = await u.next('data');
            assert(
              settledEmit.args[0].data[0].name === 'm6-burst',
              'same payload re-emitted for the settled marker',
            );
            assert(settledEmit.args[1] === true, 'carries last=true');

            // Now settled and unchanged: a further no-op is silent.
            let mark = statements;
            await admin`update users set name = name where id = 1`;
            assert(await refreshed(mark), 'no-op refresh ran');
            await u.quiet('data', 300, 'settled + unchanged is silent');

            // ---------------- error resets the hash ----------------
            // The failing refresh emits `error` and reschedules; the retry's
            // payload equals the pre-error one and must still emit.
            failNext = true;
            mark = statements;
            await admin`update users set name = name where id = 1`;
            const failure = await u.next('error');
            assert(
              (failure.args[0] as Error).message.includes(
                'm6 resolver failure',
              ),
              'resolver failure surfaced',
            );
            const recovered = await u.next('data');
            assert(
              recovered.args[0].data[0].name === 'm6-burst',
              'recovery emits the unchanged payload',
            );
            assert(recovered.args[1] === true, 'recovery is settled');

            // ---------------- unhashable payloads always emit ----------------
            returnFunctions = true;
            u.sub.reload();
            const fnPayload = await u.next('data');
            assert(
              typeof fnPayload.args[0].data[0].totalFBFriends === 'function',
              'resolver handed back functions',
            );
            for (let round = 0; round < 2; round++) {
              mark = statements;
              await admin`update users set name = name where id = 1`;
              const again = await u.next('data');
              assert(
                typeof again.args[0].data[0].totalFBFriends === 'function',
                `unhashable payload emitted on refresh ${round + 1}`,
              );
            }
          } finally {
            // A failed step must not leave this subscription watching
            // `users` for the steps after it.
            hold = undefined;
            release();
            failNext = false;
            returnFunctions = false;
            u.sub.destroy();
            await admin`update users set name = ${originalName} where id = 1`;
          }
        },
      );

      // ---------------- navigation always answers ----------------

      await t.step(
        'page and cursor navigation emit unconditionally',
        async () => {
          const paged = watch(
            client.comment.findMany({
              where: { articleId: 1 },
              orderBy: { id: 'asc' },
              pageSize: 10,
              subscribe: true,
            }),
            'paged',
          );
          const first = await paged.next('data');
          paged.sub.jump(1); // same page, same payload
          const jumped = await paged.next('data');
          assert(
            jumped.args[0].count === first.args[0].count,
            'jump re-answers the unchanged page',
          );
          paged.sub.destroy();

          const cursor = watch(
            client.comment.findMany({
              cursor: { id: 1 },
              take: 5,
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'cursor',
          );
          const window = await cursor.next('data');
          cursor.sub.patch({
            cursor: { id: 1 },
            take: 5,
            orderBy: { id: 'asc' },
          });
          const repatched = await cursor.next('data');
          assert(
            repatched.args[0].data.length === window.args[0].data.length,
            'cursor patch re-answers the unchanged window',
          );
          cursor.sub.destroy();
        },
      );

      // ---------------- per-member hashing in share groups ----------------

      await t.step('riders and leaders suppress independently', async () => {
        // Tier-1 twins: one shared statement, zero emits on an unchanged
        // payload; a real change emits on both.
        const a = watch(
          client.comment.count({
            where: { articleId: 3 },
            subscribe: { throttle: 40 },
          }),
          'twinA',
        );
        const b = watch(
          client.comment.count({
            where: { articleId: 3 },
            subscribe: { throttle: 400 },
          }),
          'twinB',
        );
        await Promise.all([a.next('data'), b.next('data')]);
        let mark = statements;
        await admin`update comments set content = content where article_id = 3`;
        assert(await refreshed(mark), 'shared refresh ran');
        await sleep(150);
        assert(
          statements - mark === 1,
          `twins share one statement (got ${statements - mark})`,
        );
        await Promise.all([
          a.quiet('data', 250, 'leader silent on unchanged count'),
          b.quiet('data', 250, 'rider silent on unchanged count'),
        ]);
        await admin`insert into comments (user_id, article_id, content)
                  values (1, 3, 'm6-twins')`;
        const [emitA, emitB] = await Promise.all([
          a.next('data'),
          b.next('data'),
        ]);
        assert(emitA.args[0] === emitB.args[0], 'twins agree on the change');
        a.sub.destroy();
        b.sub.destroy();
        await admin`delete from comments where content = 'm6-twins'`;

        // Tier-2 pair over one superset: a change to `email` alters only the
        // email-member's projection — it emits, its name-selecting mate does
        // not, off the same execution.
        const byName = watch(
          client.user.findOne({
            where: { id: 2 },
            select: { id: true, name: true },
            subscribe: { throttle: 40 },
          }),
          'byName',
        );
        const byEmail = watch(
          client.user.findOne({
            where: { id: 2 },
            select: { id: true, email: true },
            subscribe: { throttle: 400 },
          }),
          'byEmail',
        );
        const [, emailInitial] = await Promise.all([
          byName.next('data'),
          byEmail.next('data'),
        ]);
        const originalEmail = emailInitial.args[0].email as string;
        mark = statements;
        await admin`update users set email = 'm6-tier2@example.test' where id = 2`;
        const emailEmit = await byEmail.next('data');
        assert(
          emailEmit.args[0].email === 'm6-tier2@example.test',
          'projection-affected member emits',
        );
        await sleep(150);
        assert(
          statements - mark === 1,
          `tier-2 pair shared one statement (got ${statements - mark})`,
        );
        await byName.quiet('data', 200, 'unaffected projection stays silent');
        byName.sub.destroy();
        byEmail.sub.destroy();
        await admin`update users set email = ${originalEmail} where id = 2`;
      });

      // ---------------- the per-client opt-out ----------------

      await t.step('emitUnchanged: true emits every refresh', async () => {
        const verbose = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          custom: custom as never,
          subscribe: { throttle: 40, emitUnchanged: true },
        }) as Loose;
        const w = watch(
          verbose.comment.count({ where: { articleId: 1 }, subscribe: true }),
          'verbose',
        );
        const initial = await w.next('data');
        // This client's own stream races the first write — poll with the
        // same no-op until an emit proves it live; every one of them is an
        // unchanged refresh, so each is emitted.
        let n = 0;
        while (w.count('data') === 1) {
          await admin`update comments set content = content where id = 1`;
          await sleep(250);
          assert(n++ < 30, 'opt-out client never went live');
        }
        await sleep(150); // drain any straggling liveness-poll refresh
        const before = w.count('data');
        await admin`update comments set content = content where id = 1`;
        const again = await w.next('data');
        assert(w.count('data') === before + 1, 'one emit per refresh');
        assert(again.args[0] === initial.args[0], 'same count re-emitted');
        assert(again.args[1] === true, 'settled');
        w.sub.destroy();
        await verbose.$execute.end();
      });

      await sleep(50);
      await sql.end();
      await admin.end();
    },
  );
});
