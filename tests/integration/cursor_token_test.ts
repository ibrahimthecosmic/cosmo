// Cursor tokens (B424, specs/pagination.md "Cursor tokens"). A value cursor
// an API hands out crosses JSON: on its own, `after.at` lost the
// microseconds a timestamp holds, sat before every row of its millisecond,
// and a walk over rows sharing one returned the first of them forever. A
// token from `cursorOf` keeps every value exactly, so the walk through
// `JSON.parse(JSON.stringify(…))` visits each row once — on timestamps
// sharing a millisecond, on floats that JSON has no number for, on a bigint
// key — and a token cosmo did not make, or made for another model, is
// refused.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import { CosmoError, createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

// Five rows to each millisecond, 100 µs apart; `score` repeats and holds the
// floats JSON writes as `null`.
const SCHEMA = `
create table authors (id serial primary key, name text not null);
create table events (
  id bigserial primary key,
  author_id int not null references authors (id),
  at timestamptz not null,
  score double precision not null
);
insert into authors (name) values ('a'), ('b');
insert into events (author_id, at, score)
  select 1 + i % 2,
         '2026-03-01 00:00:00'::timestamptz
           + (i / 5) * interval '1 millisecond'
           + (i % 5) * interval '100 microseconds',
         case i % 7 when 0 then 'NaN'::float8 when 1 then 'Infinity'::float8
                    when 2 then '-Infinity'::float8 else (i % 4)::float8 end
  from generate_series(0, 42) i;
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type { AuthorsBase, EventsBase } from './models.base.ts';
export interface Author extends AuthorsBase {}
export interface Event extends EventsBase {}
export type Models = { author: ModelEntry<Author>; event: ModelEntry<Event> };
`;

/** What crossing an API does to a value: JSON out, JSON back. */
const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value));

async function refused(run: () => unknown, fragment: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    assert(
      error instanceof CosmoError && error.reason === 'invalid-query' &&
        error.message.includes(fragment),
      `expected an invalid-query naming "${fragment}", got ${error}`,
    );
    return;
  }
  throw new Error(`expected a refusal naming "${fragment}"`);
}

test('cursor tokens survive JSON (B424)', async (t) => {
  await withDatabase('cursor_token', SCHEMA, async (url) => {
    const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { throttle: 30 },
    } as never);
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

      /** Walk `orderBy` four rows a page, the token through JSON between
       * pages, against the order read in one go. */
      const walk = async (orderBy: Loose) => {
        const keys = [...Object.keys(orderBy), 'id'];
        const select = Object.fromEntries(keys.map((key) => [key, true]));
        const dir = Object.values(orderBy).at(-1);
        const full = (await client.event.findMany({
          orderBy: { ...orderBy, id: dir },
          select: { id: true },
        })).map((row: Loose) => String(row.id));
        let page: Loose[] = await client.event.findMany({
          orderBy: { ...orderBy, id: dir },
          pageSize: 4,
          select,
        });
        const seen: string[] = [];
        for (let pages = 0; page.length > 0; pages++) {
          assert(pages < 50, `${JSON.stringify(orderBy)}: never ended`);
          seen.push(...page.map((row) => String(row.id)));
          const end = page[page.length - 1];
          const token = overTheWire(
            client.event.cursorOf(
              Object.fromEntries(keys.map((key) => [key, end[key]])),
            ),
          );
          page = await client.event.findMany({
            cursor: { after: token },
            take: 4,
            orderBy,
            select,
          });
        }
        assert(
          JSON.stringify(seen) === JSON.stringify(full),
          `${JSON.stringify(orderBy)}: walked ${seen} for ${full}`,
        );
        return seen.length;
      };

      await t.step(
        'a walk over timestamps sharing a millisecond visits each row once',
        async () => {
          assert((await walk({ at: 'asc' })) === 43, 'not every row');
          assert((await walk({ at: 'desc' })) === 43, 'not every row');
        },
      );

      await t.step(
        'NaN and the infinities, and a bigint key, keep their values',
        async () => {
          assert((await walk({ score: 'asc' })) === 43, 'not every row');
          assert((await walk({ score: 'desc', at: 'asc' })) === 43, 'rows');
        },
      );

      await t.step('a token is safe in a URL as it stands', () => {
        const token = client.event.cursorOf({
          at: new Date('2026-03-01T00:00:00.000Z'),
          id: 1n,
        });
        assert(token.startsWith('c1.'), token);
        assert(encodeURIComponent(token) === token, token);
      });

      await t.step('a live cursor surface re-anchors on a token', async () => {
        const first = await client.event.findMany({
          orderBy: { at: 'asc', id: 'asc' },
          pageSize: 4,
          select: { id: true, at: true },
        });
        const end = first[3];
        const token = overTheWire(
          client.event.cursorOf({ at: end.at, id: end.id }),
        );
        const expected = (await client.event.findMany({
          cursor: { after: token },
          take: 4,
          orderBy: { at: 'asc' },
          select: { id: true },
        })).map((row: Loose) => String(row.id));
        const live = client.event.findMany({
          cursor: {
            after: client.event.cursorOf({ at: first[0].at, id: first[0].id }),
          },
          take: 4,
          orderBy: { at: 'asc' },
          select: { id: true },
          subscribe: true,
        });
        const events: Loose[] = [];
        let wake: (() => void) | undefined;
        live.on('data', (data: Loose) => {
          events.push(data);
          wake?.();
        });
        const until = async (count: number) => {
          while (events.length < count) {
            await new Promise<void>((resolve) => (wake = resolve));
          }
        };
        try {
          await until(1);
          live.patch({
            cursor: { after: token },
            take: 4,
            orderBy: { at: 'asc' },
          });
          await until(2);
          const ids = events[1].data.map((row: Loose) => String(row.id));
          assert(
            JSON.stringify(ids) === JSON.stringify(expected),
            `patched to ${ids}, expected ${expected}`,
          );
        } finally {
          live.destroy();
        }
      });

      await t.step('tokens cosmo did not make are refused', async () => {
        const token = client.event.cursorOf({
          at: new Date('2026-03-01T00:00:00.000Z'),
          id: 1n,
        });
        const read = (after: string) =>
          client.event.findMany({
            cursor: { after },
            take: 4,
            orderBy: { at: 'asc' },
          });
        await refused(() => read('not-a-token'), 'is not a cursor token');
        await refused(() => read(token.slice(0, -4)), 'is not a cursor token');
        await refused(() => read(`${token}%%`), 'is not a cursor token');
        await refused(
          () =>
            read(
              `c1.${btoa(JSON.stringify(['event', [['at', { d: 'x' }]]]))}`,
            ),
          'is not a cursor token',
        );
        await refused(
          () => read(client.author.cursorOf({ id: 1 })),
          'is a cursor token for author, not event',
        );
        // A token is checked against the walk like spelled-out values.
        await refused(
          () =>
            client.event.findMany({
              cursor: { after: client.event.cursorOf({ id: 1n }) },
              take: 4,
              orderBy: { at: 'asc' },
            }),
          'takes a value for every key of the order',
        );
      });

      await t.step('cursorOf refuses what no cursor anchors on', async () => {
        await refused(
          () => client.event.cursorOf({ when: new Date(), id: 1n }),
          '`when` is not a column of event',
        );
        await refused(
          () => client.event.cursorOf({ at: { nested: true }, id: 1n }),
          '`at` holds a value a cursor cannot anchor on',
        );
        await refused(
          () => client.event.cursorOf({ at: new Date('nope'), id: 1n }),
          '`at` holds a value a cursor cannot anchor on',
        );
        await refused(
          () => client.event.cursorOf(7),
          'takes the values a page ends on',
        );
      });
    } finally {
      await client.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
