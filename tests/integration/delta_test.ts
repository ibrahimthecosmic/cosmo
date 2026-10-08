// Delta emissions (specs/subscriptions.md "Delta emissions"): the two row
// surfaces report, beside every full `data`, how the result moved since the
// last reported emission — rows that entered, rows whose content changed,
// and the primary keys of rows that left. The event costs nothing until a
// consumer listens, the key survives a projection that omitted it, a
// suppressed `data` reports nothing, and navigation reads as a swap. Driven
// through the full pipeline (pull → generate → createClient) against the
// fork's transaction stream.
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
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Watched {
  type: string;
  args: Loose[];
}

/** Attach to every subscription event (`delta` included); `next()` resolves
 * on the next event of a type from the moment of the call, `quiet()` asserts
 * none arrives. A `delta` listener attaches only on demand — its presence is
 * what turns delta reporting on. */
function watch(sub: Loose, label = 'sub', deltas = true) {
  const events: Watched[] = [];
  const waiters: {
    predicate: (event: Watched) => boolean;
    resolve: (event: Watched) => void;
  }[] = [];
  const types = ['data', 'error', 'loading', 'patch', 'destroy'];
  if (deltas) types.push('delta');
  for (const type of types) {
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
    /** The next `data` and the `delta` that follows it, as one wait. */
    async both(timeoutMs = 8000): Promise<{ data: Loose; delta: Loose }> {
      const delta = this.next('delta', timeoutMs);
      const data = await this.next('data', timeoutMs);
      return { data: data.args[0], delta: (await delta).args[0] };
    },
    async quiet(type: string, ms: number, why: string): Promise<void> {
      const before = events.filter((e) => e.type === type).length;
      await sleep(ms);
      const after = events.filter((e) => e.type === type).length;
      assert(
        after === before,
        `[${label}] ${why}: expected no '${type}', got ${after - before}`,
      );
    },
    count(type: string): number {
      return events.filter((e) => e.type === type).length;
    },
  };
}

/** Sorted ids of a delta bucket — order inside a bucket follows the result,
 * which the assertions here do not depend on. */
const ids = (rows: Loose[], key = 'id'): number[] =>
  rows.map((row: Loose) => row[key] as number).sort((a, b) => a - b);

test('delta emissions', async (t) => {
  await withDatabase(
    'delta',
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

      // The fixture's Custom columns need resolvers before createClient will
      // accept the artifact. `unhashable` makes one of them hand back values
      // with no canonical form, which is how a row's content stops being
      // decidable — the delta then has to report it changed every time.
      let unhashable = false;
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) =>
                rows.map((r) => unhashable ? () => r.id : r.id * 10),
            },
            mutualFriends: {
              resolve: (rows: { id: number }[], args: { withUserId: number }) =>
                rows.map((r) => r.id + args.withUserId),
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

      const sql = postgres(url, { max: 1, publications: 'cosmo' });
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      }) as Loose;
      await client.user.count(); // warm the connection (catalog fetch)

      // A broad sentinel on `counters` turns "has the stream consumed
      // everything up to here?" into an awaitable barrier.
      let sentinel: Loose;
      let seen = -1;
      let rows = -1;
      const waiters: (() => void)[] = [];
      async function sync(): Promise<void> {
        for (;;) {
          await admin`insert into counters default values`;
          rows++;
          const woke = await Promise.race([
            new Promise<boolean>((wake) => waiters.push(() => wake(true))),
            sleep(600).then(() => false),
          ]);
          if (seen >= rows) return;
          if (woke) continue; // an older refresh landed; wait for ours
        }
      }

      try {
        rows = Number(await client.counter.count());
        sentinel = client.counter.count({ subscribe: true });
        const first = new Promise<void>((resolve) =>
          sentinel.once('data', () => resolve())
        );
        sentinel.on('data', (n: number) => {
          seen = n;
          waiters.splice(0).forEach((wake) => wake());
        });
        await first;
        await sync();

        // ---------------- the event is opt-in ----------------

        await t.step('nothing is tracked until somebody listens', async () => {
          const quiet = watch(
            client.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
            'quiet',
            false, // no delta listener
          );
          await quiet.next('data');
          // Register the waiter before the write: the refresh can land while
          // the stream barrier is still resolving.
          const refreshed = quiet.next('data');
          await admin`insert into labels (name) values ('opt-in')`;
          await sync();
          await refreshed;

          // Attaching now: the first delta this listener sees lists every
          // row as added — there is no earlier baseline to diff against.
          const seenDeltas: Loose[] = [];
          quiet.sub.on('delta', (d: Loose) => seenDeltas.push(d));
          const reloaded = quiet.next('data');
          quiet.sub.reload();
          const current = (await reloaded).args[0];
          await sleep(50);
          assert(seenDeltas.length === 1, 'one delta after reload');
          assert(
            seenDeltas[0].added.length === current.data.length,
            'every row is added on the first delta',
          );
          assert(
            seenDeltas[0].changed.length === 0 &&
              seenDeltas[0].removed.length === 0,
            'nothing changed or removed on the first delta',
          );
          quiet.sub.destroy();
          await admin`delete from labels where name = 'opt-in'`;
          await sync();
        });

        // ---------------- added / changed / removed ----------------

        await t.step('rows entering, moving and leaving', async () => {
          const w = watch(
            client.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
            'labels',
          );
          const initial = await w.both();
          const before = initial.data.data.length;
          assert(
            initial.delta.added.length === before,
            `the initial delta adds every row, got ${initial.delta.added.length} of ${before}`,
          );

          const [inserted] = await admin<{ id: number }[]>`
            insert into labels (name) values ('delta-added') returning id
          `;
          const add = await w.both();
          assert(
            ids(add.delta.added).join() === String(inserted.id),
            `only the new row is added, got ${JSON.stringify(add.delta.added)}`,
          );
          assert(
            add.delta.changed.length === 0 && add.delta.removed.length === 0,
            'an insert changes and removes nothing',
          );
          assert(add.data.data.length === before + 1, 'data is the full page');

          await admin`update labels set name = 'delta-renamed'
                      where id = ${inserted.id}`;
          const edit = await w.both();
          assert(
            ids(edit.delta.changed).join() === String(inserted.id),
            `only the edited row changed, got ${
              JSON.stringify(edit.delta.changed)
            }`,
          );
          assert(
            edit.delta.changed[0].name === 'delta-renamed',
            'the changed row carries the new content',
          );
          assert(
            edit.delta.added.length === 0 && edit.delta.removed.length === 0,
            'an in-place edit adds and removes nothing',
          );

          await admin`delete from labels where id = ${inserted.id}`;
          const gone = await w.both();
          assert(
            gone.delta.removed.length === 1 &&
              gone.delta.removed[0].id === inserted.id,
            `the key of the departed row, got ${
              JSON.stringify(gone.delta.removed)
            }`,
          );
          assert(
            Object.keys(gone.delta.removed[0]).join() === 'id',
            'removed carries the key alone',
          );
          assert(
            gone.delta.added.length === 0 && gone.delta.changed.length === 0,
            'a delete adds and changes nothing',
          );
          w.sub.destroy();
        });

        // ---------------- the key does not depend on the projection ------

        await t.step(
          'a (...args) listener beside another gets every argument',
          async () => {
            // B193: watch() listens with rest parameters. tseep's default
            // build called those with no arguments once a second listener
            // joined the event.
            const sub: Loose = client.label.findMany({
              orderBy: { id: 'asc' },
              subscribe: true,
            });
            for (const type of ['data', 'delta', 'error']) {
              sub.on(type, (_first: Loose) => {});
            }
            const w = watch(sub, 'rest');
            const delta = w.next('delta');
            const data = await w.next('data');
            assert(
              Array.isArray(data.args[0]?.data) &&
                typeof data.args[1] === 'boolean',
              `data(value, settled): ${JSON.stringify(data.args)}`,
            );
            const { args } = await delta;
            assert(
              Array.isArray(args[0]?.added) && typeof args[1] === 'boolean',
              `delta(delta, settled): ${JSON.stringify(args)}`,
            );
            // An error the query cannot be made to raise on demand: the
            // emitter's dispatch is what is pinned.
            const error = w.next('error');
            const raised = new Error('rest');
            sub.emit('error', raised);
            assert((await error).args[0] === raised, 'error(error)');
            sub.destroy();
          },
        );

        await t.step('the key survives a projection without it', async () => {
          const w = watch(
            client.label.findMany({
              select: { name: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'names',
          );
          const initial = await w.both();
          assert(
            Object.keys(initial.data.data[0]).join() === 'name',
            `the payload keeps the caller's projection, got ${
              JSON.stringify(initial.data.data[0])
            }`,
          );
          // B370: every `added` / `changed` row names its row by key — two
          // rows the projection shows alike stay apart; `data` does not.
          assert(
            initial.delta.added.every((entry: Loose) =>
              typeof entry.id === 'number'
            ),
            `added rows carry the key, got ${
              JSON.stringify(initial.delta.added[0])
            }`,
          );
          const [row, twin] = await admin<{ id: number }[]>`
            insert into labels (name) values ('keyless'), ('keyless-twin')
            returning id
          `;
          const both = await w.both();
          assert(
            both.data.data.every((entry: Loose) => !('id' in entry)),
            'data stays the projection',
          );
          const added = both.delta.added.filter((entry: Loose) =>
            entry.name.startsWith('keyless')
          );
          assert(
            ids(added).join() === [row.id, twin.id].join(),
            `new rows enter under their own keys, got ${JSON.stringify(added)}`,
          );
          await admin`update labels set name = 'renamed' where id = ${twin.id}`;
          const renamed = await w.both();
          assert(
            renamed.delta.changed.length === 1 &&
              renamed.delta.changed[0].id === twin.id &&
              renamed.delta.changed[0].name === 'renamed',
            `the changed row says which copy, got ${
              JSON.stringify(renamed.delta.changed)
            }`,
          );
          await admin`delete from labels where id = ${twin.id}`;
          await w.both();
          await admin`delete from labels where id = ${row.id}`;
          const gone = await w.both();
          assert(
            gone.delta.removed.length === 1 &&
              gone.delta.removed[0].id === row.id,
            `the key rides even an id-less projection, got ${
              JSON.stringify(gone.delta.removed)
            }`,
          );
          w.sub.destroy();
        });

        // ---------------- compound keys ----------------

        await t.step('a compound primary key rides whole', async () => {
          const w = watch(
            client.articleLabel.findMany({
              orderBy: { articleId: 'asc', labelId: 'asc' },
              subscribe: true,
            }),
            'pairs',
          );
          await w.both();
          await admin`delete from article_labels
                      where article_id = 3 and label_id = 1`;
          const gone = await w.both();
          assert(
            gone.delta.removed.length === 1 &&
              gone.delta.removed[0].articleId === 3 &&
              gone.delta.removed[0].labelId === 1,
            `both key columns, got ${JSON.stringify(gone.delta.removed)}`,
          );
          await admin`insert into article_labels (article_id, label_id)
                      values (3, 1)`;
          const back = await w.both();
          assert(
            back.delta.added.length === 1 &&
              back.delta.added[0].articleId === 3,
            'the pair comes back as added',
          );
          w.sub.destroy();
        });

        // ---------------- suppression and navigation ----------------

        await t.step('a suppressed refresh reports no delta', async () => {
          const w = watch(
            client.label.findMany({ orderBy: { id: 'asc' }, subscribe: true }),
            'suppressed',
          );
          await w.both();
          await sleep(80); // let the initial emit settle before counting
          // A same-value update is delivered and refreshes the query, but
          // the payload is identical — `data` is suppressed, so no delta.
          await admin`update labels set name = name where id = 1`;
          await sync();
          await w.quiet('data', 200, 'unchanged payload');
          await w.quiet('delta', 50, 'unchanged payload');
          w.sub.destroy();
        });

        await t.step('page navigation reads as a swap', async () => {
          const w = watch(
            client.label.findMany({
              orderBy: { id: 'asc' },
              pageSize: 2,
              subscribe: true,
            }),
            'paged',
          );
          const first = await w.both();
          assert(first.data.data.length === 2, 'page one holds two rows');
          const firstIds = ids(first.data.data);
          w.sub.jump(2);
          const second = await w.both();
          assert(
            ids(second.delta.removed).join() === firstIds.join(),
            `page one leaves, got ${JSON.stringify(second.delta.removed)}`,
          );
          assert(
            ids(second.delta.added).join() === ids(second.data.data).join(),
            'page two arrives whole',
          );
          w.sub.destroy();
        });

        // ---------------- no key, no event ----------------

        await t.step('a model with no primary key reports none', async () => {
          // `api_keys` is keyed by a UNIQUE column alone, so there is no
          // identity to name a departed row by — the type has no `delta`, and
          // the runtime agrees with it.
          const w = watch(
            client.apiKey.findMany({
              orderBy: { token: 'asc' },
              subscribe: true,
            }),
            'keyless-model',
          );
          await w.next('data');
          const reloaded = w.next('data');
          w.sub.reload();
          await reloaded;
          await w.quiet('delta', 80, 'no primary key');
          w.sub.destroy();
        });

        // ---------------- content with no canonical form ----------------

        await t.step('an unhashable row is always changed', async () => {
          unhashable = true;
          try {
            const w = watch(
              client.user.findMany({
                select: { id: true, totalFBFriends: true },
                orderBy: { id: 'asc' },
                pageSize: 2,
                subscribe: true,
              }),
              'unhashable',
            );
            const initial = await w.both();
            assert(
              initial.delta.added.length === 2,
              'the first delta adds the window',
            );
            // A reload returns identical rows. Their payload has no canonical
            // form, so neither emit suppression nor `changed` can rule the
            // move out — both report.
            const again = w.both();
            w.sub.reload();
            const repeat = await again;
            assert(
              repeat.delta.changed.length === 2,
              `doubt reports changed, got ${
                JSON.stringify(repeat.delta.changed.length)
              }`,
            );
            assert(
              repeat.delta.added.length === 0 &&
                repeat.delta.removed.length === 0,
              'the rows are the same rows',
            );
            w.sub.destroy();
          } finally {
            unhashable = false;
          }
        });

        // ---------------- the cursor surface ----------------

        await t.step('the cursor window reports deltas too', async () => {
          const w = watch(
            client.label.findMany({
              cursor: { id: 1 },
              take: 2,
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'cursor',
          );
          const initial = await w.both();
          assert(initial.data.data.length === 2, 'the window holds two rows');
          assert(ids(initial.delta.added).length === 2, 'both rows added');
          await admin`update labels set name = 'cursor-edit' where id = 1`;
          const edit = await w.both();
          assert(
            ids(edit.delta.changed).join() === '1',
            `the anchor row changed, got ${JSON.stringify(edit.delta.changed)}`,
          );
          w.sub.destroy();
        });
      } finally {
        sentinel?.destroy();
        await client.$disconnect();
        // The caller owns `sql`, so $disconnect leaves it open; the scratch
        // database cannot be dropped while its walsender holds a slot.
        await sleep(100);
        await sql.end();
        await admin.end();
      }
    },
  );
});
