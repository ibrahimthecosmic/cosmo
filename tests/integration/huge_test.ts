// One huge value through cosmo (backlog B395, B399, B401, B402), against
// what the server holds. A large `bytea` reads nested and live without a
// per-byte JS array (B395); a result past jsonb's 256 MB cap is a named
// `result-too-large`, and a live query stops retrying it (B399); a rejected
// value is not echoed whole in the message (B401); `createMany` splits a
// column's values by size, atomically (B402).
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { CosmoError, createClient, DataError } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const MB = 1024 * 1024;

const SCHEMA = `
create table owners (id serial primary key, name text not null);
create table docs (
  id serial primary key,
  owner_id int not null references owners(id),
  t text,
  b bytea,
  n int,
  tag text
);
insert into owners (name) values ('o1'), ('o2'), ('o3');
alter table docs replica identity full;
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type { DocsBase, OwnersBase } from './models.base.ts';
export interface Doc extends DocsBase {}
export interface Owner extends OwnersBase {}
export type Models = {
  doc: ModelEntry<Doc>;
  owner: ModelEntry<Owner>;
};
`;

/** Wait until `check` holds, polling. */
async function until(check: () => boolean, what: string, tries = 400) {
  for (let n = 0; !check(); n++) {
    assert(n < tries, `timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** Wait until the client's stream has delivered every write committed so
 * far: an owner written now reaches a live query of its own, and the stream
 * is ordered. A slow runner decodes a huge write long after it commits; its
 * late mark re-runs whatever query is live by then. */
async function untilCaughtUp(client: Loose, admin: Loose, name: string) {
  const seen: Loose[] = [];
  const watch = client.owner.findMany({ where: { name }, subscribe: true });
  watch.on('data', (payload: Loose) => seen.push(payload));
  try {
    await until(() => seen.length > 0, 'the sentinel watch');
    await untilStreaming(admin);
    await admin`insert into owners (name) values (${name})`;
    await until(
      () => seen.at(-1).data.length > 0,
      `the stream past ${name}`,
      2400,
    );
  } finally {
    watch.destroy();
  }
}

test('one huge value (B395, B399, B401, B402)', async (t) => {
  await withDatabase('huge', SCHEMA, async (url) => {
    const { metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { throttle: 30 },
    } as never);
    const docs = Object.keys(metadata.models.owner.relations)[0];
    try {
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

      await t.step('a 100 MB bytea reads nested and live (B395)', async () => {
        // Every byte value, at a 100 MB length: base64 over JSON, line
        // breaks and all.
        await admin`insert into docs (owner_id, b, tag)
          select 1, string_agg(set_byte('\\x00'::bytea, 0, g % 256), ''::bytea), 'b'
          from generate_series(0, 255) g`;
        await admin`update docs set b = (
          select string_agg(b, ''::bytea) from docs, generate_series(1, ${
          100 * MB / 256
        }) where tag = 'b') where tag = 'b'`;
        const check = (bytes: Uint8Array, what: string) => {
          assertSame(bytes.length, 100 * MB, `${what}: the length`);
          let exact = true;
          for (let at = 0; at < bytes.length; at += 4093) {
            exact &&= bytes[at] === at % 256;
          }
          assert(exact, `${what}: the bytes`);
        };
        const owner = await client.owner.findOne({
          where: { id: 1 },
          include: { [docs]: { select: { b: true } } },
        });
        check(owner[docs][0].b, 'an include');
        const events: Loose[] = [];
        const sub = client.doc.findMany({
          where: { tag: 'b' },
          select: { b: true },
          subscribe: true,
        });
        sub.on('data', (payload: Loose) => events.push(payload));
        sub.on('error', (error: Loose) => events.push({ error }));
        try {
          await until(() => events.length > 0, 'the live result');
          assert(events[0].error === undefined, `live: ${events[0].error}`);
          check(events[0].data[0].b, 'a live query');
        } finally {
          sub.destroy();
        }
        await admin`delete from docs`;
      });

      await t.step("past jsonb's cap: result-too-large (B399)", async () => {
        // Three 90 MB values under one owner: 270 MB as one jsonb array.
        // Built on the server; nothing large crosses the wire.
        await admin`insert into docs (owner_id, t, tag)
          select 2, repeat('q', ${90 * MB}), 'big' from generate_series(1, 3)`;
        let raised: unknown;
        try {
          await client.owner.findOne({
            where: { id: 2 },
            include: { [docs]: { select: { t: true } } },
          });
        } catch (error) {
          raised = error;
        }
        assert(
          raised instanceof CosmoError &&
            raised.reason === 'result-too-large' &&
            raised.message.includes('256 MB'),
          `an include: ${raised}`,
        );
        // The insert's own change, delivered after the live query below
        // started, would re-run it: a second error a write caused, not a
        // timer.
        await untilCaughtUp(client, admin, 'past the 270 MB');
        // A live query: one error, then no retry on a timer.
        const errors: Loose[] = [];
        const data: Loose[] = [];
        const sub = client.doc.findMany({
          where: { ownerId: 2 },
          select: { id: true, t: true },
          subscribe: true,
        });
        sub.on('data', (payload: Loose) => data.push(payload));
        sub.on('error', (error: Loose) => errors.push(error));
        try {
          await until(() => errors.length > 0, 'the live error');
          assert(
            errors[0] instanceof CosmoError &&
              errors[0].reason === 'result-too-large',
            `live: ${errors[0]}`,
          );
          const failed = client.$metrics().live.refreshErrors;
          // At a 30 ms window B149's backoff would have retried five times.
          await sleep(1500);
          assertSame(
            client.$metrics().live.refreshErrors,
            failed,
            'no timer-driven retry',
          );
          // A write that shrinks the result runs it again.
          await untilStreaming(admin);
          await admin`update docs set t = 'small' where owner_id = 2`;
          await until(() => data.length > 0, 'the recovered result');
          assertSame(
            data.at(-1).data.map((row: Loose) => row.t),
            ['small', 'small', 'small'],
            'recovered',
          );
        } finally {
          sub.destroy();
        }
        await admin`delete from docs`;
      });

      await t.step('a rejected value is not echoed whole (B401)', async () => {
        const value = 'b'.repeat(MB);
        for (
          const attempt of [
            () => client.doc.create({ data: { ownerId: 1, n: value } }),
            () => client.doc.findMany({ where: { n: value } }),
          ]
        ) {
          let raised: unknown;
          try {
            await attempt();
          } catch (error) {
            raised = error;
          }
          assert(raised instanceof DataError, `a DataError: ${raised}`);
          assert(
            raised.message.length < 400 &&
              raised.message.includes('invalid input syntax for type integer'),
            `bounded: ${raised.message.length}`,
          );
          assert(
            (raised.cause as Error).message.length > MB,
            'the cause keeps the server text',
          );
        }
      });

      await t.step('createMany splits a column by size (B402)', async () => {
        // Three 30 MB values in one column: over the 64 MiB a column
        // literal holds, so two statements, one transaction.
        const statements: string[] = [];
        const watched: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          onQuery: (event: Loose) => statements.push(event.verb),
        } as never);
        try {
          const rows = ['a', 'b', 'c'].map((tag) => ({
            ownerId: 3,
            tag,
            t: tag.repeat(30 * MB),
          }));
          const created = await watched.doc.createMany({ data: rows });
          assertSame(created, 3, 'every row');
          assertSame(
            statements.filter((verb) => verb === 'createMany').length,
            2,
            'two statements',
          );
          const stored = await admin`
            select tag, length(t) as n from docs where owner_id = 3 order by tag`;
          assertSame(
            stored.map((row) => [row.tag, row.n]),
            [['a', 30 * MB], ['b', 30 * MB], ['c', 30 * MB]],
            'stored whole',
          );
          // Atomic: a failure in the second statement leaves nothing.
          await admin`delete from docs`;
          let raised: unknown;
          try {
            await watched.doc.createMany({
              data: [...rows.slice(0, 2), { ...rows[2], ownerId: 999 }],
            });
          } catch (error) {
            raised = error;
          }
          assert(raised instanceof CosmoError, `refused: ${raised}`);
          const [{ count }] = await admin`select count(*)::int from docs`;
          assertSame(count, 0, 'nothing committed');
        } finally {
          await watched.$disconnect();
        }
      });
    } finally {
      await client.$disconnect();
      await admin.end();
    }
  });
});
