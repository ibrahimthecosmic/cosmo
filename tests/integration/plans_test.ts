// Query plans the twelfth assessment round (2026-10-02) measured at volume,
// pinned by shape so the pins hold at any row count: each statement is the
// one cosmo dispatched (captured with `onQuery`), EXPLAINed by the server.
// A cursor page is an index condition, never a filter over every row before
// the anchor (B234); a cursor walk over an order with ties visits every row
// once (B234); a live window runs its include lateral once per page row, not
// once per matching row (B233), and so does an awaited page (B282); a NULLS clause on a NOT NULL column does not
// turn an index read into a sort (B240); a JSON key filter compares the type
// it names and reaches a GIN index (B235).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, type QueryEvent } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
create table authors (id serial primary key, name text not null);
create table posts (
  id serial primary key,
  author_id int not null references authors (id),
  k int not null,
  n int,
  created_at timestamptz not null,
  meta jsonb not null default '{}'
);
create index posts_created on posts (created_at, id);
create index posts_author on posts (author_id);
insert into authors (name) select 'a' || i from generate_series(1, 50) i;
insert into posts (author_id, k, n, created_at, meta)
  select 1 + i % 50, i % 4, case when i % 3 = 0 then null else i % 5 end,
         '2026-01-01'::timestamptz + (i / 3) * interval '1 minute',
         jsonb_build_object('lang', case when i % 1000 = 0 then 'xx' else 'en' end)
  from generate_series(1, 5000) i;
create index posts_meta on posts using gin (meta jsonb_path_ops);
-- B235: one key holding every JSON type, in rows of their own.
insert into posts (author_id, k, created_at, meta) values
  (50, 0, '2025-01-01', '{"flag": true}'),
  (50, 0, '2025-01-01', '{"flag": "true"}'),
  (50, 0, '2025-01-01', '{"flag": 1}'),
  (50, 0, '2025-01-01', '{"flag": "maybe"}'),
  (50, 0, '2025-01-01', '{"flag": false}'),
  (50, 0, '2025-01-01', '{"num": 5}'),
  (50, 0, '2025-01-01', '{"num": "5"}'),
  (50, 0, '2025-01-01', '{"num": "five"}');
-- B265: keys holding another type than the condition reads, k = 9.
insert into posts (author_id, k, created_at, meta) values
  (50, 9, '2025-01-01', '{"votes": 3, "title": "abcd"}'),
  (50, 9, '2025-01-01', '{"votes": null, "title": "ab"}'),
  (50, 9, '2025-01-01', '{"votes": "x", "title": [1, 2, 3, 4]}'),
  (50, 9, '2025-01-01', '{"title": 5}'),
  (50, 9, '2025-01-01', '[1, 2, 3, 4]'),
  (50, 9, '2025-01-01', '"text"');
create table posts_b275 as select * from posts where author_id = 11;
analyze;
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type { AuthorsBase, PostsBase } from './models.base.ts';
export interface Author extends AuthorsBase {}
export interface Post extends PostsBase {}
export type Models = { author: ModelEntry<Author>; post: ModelEntry<Post> };
`;

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Cond'?: string;
  'Rows Removed by Filter'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
}

function nodes(plan: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(plan);
  for (const child of plan.Plans ?? []) nodes(child, out);
  return out;
}

test('query plans at volume, by shape (B233, B234, B235, B240, B282)', async (t) => {
  await withDatabase('plans', SCHEMA, async (url) => {
    const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    let last: QueryEvent | undefined;
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { throttle: 30 },
      onQuery: (event: QueryEvent) => {
        last = event;
      },
    } as never);
    /** The plan of the statement `run` dispatched last. */
    const planOf = async (run: () => Promise<unknown>) => {
      await run();
      const { sql, params } = last!;
      const [row] = await admin.unsafe(
        `explain (analyze, format json) ${sql}`,
        params as never[],
      );
      return nodes((row['QUERY PLAN'] as { Plan: PlanNode }[])[0].Plan);
    };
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

      await t.step('B234: a cursor page is an index condition', async () => {
        for (
          const [label, orderBy, column] of [
            ['by id', { id: 'asc' }, 'id'],
            ['by createdAt desc', { createdAt: 'desc' }, 'created_at'],
          ] as const
        ) {
          for (const take of [10, -10]) {
            const plan = await planOf(() =>
              client.post.findMany({
                cursor: { id: 2500 },
                take,
                skip: 1,
                orderBy,
                select: { id: true },
              })
            );
            // The walk's own scan bounds the key (the anchor subquery's
            // scans are `id = …`).
            const scan = plan.find((node) =>
              node['Relation Name'] === 'posts' &&
              (node['Index Cond'] ?? '').includes(column) &&
              /[<>]/.test(node['Index Cond'] ?? '')
            );
            assert(
              scan !== undefined,
              `${label}, take ${take}: no index condition on ${column}: ${
                JSON.stringify(plan.map((node) => node['Node Type']))
              }`,
            );
            const removed = Math.max(
              0,
              ...plan.map((node) => node['Rows Removed by Filter'] ?? 0),
            );
            assert(
              removed <= 2,
              `${label}, take ${take}: ${removed} rows filtered out — the walk read from the start`,
            );
          }
        }
      });

      await t.step(
        'B234: a cursor walk over ties visits every row once',
        async () => {
          const where = { authorId: 7 };
          const total = await client.post.count({ where });
          for (
            const orderBy of [
              { k: 'asc' },
              { k: 'desc' },
              { n: 'asc' },
              { n: { dir: 'desc', nulls: 'last' } },
              { k: 'asc', n: 'desc' },
            ] as Loose[]
          ) {
            // The first page spells the walk's order: the caller's keys,
            // then the primary key in the last key's direction.
            const lastKey = Object.values(orderBy).at(-1) as Loose;
            const dir = typeof lastKey === 'string' ? lastKey : lastKey.dir;
            let page: Loose[] = await client.post.findMany({
              where,
              orderBy: { ...orderBy, id: dir },
              pageSize: 7,
              select: { id: true },
            });
            const seen: number[] = [];
            for (let pages = 0; page.length > 0; pages++) {
              assert(pages < 100, `${JSON.stringify(orderBy)}: never ended`);
              seen.push(...page.map((row) => row.id));
              page = await client.post.findMany({
                where,
                cursor: { id: page[page.length - 1].id },
                take: 7,
                skip: 1,
                orderBy,
                select: { id: true },
              });
            }
            assert(
              seen.length === total && new Set(seen).size === total,
              `${JSON.stringify(orderBy)}: visited ${seen.length}, ${
                new Set(seen).size
              } distinct, of ${total}`,
            );
          }
        },
      );

      await t.step(
        'B240: nulls on a NOT NULL column keeps the index',
        async () => {
          const plan = await planOf(() =>
            client.post.findMany({
              orderBy: { createdAt: { dir: 'desc', nulls: 'last' } },
              pageSize: 5,
              select: { id: true },
            })
          );
          assert(
            !plan.some((node) => node['Node Type'].includes('Sort')),
            `sorted: ${JSON.stringify(plan.map((node) => node['Node Type']))}`,
          );
        },
      );

      await t.step(
        'B235: a JSON key filter compares one type, never throws, and uses the index',
        async () => {
          const ids = async (where: Loose) =>
            (await client.post.findMany({
              where: { authorId: 50, meta: where },
              select: { meta: true },
              orderBy: { id: 'asc' },
            })).map((row: Loose) => JSON.stringify(row.meta));
          const key = (k: string, condition: unknown) => ({
            where: { filter: { key: k, condition } },
          });
          // `"maybe"` and `"five"` were `22P02` for every such query.
          assert(
            (await ids(key('flag', true))).join() === '{"flag":true}',
            'true matches the boolean alone, not "true" or 1',
          );
          assert(
            (await ids(key('num', { eq: 5 }))).join() === '{"num":5}',
            '5 matches the number alone, not "5"',
          );
          assert(
            (await ids(key('num', { gt: 1 }))).join() === '{"num":5}',
            'a bound reads the numbers alone, and "five" does not throw',
          );
          assert(
            (await ids(key('num', { eq: '5' }))).join() === '{"num":"5"}',
            "'5' matches the string alone",
          );
          // Three-valued, as before: the leaf is NULL where the key is
          // missing or holds another type, and a NOT excludes those rows.
          assert(
            (await ids({ NOT: key('flag', true) })).join() ===
              '{"flag":false}',
            'NOT keeps the rows the leaf is false for',
          );
          const plan = await planOf(() =>
            client.post.findMany({
              where: { meta: key('lang', { eq: 'xx' }) },
              select: { id: true },
            })
          );
          assert(
            plan.some((node) =>
              node['Node Type'] === 'Bitmap Index Scan' &&
              (node as Loose)['Index Name'] === 'posts_meta'
            ),
            `no GIN scan: ${
              JSON.stringify(plan.map((node) => node['Node Type']))
            }`,
          );
        },
      );

      await t.step(
        'B275: a value cursor walk survives its anchor rows being deleted',
        async () => {
          // Author 11's posts, a copy to delete from: the walk hands out a
          // token of values and the row behind it is gone by the next page.
          const where = { authorId: 11 };
          for (
            const orderBy of [
              { k: 'asc' },
              { n: 'asc' },
              { n: { dir: 'desc', nulls: 'last' } },
              { k: 'asc', n: 'desc' },
              { createdAt: 'desc' },
            ] as Loose[]
          ) {
            const keys = [...Object.keys(orderBy), 'id'];
            const lastKey = Object.values(orderBy).at(-1) as Loose;
            const dir = typeof lastKey === 'string' ? lastKey : lastKey.dir;
            const full: number[] = (await client.post.findMany({
              where,
              orderBy: { ...orderBy, id: dir },
              select: { id: true },
            })).map((row: Loose) => row.id);
            const select = Object.fromEntries(keys.map((key) => [key, true]));
            let page: Loose[] = await client.post.findMany({
              where,
              orderBy: { ...orderBy, id: dir },
              pageSize: 7,
              select,
            });
            const seen: number[] = [];
            const deleted: number[] = [];
            for (let pages = 0; page.length > 0; pages++) {
              assert(pages < 100, `${JSON.stringify(orderBy)}: never ended`);
              seen.push(...page.map((row) => row.id));
              const end = page[page.length - 1];
              const after = Object.fromEntries(
                keys.map((key) => [key, end[key]]),
              );
              await admin`delete from posts where id = ${end.id}`;
              deleted.push(end.id);
              page = await client.post.findMany({
                where,
                cursor: { after },
                take: 7,
                orderBy,
                select,
              });
            }
            assert(
              JSON.stringify(seen) === JSON.stringify(full),
              `${
                JSON.stringify(orderBy)
              }: walked ${seen.length} of ${full.length}`,
            );
            // Backward from the end: the same rows, the other way round.
            const survivors = full.filter((id) => !deleted.includes(id));
            const tail = await client.post.findOne({
              where: { id: survivors.at(-1) },
              select,
            });
            const before: Loose[] = await client.post.findMany({
              where,
              cursor: {
                after: Object.fromEntries(keys.map((key) => [key, tail[key]])),
              },
              take: -3,
              orderBy,
              select: { id: true },
            });
            assert(
              JSON.stringify(before.map((row) => row.id)) ===
                JSON.stringify(survivors.slice(-4, -1)),
              `${JSON.stringify(orderBy)}: backward ${JSON.stringify(before)}`,
            );
            // Put the author's posts back for the next order.
            await admin`
              insert into posts (id, author_id, k, n, created_at, meta)
              select id, author_id, k, n, created_at, meta from posts_b275
              where id = any(${deleted}) on conflict do nothing`;
          }
          // A live walk opens on values too: the first window is the
          // plain read's.
          const sub = client.post.findMany({
            where,
            cursor: { after: { k: 1, id: 0 } },
            take: 5,
            orderBy: { k: 'asc' },
            select: { id: true },
            subscribe: true,
          });
          const live = await sub.latest();
          sub.destroy();
          const plain = await client.post.findMany({
            where,
            cursor: { after: { k: 1, id: 0 } },
            take: 5,
            orderBy: { k: 'asc' },
            select: { id: true },
          });
          assert(
            JSON.stringify(live.data) === JSON.stringify(plain) &&
              plain.length === 5,
            `live ${JSON.stringify(live)} vs ${JSON.stringify(plain)}`,
          );
        },
      );

      await t.step(
        'B265: a JSON condition on a row holding another type is no match',
        async () => {
          const metas = async (meta: Loose) =>
            (await client.post.findMany({
              where: { k: 9, meta },
              select: { meta: true },
              orderBy: { id: 'asc' },
            })).map((row: Loose) => JSON.stringify(row.meta));
          const key = (k: string, condition: unknown) => ({
            where: { filter: { key: k, condition } },
          });
          const same = (actual: string[], expected: unknown[], what: string) =>
            assert(
              actual.join(' ') ===
                expected.map((each) => JSON.stringify(each)).join(' '),
              `${what}: ${actual.join(' ')}`,
            );
          const [a, b, c, d, array, text] = [
            // jsonb's own key order.
            { title: 'abcd', votes: 3 },
            { title: 'ab', votes: null },
            { title: [1, 2, 3, 4], votes: 'x' },
            { title: 5 },
            [1, 2, 3, 4],
            'text',
          ];
          // `isNull` reads the key — missing (a document that is no object
          // has none) or JSON null — not the typed leaf: it read as a string
          // leaf, so `false` kept the string alone and `true` every number.
          same(
            await metas(key('votes', { isNull: true })),
            [b, d, array, text],
            'isNull true',
          );
          same(
            await metas(key('votes', { isNull: false })),
            [a, c],
            'isNull false',
          );
          // A `length` alone is the length of a string or an array; it
          // was `jsonb_array_length` on a string, 22023 for the query.
          same(
            await metas(key('title', { length: { gte: 4 } })),
            [a, c],
            'length',
          );
          // An array's length, and `keys`, on a row of another type are
          // no match, never a 22023.
          same(
            await metas({ as: 'array', where: { length: { eq: 4 } } }),
            [array],
            'array length',
          );
          same(
            await metas({ where: { keys: { contains: ['votes'] } } }),
            [a, b, c],
            'keys',
          );
          // `neq` compares the mode's type alone.
          same(
            await metas({ as: 'object', where: { neq: { title: 5 } } }),
            [a, b, c],
            'neq',
          );
          same(
            await metas({ NOT: key('votes', { eq: 3 }) }),
            [],
            'NOT leaves out a key holding another type, as a missing one',
          );
        },
      );

      await t.step(
        'B282: an awaited page projects its page, not the table',
        async () => {
          // `k` has no index: the order is a sort, which is where the
          // lateral used to run for every matching row before the limit.
          for (
            const [name, run] of [
              ['page', () =>
                client.post.findMany({
                  include: { Author: true },
                  orderBy: { k: 'asc' },
                  pageSize: 5,
                })],
              ['offset page', () =>
                client.post.findMany({
                  include: { Author: true },
                  orderBy: { k: 'desc' },
                  page: 3,
                  pageSize: 5,
                })],
              ['cursor', () =>
                client.post.findMany({
                  include: { Author: true },
                  cursor: { after: { k: 1, id: 0 } },
                  take: 5,
                  orderBy: { k: 'asc' },
                })],
              ['findOne', () =>
                client.post.findOne({
                  include: { Author: true },
                  orderBy: { k: 'desc' },
                })],
            ] as [string, () => Promise<unknown>][]
          ) {
            const plan = await planOf(run);
            const authors = plan.filter((node) =>
              node['Relation Name'] === 'authors'
            );
            assert(authors.length > 0, `${name}: the include reads authors`);
            for (const node of authors) {
              assert(
                (node['Actual Loops'] ?? 1) <= 5,
                `${name}: the include ran ${
                  node['Actual Loops']
                } times for a page of 5`,
              );
            }
          }
          // The page is the same rows, in the same order, as the include-free
          // read of it.
          const bare = await client.post.findMany({
            orderBy: { k: 'desc', id: 'asc' },
            page: 3,
            pageSize: 5,
            select: { id: true },
          });
          const paged = await client.post.findMany({
            include: { Author: true },
            orderBy: { k: 'desc', id: 'asc' },
            page: 3,
            pageSize: 5,
          });
          assert(
            JSON.stringify(paged.map((row: Loose) => row.id)) ===
                JSON.stringify(bare.map((row: Loose) => row.id)) &&
              paged.every((row: Loose) => row.Author.id === row.authorId),
            `paged ${JSON.stringify(paged.map((row: Loose) => row.id))}`,
          );
        },
      );

      await t.step(
        'B233: a live window projects its page, not the table',
        async () => {
          const sub = client.post.findMany({
            include: { Author: true },
            orderBy: { k: 'asc' },
            pageSize: 5,
            subscribe: true,
          });
          try {
            await new Promise<void>((resolve, reject) => {
              sub.on('data', () => resolve());
              sub.on('error', reject);
            });
            assert(last!.live, 'the live statement was the last one');
            const { sql, params } = last!;
            const [row] = await admin.unsafe(
              `explain (analyze, format json) ${sql}`,
              params as never[],
            );
            const plan = nodes(
              (row['QUERY PLAN'] as { Plan: PlanNode }[])[0].Plan,
            );
            const authors = plan.filter((node) =>
              node['Relation Name'] === 'authors'
            );
            assert(authors.length > 0, 'the include reads authors');
            for (const node of authors) {
              assert(
                (node['Actual Loops'] ?? 1) <= 5,
                `the include ran ${node['Actual Loops']} times for a page of 5`,
              );
            }
          } finally {
            sub.destroy();
          }
        },
      );
    } finally {
      await client.$disconnect();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
