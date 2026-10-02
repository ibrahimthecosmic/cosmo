// What a port from Drizzle reaches for first (the thirteenth assessment
// round, 2026-10-02): a date-valued `CustomSql` column (B244 — it read as an
// Invalid Date), grouping by one (B253), an arbitrary offset (B254), and a
// many-to-many `connect` that a retried request repeats (B249).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
create table authors (id serial primary key, name text not null);
create table posts (
  id serial primary key,
  author_id int not null references authors (id),
  title text not null,
  published_at timestamptz not null,
  local_at timestamp not null,
  day date not null
);
create table tags (id serial primary key, name text not null unique);
create table post_tags (
  post_id int not null references posts (id),
  tag_id int not null references tags (id),
  primary key (post_id, tag_id)
);
insert into authors (name) values ('ann'), ('bob');
insert into posts (author_id, title, published_at, local_at, day)
  select 1 + i % 2, 'p' || i,
         '2026-10-01 10:00:00+00'::timestamptz + (i / 3) * interval '1 day',
         '2026-10-01 10:00:00'::timestamp + i * interval '1 hour',
         '2026-10-01'::date + i
  from generate_series(1, 9) i;
insert into tags (name) values ('a'), ('b');
`;

const entry = (importSource: string) => `
import type { CustomSql, ModelEntry } from '${importSource}';
import type {
  AuthorsBase,
  PostsBase,
  PostTagsBase,
  TagsBase,
} from './models.base.ts';
export interface Author extends AuthorsBase {}
export interface Post extends PostsBase {
  publishedDay: CustomSql<Date>;
  localWhen: CustomSql<Date>;
  dayWhen: CustomSql<Date>;
}
export interface Tag extends TagsBase {}
export interface PostTag extends PostTagsBase {}
export type Models = {
  author: ModelEntry<Author>;
  post: ModelEntry<Post>;
  tag: ModelEntry<Tag>;
  postTag: ModelEntry<PostTag>;
};
`;

const CUSTOM = {
  post: {
    expressions: {
      publishedDay: { sql: (s: Loose) => s`date_trunc('day', published_at)` },
      localWhen: { sql: (s: Loose) => s`local_at` },
      dayWhen: { sql: (s: Loose) => s`day` },
    },
  },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The data events of a live surface, and a wait for one that satisfies. */
function live(sub: Loose) {
  const seen: Loose[] = [];
  const errors: Error[] = [];
  sub.on('data', (value: Loose) => seen.push(value));
  sub.on('error', (error: Error) => errors.push(error));
  return {
    sub,
    seen,
    async until(check: (value: Loose) => boolean, what: string) {
      for (let tries = 0; tries < 400; tries++) {
        if (errors.length > 0) throw errors[0];
        if (seen.length > 0 && check(seen[seen.length - 1])) {
          return seen[seen.length - 1];
        }
        await sleep(20);
      }
      throw new Error(
        `timed out waiting for ${what}; last ${JSON.stringify(seen.at(-1))}`,
      );
    },
  };
}

test('porting: date CustomSql, grouping by it, offsets, idempotent connect', async (t) => {
  await withDatabase('porting', SCHEMA, async (url) => {
    const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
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
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      custom: CUSTOM as never,
      subscribe: { throttle: 20 },
    } as never);
    const day = (text: string) => new Date(`${text}T00:00:00.000Z`);
    try {
      await t.step('B244: a CustomSql<Date> reads as the Date', async () => {
        const select = {
          id: true,
          publishedDay: true,
          localWhen: true,
          dayWhen: true,
        };
        const [row] = await client.post.findMany({
          where: { id: 1 },
          select,
        });
        assertSame(row.publishedDay, day('2026-10-01'), 'over a timestamptz');
        assertSame(
          row.localWhen,
          new Date('2026-10-01T11:00:00.000Z'),
          'over a naive timestamp: its UTC wall clock',
        );
        assertSame(row.dayWhen, day('2026-10-02'), 'over a date');
        // A live query projects JSON: the same values.
        const watched = live(
          client.post.findMany({
            where: { id: 1 },
            select,
            subscribe: true,
          }),
        );
        const page = await watched.until(
          (value) => value.data.length === 1,
          'the live row',
        );
        assertSame(page.data[0], row, 'the JSON transport reads them alike');
        watched.sub.destroy();
      });

      await t.step('B253: groupBy an argless CustomSql', async () => {
        const groups = await client.post.groupBy({
          by: ['publishedDay'],
          _count: true,
          orderBy: { publishedDay: 'asc' },
        });
        assertSame(
          groups,
          [
            { publishedDay: day('2026-10-01'), _count: 2 },
            { publishedDay: day('2026-10-02'), _count: 3 },
            { publishedDay: day('2026-10-03'), _count: 3 },
            { publishedDay: day('2026-10-04'), _count: 1 },
          ],
          'one group per day, the key a Date',
        );
        const watched = live(
          client.post.groupBy({
            by: ['publishedDay'],
            _count: true,
            orderBy: { publishedDay: 'asc' },
            subscribe: true,
          }),
        );
        await watched.until(
          (value) => value.data.length === 4 && value.data[0]._count === 2,
          'the live groups',
        );
        assertSame(watched.seen.at(-1).data, groups, 'live, the same groups');
        await admin`insert into posts (author_id, title, published_at, local_at, day)
          values (1, 'x', '2026-10-01 23:00:00+00', '2026-10-01', '2026-10-01')`;
        await watched.until(
          (value) => value.data[0]._count === 3,
          'the refreshed groups',
        );
        await admin`delete from posts where title = 'x'`;
        watched.sub.destroy();
      });

      await t.step('B254: an arbitrary offset', async () => {
        const ids = (rows: Loose[]) => rows.map((row: Loose) => row.id);
        const order = { id: 'asc' };
        assertSame(
          ids(
            await client.post.findMany({
              orderBy: order,
              offset: 3,
              pageSize: 2,
              select: { id: true },
            }),
          ),
          [4, 5],
          'offset 3, limit 2',
        );
        assertSame(
          ids(
            await client.post.findMany({
              orderBy: order,
              offset: 7,
              select: { id: true },
            }),
          ),
          [8, 9],
          'an offset alone takes the rest',
        );
        const authors = await client.author.findMany({
          orderBy: order,
          select: {
            id: true,
            Posts: {
              orderBy: order,
              offset: 1,
              pageSize: 2,
              select: { id: true },
            },
          },
        });
        assertSame(
          authors.map((author: Loose) => ids(author.Posts)),
          [[4, 6], [3, 5]],
          'inside an include, per parent',
        );
        await assertThrows(
          () => client.post.findMany({ offset: 3, page: 2, pageSize: 2 }),
          '`offset` cannot be combined with `page`',
          'beside page',
        );
        await assertThrows(
          () =>
            client.post.findMany({
              cursor: { id: 1 },
              take: 2,
              offset: 1,
              orderBy: order,
            }),
          '`cursor` cannot be combined with `offset`',
          'beside a cursor',
        );
        await assertThrows(
          () => client.post.findMany({ stream: true, offset: 1 }),
          '`stream` cannot be combined with `offset`',
          'beside a stream',
        );
        await assertThrows(
          () =>
            client.author.findMany({
              include: { Posts: { offset: 1, page: 2, pageSize: 1 } },
            }),
          '`offset` cannot be combined with `page`',
          'beside page, in an include',
        );
        await assertThrows(
          () => client.post.findMany({ offset: -1 }),
          '`offset` must be a non-negative integer',
          'a negative offset',
        );

        const watched = live(
          client.post.findMany({
            orderBy: order,
            offset: 3,
            pageSize: 2,
            select: { id: true },
            subscribe: true,
          }),
        );
        const first = await watched.until(
          (value) => value.data.length === 2,
          'the live offset page',
        );
        assertSame(ids(first.data), [4, 5], 'the live page');
        const surface = watched.sub;
        assertSame(
          [surface.page, surface.hasPrev, surface.hasNext],
          [2, true, true],
          'its page, and both neighbours',
        );
        surface.next();
        await watched.until(
          (value) => value.data[0]?.id === 6,
          'next() by pageSize',
        );
        assertSame(ids(watched.seen.at(-1).data), [6, 7], 'offset 5');
        surface.prev();
        await watched.until((value) => value.data[0]?.id === 4, 'prev()');
        surface.patch({ offset: 1 });
        await watched.until((value) => value.data[0]?.id === 2, 'a patch');
        surface.prev();
        await watched.until(
          (value) => value.data[0]?.id === 1,
          'prev() stops at 0',
        );
        assertSame(surface.hasPrev, false, 'at the start');
        surface.prev();
        surface.patch({ offset: 8 });
        await watched.until((value) => value.data[0]?.id === 9, 'the end');
        assertSame(surface.hasNext, false, 'nothing past the end');
        surface.next();
        surface.jump(1);
        await watched.until(
          (value) => value.data[0]?.id === 1,
          'jump() is a numbered page',
        );
        assertSame(surface.query.offset, undefined, 'jump() drops the offset');
        surface.patch({ offset: 2 });
        await watched.until((value) => value.data[0]?.id === 3, 'offset 2');
        surface.destroy();
        await assertThrows(
          () => surface.next(),
          'next() on a destroyed',
          'next',
        );

        const open = live(
          client.post.findMany({
            orderBy: order,
            offset: 7,
            select: { id: true },
            subscribe: { count: false },
          }),
        );
        await open.until(
          (value) => value.data.length === 2,
          'an uncounted offset without a page size',
        );
        assertSame(open.sub.page, 1, 'one page');
        open.sub.destroy();
        const peeked = live(
          client.post.findMany({
            orderBy: order,
            offset: 7,
            pageSize: 1,
            select: { id: true },
            subscribe: { count: false },
          }),
        );
        await peeked.until(
          (value) => value.data.length === 1 && value.data[0].id === 8,
          'an uncounted offset page',
        );
        assertSame(peeked.sub.hasNext, true, 'the peeked row says more');
        peeked.sub.destroy();
      });

      await t.step('B249: connecting a linked row is a no-op', async () => {
        const connect = (tag: number) =>
          client.post.update({
            where: { id: 1 },
            data: { TagsViaPostTags: { connect: { where: [{ id: tag }] } } },
          });
        await connect(1);
        await connect(1);
        const settled = await Promise.allSettled(
          Array.from({ length: 12 }, () => connect(2)),
        );
        assertSame(
          settled.filter((result) => result.status === 'rejected').length,
          0,
          'twelve concurrent connects all succeed',
        );
        const [{ n }] = await admin`
          select count(*)::int as n from post_tags where post_id = 1`;
        assertSame(n, 2, 'one join row per tag');
        await assertThrows(
          () => connect(99),
          'matched no row',
          'a target that is not there still fails',
        );
      });
    } finally {
      await client.$disconnect();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
