// M7 dynamic membership (specs/subscription-membership.md): after every
// refresh, each include hop's parent keys become equality conjuncts on the
// child table, so a child write for a parent outside the result never
// refreshes it. Every hop kind, the empty set, the cap, the opt-out, the
// snapshot/resync race, re-registration on navigation/patch, and resync
// under emit suppression — driven through the full pipeline (pull →
// generate → createClient) against the fork's transaction stream, with
// refreshes proven by the driver's statement counter.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  statementGate,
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
 * of a type from the moment of the call. */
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
    count(type: string): number {
      return events.filter((e) => e.type === type).length;
    },
    last(): Loose {
      const data = events.filter((e) => e.type === 'data');
      return data[data.length - 1].args[0];
    },
  };
}

test('M7 dynamic membership', async (t) => {
  await withDatabase(
    'membership',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      // Updates route precisely only where the old image shows the join
      // column (specs/subscriptions.md): FULL identity on the tables whose
      // updates this suite asserts quiet. (The fixture's users table carries
      // a USING INDEX identity on email, which hides `id` from updates.)
      // videos has a stored generated column: on Postgres 18 its updates are
      // writable only because subscription-setup publishes generated columns
      // (backlog B82), and they then carry `search` in both images.
      await admin.unsafe(
        'ALTER TABLE users REPLICA IDENTITY FULL; ALTER TABLE articles REPLICA IDENTITY FULL; ALTER TABLE comments REPLICA IDENTITY FULL; ALTER TABLE videos REPLICA IDENTITY FULL; ALTER TABLE labels REPLICA IDENTITY FULL; ALTER TABLE places REPLICA IDENTITY FULL; ALTER TABLE revisions REPLICA IDENTITY FULL; ALTER TABLE taggings REPLICA IDENTITY FULL',
      );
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

      // The race steps arm a held statement: the places CustomSql waits at
      // the gate, so a write can land after the snapshot and before the rows
      // return.
      let slowStatement = false;
      const gate = statementGate(url, 151);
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
            distance: {
              sql: (sql_: Loose, args: { from: unknown }) =>
                sql_`ST_Distance(location, ST_SetSRID(ST_GeomFromGeoJSON(${
                  JSON.stringify(args.from)
                }), 4326)::geography)`,
            },
            nameLength: {
              sql: (sql_: Loose) =>
                slowStatement
                  ? sql_`case when pg_advisory_xact_lock_shared(151) is null then char_length(name) end`
                  : sql_`char_length(name)`,
            },
          },
        },
      };

      /** A client plus a stream barrier: a broad sentinel on `counters`
       * turns "has this client's stream consumed everything up to here?"
       * into an awaitable. Each client has its own slot, so each has its
       * own sentinel. */
      function makeClient(subscribe: Record<string, unknown>) {
        const counter = { statements: 0, sentinelEmits: 0 };
        const sql = postgres(url, {
          max: 1,
          debug: () => counter.statements++,
          publications: 'cosmo',
        });
        const client = createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          custom: custom as never,
          defaultLang: 'en',
          subscribe: { throttle: 40, ...subscribe },
        }) as Loose;
        let sentinel: Loose;
        let seen = -1;
        let rows = -1;
        const waiters: (() => void)[] = [];
        async function ready(): Promise<void> {
          await client.user.count(); // warm the connection (catalog fetch)
          rows = Number(await client.counter.count());
          sentinel = client.counter.count({ subscribe: true });
          // The initial answer predates the replication slot — only a
          // refresh caused by a consumed write proves the stream is live.
          const initial = new Promise<void>((resolve) =>
            sentinel.once('data', () => resolve())
          );
          sentinel.on('data', (n: number) => {
            counter.sentinelEmits++;
            seen = n;
            waiters.splice(0).forEach((wake) => wake());
          });
          await initial;
          await sync();
        }
        /** Resolves once the sentinel reflects a fresh counters insert.
         * The slot joins the stream at the first transaction after it goes
         * live, so a write may need repeating; returns how many sentinel
         * refreshes (statements) the barrier caused. */
        async function sync(): Promise<number> {
          let inserted = 0;
          for (;;) {
            await admin`insert into counters default values`;
            rows++;
            inserted++;
            const woke = await Promise.race([
              new Promise<boolean>((wake) => waiters.push(() => wake(true))),
              sleep(600).then(() => false),
            ]);
            if (seen >= rows) return inserted;
            if (woke) continue; // an older refresh landed; wait for ours
          }
        }
        async function end(): Promise<void> {
          sentinel.destroy();
          await sleep(50);
          await sql.end();
        }
        return { client, counter, ready, sync, end };
      }

      // Every refresh emits `data` here (the observable), membership on.
      const precise = makeClient({ emitUnchanged: true });
      await precise.ready();
      const { client, counter, sync } = precise;

      /** Write, let the stream catch up, and assert the subscription did
       * not refresh — no statement ran, no data emitted. */
      async function unaffected(
        w: ReturnType<typeof watch>,
        write: () => Promise<unknown>,
        why: string,
      ): Promise<void> {
        const statements = counter.statements;
        const sentinelEmits = counter.sentinelEmits;
        const data = w.count('data');
        await write();
        await sync();
        await sleep(80); // a throttle window, in case a mark slipped through
        assert(
          w.count('data') === data,
          `${why}: expected no refresh, got ${w.count('data') - data} emits`,
        );
        // The sentinel's own refreshes (one statement, one emit each) are the
        // only statements allowed.
        const barrier = counter.sentinelEmits - sentinelEmits;
        assert(
          counter.statements === statements + barrier,
          `${why}: expected only the ${barrier} sentinel statement(s), saw ${
            counter.statements - statements
          }`,
        );
      }

      /** Write and assert the subscription refreshed. */
      async function affected(
        w: ReturnType<typeof watch>,
        write: () => Promise<unknown>,
      ): Promise<Loose> {
        const pending = w.next('data');
        await write();
        return (await pending).args[0];
      }

      const newArticle = (userId: number, slug: string) =>
        admin`insert into articles (user_id, slug, tags, created_at)
              values (${userId}, ${slug}, '{}', now())`;

      // ---------------- hasMany: the motivating list shape ----------------

      await t.step(
        'hasMany: only children of parents in the result refresh',
        async () => {
          // Visible users: Alice (1), Bob (2); Carol (3) is soft-deleted but
          // exists, so her articles are real child writes outside the set.
          const w = watch(
            client.user.findMany({
              include: { Articles: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'has-many',
          );
          const initial = await w.next('data');
          assert(initial.args[0].data.length === 2, 'two visible users');
          await unaffected(
            w,
            () => newArticle(3, 'm7-carol'),
            'article of a user outside the result',
          );
          const after = await affected(w, () => newArticle(1, 'm7-alice'));
          assert(
            after.data[0].Articles.some((a: Loose) => a.slug === 'm7-alice'),
            'the related insert refreshed and shows',
          );
          // The in-set child's delete refreshes (FULL identity: precise).
          await affected(
            w,
            () => admin`delete from articles where slug = 'm7-alice'`,
          );
          w.sub.destroy();

          // Where membership does not apply: a statically pinned hop (M6 wins,
          // same keys), a table a `_count` filter reads (every candidate
          // row's children, not the result's — a second scope), and the
          // constant-`[]` embed (reads nothing, floor kept). An embed plus its
          // own projected `_count` DOES get membership (B92): both read the
          // children of the same parent rows.
          await sync();
          const pinned = watch(
            client.user.findOne({
              where: { id: 1 },
              include: { Articles: true },
              subscribe: true,
            }),
            'static-pin',
          );
          const counted = watch(
            client.user.findMany({
              where: { name: 'Alice' },
              include: {
                Articles: true,
                _count: { select: { Articles: true } },
              },
              subscribe: true,
            }),
            'embed-and-count',
          );
          const filtered = watch(
            client.user.findMany({
              where: { name: 'Alice', Articles: { _count: { gte: 0 } } },
              include: { Articles: true },
              subscribe: true,
            }),
            'count-filter',
          );
          const none = watch(
            client.user.findMany({
              where: { name: 'Alice' },
              include: { Articles: { pageSize: 0 } },
              subscribe: true,
            }),
            'page-size-0',
          );
          const [, first] = await Promise.all([
            pinned.next('data'),
            counted.next('data'),
            filtered.next('data'),
            none.next('data'),
          ]);
          const floors = Promise.all([
            filtered.next('data'),
            none.next('data'),
          ]);
          const before = pinned.count('data');
          const beforeCounted = counted.count('data');
          await newArticle(3, 'm7-carol2');
          await floors;
          await sync();
          assert(pinned.count('data') === before, 'static pin: outside parent');
          assert(
            counted.count('data') === beforeCounted,
            "embed + its _count: an outside parent's child is silent (B92)",
          );
          const recount = counted.next('data');
          await affected(pinned, () => newArticle(1, 'm7-alice2'));
          const refreshed = (await recount).args[0].data[0];
          const articles = first.args[0].data[0].Articles.length + 1;
          assert(
            refreshed.Articles.length === articles &&
              refreshed._count.Articles === articles,
            `an in-set child refreshes embed and count together (${
              JSON.stringify(refreshed._count)
            }, ${refreshed.Articles.length} embedded)`,
          );
          for (const x of [pinned, counted, filtered, none]) x.sub.destroy();
          await admin`delete from articles where slug like 'm7-%'`;
        },
      );

      // ---------------- belongsTo ----------------

      await t.step(
        "belongsTo: the target PK set is the parents' FK values",
        async () => {
          await sync();
          // Comments on article 1: by Bob (2) and Alice (1) ⇒ users.id ∈ {1,2}.
          // The root pins article_id, not user_id — no static propagation.
          const w = watch(
            client.comment.findMany({
              where: { articleId: 1 },
              include: { User: true },
              subscribe: true,
            }),
            'belongs-to',
          );
          await w.next('data');
          await unaffected(
            w,
            () => admin`update users set name = 'Carol M7' where id = 3`,
            'a user no comment points at',
          );
          await unaffected(
            w,
            () =>
              admin`insert into users (name, email, tags, settings)
                  values ('Dan', 'dan@m7.test', '{}', '{}')`,
            'a brand-new user',
          );
          const after = await affected(
            w,
            () => admin`update users set name = 'Bob M7' where id = 2`,
          );
          assert(
            after.data.some((c: Loose) => c.User.name === 'Bob M7'),
            'the in-set user update shows',
          );
          w.sub.destroy();
          await admin`update users set name = 'Bob' where id = 2`;
          await admin`update users set name = 'Carol' where id = 3`;
          await admin`delete from users where email = 'dan@m7.test'`;
        },
      );

      // ---------------- through: join table and far target ----------------

      await t.step(
        "through: near keys on the join table, join rows' far keys on the target",
        async () => {
          await sync();
          // Alice's articles 1 and 3 carry labels news (1) + tech (2) on 1 and
          // news on 3; label idle (3) hangs on nothing.
          // Plus a label-less article of Alice's: a parent with no join rows.
          await newArticle(1, 'm7-bare');
          await sync(); // delivered before subscribing, not after
          const w = watch(
            client.article.findMany({
              where: { userId: 1 },
              include: { LabelsViaArticleLabels: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'through',
          );
          const initial = await w.next('data');
          assert(initial.args[0].data.length === 3, 'three parents');
          await unaffected(
            w,
            () => admin`update labels set name = 'idle M7' where id = 3`,
            'a label attached to no article in the result',
          );
          await unaffected(
            w,
            () => admin`insert into article_labels values (2, 3)`,
            'a join row for an article outside the result',
          );
          const renamed = await affected(
            w,
            () => admin`update labels set name = 'news M7' where id = 1`,
          );
          assert(
            renamed.data[0].LabelsViaArticleLabels.some((l: Loose) =>
              l.name === 'news M7'
            ),
            'an attached label update shows',
          );
          // A new join row for an in-set article refreshes via the join table
          // and resyncs the far set — the newly attached label now routes.
          await affected(
            w,
            () => admin`insert into article_labels values (3, 3)`,
          );
          const idle = await affected(
            w,
            () => admin`update labels set name = 'idle M7 again' where id = 3`,
          );
          assert(
            idle.data[1].LabelsViaArticleLabels.some((l: Loose) =>
              l.name === 'idle M7 again'
            ),
            'the far set followed the join rows',
          );
          w.sub.destroy();
          await admin`delete from article_labels where label_id = 3`;
          await admin`update labels set name = 'news' where id = 1`;
          await admin`update labels set name = 'idle' where id = 3`;
          await admin`delete from articles where slug = 'm7-bare'`;
        },
      );

      // ---------------- polymorphic: per arm ----------------

      await t.step(
        'polymorphic: each arm table keys on its own rows',
        async () => {
          await sync();
          // Revisions 1 (Article 1) and 2 (Video 1): articles.id ∈ {1},
          // videos.id ∈ {1}, comments.id ∈ {} (no Comment arm row in the set).
          const w = watch(
            client.revision.findMany({
              where: { id: { in: [1, 2] } },
              include: { Record: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'polymorphic',
          );
          await w.next('data');
          await unaffected(
            w,
            () => admin`update videos set title = 'M7 cooking' where id = 2`,
            'another video',
          );
          await unaffected(
            w,
            () => admin`update comments set content = 'M7' where id = 2`,
            'a comment (arm present, set empty)',
          );
          await unaffected(
            w,
            () => admin`update articles set tags = '{m7}' where id = 3`,
            'another article',
          );
          const video = await affected(
            w,
            () => admin`update videos set title = 'M7 sailing' where id = 1`,
          );
          assert(
            video.data[1].Record.title === 'M7 sailing',
            'the video arm update shows',
          );
          await affected(
            w,
            () => admin`update articles set tags = '{m7}' where id = 1`,
          );
          w.sub.destroy();
          await admin`update videos set title = 'Cooking pasta' where id = 2`;
          await admin`update videos set title = 'Sailing boats' where id = 1`;
          await admin`update comments set content = 'a reply' where id = 2`;
          await admin`update articles set tags = '{t1}' where id = 1`;
          await admin`update articles set tags = '{t1,t2}' where id = 3`;
        },
      );

      await t.step(
        'polymorphic inverse: another arm never marks (B105)',
        async () => {
          await sync();
          // Article 1's revisions are the `entity = 'Article'` rows with
          // record_id 1; video 1's share the record id and nothing else.
          const w = watch(
            client.article.findMany({
              where: { id: 1 },
              include: { Revisions: true },
              subscribe: true,
            }),
            'inverse',
          );
          await w.next('data');
          const [video] = await admin<{ id: number }[]>`
            insert into revisions (entity, record_id, data)
            values ('Video', 1, '{"comment":"b105"}') returning id`;
          await unaffected(
            w,
            () =>
              admin`update revisions set data = '{"comment":"b105 v"}'
                        where id = ${video.id}`,
            "a video revision sharing the article's id",
          );
          const moved = await affected(
            w,
            () =>
              admin`update revisions set entity = 'Article'
                        where id = ${video.id}`,
          );
          assert(
            moved.data[0].Revisions.some((r: Loose) => r.id === video.id),
            'a row moved into the arm shows',
          );
          w.sub.destroy();
          // Through: topic 1 tags article 1 and video 1.
          const topic = watch(
            client.topic.findMany({
              where: { id: 1 },
              include: { Articles: true },
              subscribe: true,
            }),
            'inverse-through',
          );
          await topic.next('data');
          await unaffected(
            topic,
            () =>
              admin`insert into taggings (topic_id, taggable_type, taggable_id)
                        values (1, 'Video', 2)`,
            'a video tagging on the same topic',
          );
          const tagged = await affected(
            topic,
            () =>
              admin`insert into taggings (topic_id, taggable_type, taggable_id)
                        values (1, 'Article', 3)`,
          );
          assert(
            tagged.data[0].Articles.some((a: Loose) => a.id === 3),
            'an article tagging shows',
          );
          topic.sub.destroy();
          await admin`delete from revisions where id = ${video.id}`;
          await admin`delete from taggings
                      where (topic_id, taggable_id) in ((1, 2), (1, 3))`;
        },
      );

      // ---------------- nested hops ----------------

      await t.step(
        "nested: the second hop keys on the first hop's rows",
        async () => {
          await sync();
          // Alice ⇒ articles {1,3} ⇒ comments.article_id ∈ {1,3}. The root
          // pins email, so the first hop is dynamic too.
          const w = watch(
            client.user.findMany({
              where: { email: 'alice@example.com' },
              include: { Articles: { include: { Comments: true } } },
              subscribe: true,
            }),
            'nested',
          );
          await w.next('data');
          await unaffected(
            w,
            () =>
              admin`insert into comments (user_id, article_id, content)
                  values (1, 2, 'm7-nested')`,
            "a comment on another author's article",
          );
          const after = await affected(
            w,
            () =>
              admin`insert into comments (user_id, article_id, content)
                  values (2, 3, 'm7-nested')`,
          );
          const third = after.data[0].Articles.find((a: Loose) => a.id === 3);
          assert(
            third.Comments.some((c: Loose) => c.content === 'm7-nested'),
            'the nested insert shows',
          );
          w.sub.destroy();
          await admin`delete from comments where content = 'm7-nested'`;
        },
      );

      // ---------------- i18n shadow tables ----------------

      await t.step(
        'i18n: shadow rows key on the parent PKs unless the level filters on them',
        async () => {
          await sync();
          const w = watch(
            client.article.findMany({
              where: { userId: 1 },
              select: { id: true, title: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'i18n',
          );
          await w.next('data');
          await unaffected(
            w,
            () =>
              admin`update articles_i18n set title = 'Goodbye M7'
                  where article_id = 2 and lang = 'en'`,
            "another author's translation",
          );
          const after = await affected(
            w,
            () =>
              admin`update articles_i18n set title = 'Hello M7'
                  where article_id = 1 and lang = 'en'`,
          );
          assert(after.data[0].title === 'Hello M7', 'the in-set edit shows');
          // A translation for an in-set parent in a new lang routes too.
          await affected(
            w,
            () =>
              admin`insert into articles_i18n (article_id, lang, title, meta, content)
                  values (3, 'en', 'Third', '{}', 'c')`,
          );
          w.sub.destroy();

          // Filtering on a translated column: a shadow edit for an outside
          // parent can move it into the result ⇒ the shadow stays at the floor.
          await sync();
          const filtered = watch(
            client.article.findMany({
              where: { title: { contains: 'M7' } },
              select: { id: true, title: true },
              withDeleted: true,
              subscribe: true,
            }),
            'i18n-filtered',
          );
          await filtered.next('data');
          const moved = await affected(
            filtered,
            () =>
              admin`update articles_i18n set title = 'Third M7'
                  where article_id = 3 and lang = 'en'`,
          );
          assert(
            moved.data.some((a: Loose) => a.id === 3),
            'the edit moved the row into the result',
          );
          filtered.sub.destroy();

          // A translated model whose level never reads the shadow: the shadow
          // table is not even in the footprint — nothing to narrow.
          await sync();
          const untranslated = watch(
            client.article.findMany({
              where: { userId: 1 },
              select: { id: true, slug: true },
              subscribe: true,
            }),
            'i18n-unread',
          );
          await untranslated.next('data');
          await unaffected(
            untranslated,
            () =>
              admin`update articles_i18n set title = 'Hello M7!'
                  where article_id = 1 and lang = 'en'`,
            'shadow edit under a shadow-free projection',
          );
          untranslated.sub.destroy();
          await admin`delete from articles_i18n where article_id = 3 and lang = 'en'`;
          await admin`update articles_i18n set title = 'Hello'
                    where article_id = 1 and lang = 'en'`;
          await admin`update articles_i18n set title = 'Goodbye'
                    where article_id = 2 and lang = 'en'`;
        },
      );

      // ---------------- the empty parent set ----------------

      await t.step(
        'empty result: every child write is ignored until a parent appears',
        async () => {
          await sync();
          const w = watch(
            client.user.findMany({
              where: { email: 'nobody@m7.test' },
              include: { Articles: true },
              subscribe: true,
            }),
            'empty',
          );
          const initial = await w.next('data');
          assert(initial.args[0].data.length === 0, 'empty list');
          await unaffected(w, () => newArticle(1, 'm7-empty'), 'any article');
          await affected(
            w,
            () =>
              admin`insert into users (name, email, tags, settings)
                  values ('Nobody', 'nobody@m7.test', '{}', '{}')`,
          );
          const after = await affected(
            w,
            () =>
              admin`insert into articles (user_id, slug, tags)
                  select id, 'm7-nobody', '{}' from users
                  where email = 'nobody@m7.test'`,
          );
          assert(
            after.data[0].Articles.length === 1,
            "the new parent's child routes after the resync",
          );
          w.sub.destroy();
          await admin`delete from articles where slug like 'm7-%'`;
          await admin`delete from users where email = 'nobody@m7.test'`;
        },
      );

      // ---------------- navigation and patch re-floor, then resync -------

      await t.step(
        'page navigation and patch re-register, then resync',
        async () => {
          await sync();
          const w = watch(
            client.user.findMany({
              include: { Articles: true },
              orderBy: { id: 'asc' },
              pageSize: 1,
              subscribe: true,
            }),
            'paged',
          );
          const first = await w.next('data');
          assert(first.args[0].data[0].id === 1, 'page 1 is Alice');
          await unaffected(w, () => newArticle(2, 'm7-page'), "Bob's article");
          w.sub.next();
          const second = await w.next('data');
          assert(second.args[0].data[0].id === 2, 'page 2 is Bob');
          await unaffected(
            w,
            () => newArticle(1, 'm7-page2'),
            "Alice's article",
          );
          await affected(w, () => newArticle(2, 'm7-page3'));
          w.sub.patch({ where: { name: 'Alice' } });
          await w.next('data');
          await unaffected(w, () => newArticle(2, 'm7-page4'), 'after patch');
          await affected(w, () => newArticle(1, 'm7-page5'));
          w.sub.destroy();
          await admin`delete from articles where slug like 'm7-page%'`;
        },
      );

      // ---------------- the cap ----------------

      await t.step(
        'cap exceeded: warn once, hop back at the floor',
        async () => {
          const capped = makeClient({ emitUnchanged: true, membershipCap: 2 });
          await capped.ready();
          const warns: string[] = [];
          const prevWarn = console.warn;
          console.warn = (...parts: unknown[]) => warns.push(parts.join(' '));
          try {
            // Two visible users fit the cap: membership applies … (Comments,
            // not Articles: a translated include adds a shadow hop keyed by
            // the articles' PKs, which would cross the cap on its own.)
            const w = watch(
              capped.client.user.findMany({
                include: { Comments: true },
                orderBy: { id: 'asc' },
                subscribe: true,
              }),
              'capped',
            );
            await w.next('data');
            assert(warns.length < 1, 'within the cap: silent');
            // … until a third parent grows the set past it: warn + floor.
            await affected(
              w,
              () =>
                admin`insert into users (name, email, tags, settings)
                    values ('Eve', 'eve@m7.test', '{}', '{}')`,
            );
            assert(warns.length === 1, `warned once (${warns.length})`);
            assertContains(warns[0], 'live user query');
            assertContains(warns[0], 'include path "Comments"');
            assertContains(warns[0], 'spans 3 parent keys');
            assertContains(warns[0], 'membershipCap (2)');
            // Floor: an outside parent's comment refreshes, and again — the
            // warning stays at one per subscription.
            const newComment = () =>
              admin`insert into comments (user_id, article_id, content)
                    values (3, 1, 'm7-cap')`;
            await affected(w, newComment);
            await affected(w, newComment);
            assert(warns.length === 1, 'no second warning per subscription');
            w.sub.destroy();
          } finally {
            console.warn = prevWarn;
            await admin`delete from comments where content = 'm7-cap'`;
            await admin`delete from users where email = 'eve@m7.test'`;
            await capped.end();
          }
        },
      );

      // ---------------- the opt-out ----------------

      await t.step(
        'membership: false keeps include tables at the floor',
        async () => {
          const floor = makeClient({ emitUnchanged: true, membership: false });
          await floor.ready();
          try {
            const w = watch(
              floor.client.user.findMany({
                include: { Articles: true },
                orderBy: { id: 'asc' },
                subscribe: true,
              }),
              'floor',
            );
            await w.next('data');
            const pending = w.next('data');
            await newArticle(3, 'm7-floor');
            await pending;
            w.sub.destroy();
          } finally {
            await admin`delete from articles where slug = 'm7-floor'`;
            await floor.end();
          }
        },
      );

      // ---------------- the race ----------------

      // Bob gets a place: the include side carries the slow CustomSql, so a
      // refresh of a Bob-matching root sleeps 0.4s per place row.
      const [{ id: bobPlace }] =
        await admin`insert into places (user_id, name, location)
        values (2, 'Bob home', ST_GeographyFromText('SRID=4326;POINT(1 1)'))
        returning id`;
      const racer = () =>
        client.user.findMany({
          where: { name: 'Racer' },
          include: {
            Places: { select: { id: true, name: true, nameLength: true } },
          },
          subscribe: true,
        });

      await t.step(
        'race: a child write during the statement marks a rerun',
        async () => {
          await sync();
          // Nobody is 'Racer' ⇒ places.user_id ∈ {}.
          const w = watch(racer(), 'race');
          const initial = await w.next('data');
          assert(initial.args[0].data.length === 0, 'empty at first');
          // Root change: Bob becomes Racer ⇒ a refresh whose statement waits
          // at the gate. Its snapshot sees the old place name; the rename
          // below commits mid-statement, while places.user_id ∈ {} is still
          // registered — only the exposure floor can route it.
          slowStatement = true;
          await gate.shut();
          try {
            const first = w.next('data', 12000);
            await admin`update users set name = 'Racer' where id = 2`;
            await gate.untilHeld(); // executing: the snapshot is taken
            const consumed = client.$metrics().live.transactions;
            await admin`update places set name = 'Bob raced' where id = ${bobPlace}`;
            // The rename reaches the client while the statement still runs.
            for (
              let i = 0;
              client.$metrics().live.transactions === consumed;
              i++
            ) {
              assert(i < 400, 'the rename never reached the stream');
              await sleep(25);
            }
            await gate.open();
            const stale = (await first).args[0];
            assert(
              stale.data[0].Places[0].name === 'Bob home',
              `the slow refresh's snapshot predates the rename (${
                stale.data[0].Places[0].name
              })`,
            );
            slowStatement = false;
            const fresh = await w.next('data', 12000);
            assert(
              fresh.args[0].data[0].Places[0].name === 'Bob raced',
              'the exposure floor marked a rerun; the follow-up shows the rename',
            );
          } finally {
            slowStatement = false;
            await gate.open();
          }
          // Settled: places of other users are out of the set again.
          await unaffected(
            w,
            () => admin`update places set name = 'Berlin M7' where id = 1`,
            'outside parent after the resync',
          );
          w.sub.destroy();
          await admin`update places set name = 'Berlin' where id = 1`;
          await admin`update users set name = 'Bob' where id = 2`;
        },
      );

      // ---------------- re-registration during a refresh ----------------

      await t.step(
        'patch during a refresh: the stale compile does not resync the new registration',
        async () => {
          await admin`update users set name = 'Racer' where id = 2`;
          await sync();
          const w = watch(racer(), 'patched-mid-refresh');
          const initial = await w.next('data');
          assert(initial.args[0].data.length === 1, 'Bob is Racer');
          slowStatement = true;
          await gate.shut();
          try {
            await admin`update places set name = 'Bob again' where id = ${bobPlace}`;
            await gate.untilHeld(); // in flight
            slowStatement = false;
            // Re-register to an empty result while the old statement is in
            // flight: its rows (Bob's place ⇒ users {2}) must not land on the
            // new registration (places.user_id ∈ {}); the patch's own refresh
            // resyncs.
            const pending = w.next('data', 12000);
            w.sub.patch({ where: { name: 'Nobody' } });
            await gate.open();
            const slow = await pending;
            assert(slow.args[0].data.length === 1, 'the in-flight rows emit');
            const patched = await w.next('data', 12000);
            assert(
              patched.args[0].data.length === 0,
              'then the patched result',
            );
            await unaffected(
              w,
              () =>
                admin`update places set name = 'Bob home' where id = ${bobPlace}`,
              'the patched query has no parents ⇒ places {}',
            );
          } finally {
            slowStatement = false;
            await gate.open();
          }
          w.sub.destroy();
          await admin`update users set name = 'Bob' where id = 2`;
        },
      );

      // ---------------- resync under emit suppression ----------------

      await t.step(
        'suppressed emit still resyncs a changed parent set',
        async () => {
          const quiet = makeClient({});
          await quiet.ready();
          try {
            await admin`insert into users (name, email, tags, settings)
                      values ('Swap', 'x@swap.m7', '{}', '{}')`;
            await quiet.sync();
            const w = watch(
              quiet.client.user.findMany({
                where: { email: { endsWith: '@swap.m7' } },
                select: { name: true, Articles: { select: { slug: true } } },
                subscribe: true,
              }),
              'swap',
            );
            const initial = await w.next('data');
            assert(initial.args[0].data.length === 1, 'one swap user');
            // Replace the parent by an identical-looking one in one
            // transaction: the refresh runs (statement counted), the payload
            // is unchanged (no emit), the parent set is {new id}.
            const mark = quiet.counter.statements;
            await admin.begin(async (tx) => {
              await tx`delete from users where email = 'x@swap.m7'`;
              await tx`insert into users (name, email, tags, settings)
                     values ('Swap', 'y@swap.m7', '{}', '{}')`;
            });
            await quiet.sync();
            await sleep(80);
            assert(
              quiet.counter.statements >= mark + 2,
              'the swap refreshed (statement ran)',
            );
            assert(w.count('data') === 1, 'identical payload: emit suppressed');
            const pending = w.next('data');
            await admin`insert into articles (user_id, slug, tags)
                      select id, 'm7-swap', '{}' from users
                      where email = 'y@swap.m7'`;
            const after = await pending;
            assert(
              after.args[0].data[0].Articles[0].slug === 'm7-swap',
              "the new parent's child routed: the set was resynced silently",
            );
            w.sub.destroy();
          } finally {
            await admin`delete from articles where slug = 'm7-swap'`;
            await admin`delete from users where email like '%@swap.m7'`;
            await quiet.end();
          }
        },
      );

      await gate.end();
      await precise.end();
      await admin.end();
    },
  );
});
