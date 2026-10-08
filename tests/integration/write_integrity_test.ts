// Write integrity under concurrency and failure (backlog B120–B123,
// B126–B129): the 2026-09-28 assessment's repros, pinned. Rows are addressed
// by key with the addressing re-applied, so a concurrent update is re-checked
// on the row's new version (B120); a failed check raises inside the
// statement, so a partial write never commits (B121); an upsert's branch
// checks hold on their own branch, and a lost insert race re-runs (B122); two
// nested ops on one row refuse (B123); a query from a finished transaction
// refuses (B126); a JSON patch creates its missing parents (B127); a to-one
// nested update must reach its row (B128); a re-delete keeps the first
// deletion time (B129).
//
// Concurrency is made deterministic with a raw transaction that holds the
// rows' locks: cosmo's statement is dispatched, the test waits until
// pg_stat_activity shows it blocked on a lock, and only then commits.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

/** assertThrows with the expected fragment as its own label. */
const throwsWith = (run: () => unknown, fragment: string) =>
  assertThrows(run, fragment, fragment);

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
create table authors (
  id serial primary key,
  email text not null unique,
  name text not null,
  score integer not null default 0,
  meta jsonb not null default '{}',
  deleted_at timestamptz
);
create table profiles (
  id serial primary key,
  author_id integer unique references authors(id) on delete cascade,
  bio text not null default ''
);
create table posts (
  id serial primary key,
  author_id integer references authors(id) on delete set null,
  slug text not null unique,
  title text not null,
  views bigint not null default 0,
  deleted_at timestamptz
);
create table tags (
  id serial primary key,
  name text not null unique,
  hits integer not null default 0
);
create table post_tags (
  post_id integer not null references posts(id) on delete cascade,
  tag_id integer not null references tags(id) on delete cascade,
  primary key (post_id, tag_id)
);
`;

const entry = (importSource: string) => `
import type { Auto, DeletedAt, Json, ModelEntry } from '${importSource}';
import type {
  AuthorsBase,
  PostsBase,
  PostTagsBase,
  ProfilesBase,
  TagsBase,
} from './models.base.ts';
export interface Author extends AuthorsBase {
  deletedAt: DeletedAt<Date>;
  meta: Auto<Json<{ a?: number; b?: { c?: string; d?: number[] } }>>;
}
export interface Post extends PostsBase {
  deletedAt: DeletedAt<Date>;
}
export interface PostTag extends PostTagsBase {}
export interface Profile extends ProfilesBase {}
export interface Tag extends TagsBase {}
export type Models = {
  author: ModelEntry<Author>;
  post: ModelEntry<Post>;
  postTag: ModelEntry<PostTag>;
  profile: ModelEntry<Profile>;
  tag: ModelEntry<Tag>;
};
`;

/** Start a lazy query and capture its outcome without throwing. */
function settle(query: unknown): Promise<{ value?: Loose; error?: Loose }> {
  return Promise.resolve(query).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
}

test('write integrity (B120–B129)', async (t) => {
  await withDatabase('write_integrity', SCHEMA, async (url) => {
    const { dir, metadata } = await generateFixtureArtifacts(url, entry);
    const sql = postgres(url, { max: 6, onnotice: () => {} });
    const admin = postgres(url, { max: 3, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: sql,
      metadata,
    });
    const reset = () =>
      admin`truncate authors, profiles, posts, tags, post_tags restart identity cascade`;
    const posts = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await admin`insert into posts (slug, title) values (${`m${i}`}, 't')`;
      }
    };
    /** Wait until `n` backends of this database wait on a lock. */
    const untilBlocked = async (n = 1) => {
      for (let tries = 0; tries < 1000; tries++) {
        const [{ waiting }] = await admin`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`;
        if (waiting >= n) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('no statement ever blocked on the held lock');
    };
    /** Run `hold` in a raw transaction, then start `query`, wait until it
     * blocks on the held rows, commit, and return the query's outcome.
     * `query` is a thunk: `$transaction` starts when called, and would race
     * the hold if it were built before it. */
    const behind = async (
      hold: (tx: Loose) => Promise<unknown>,
      query: () => unknown,
    ) => {
      const reserved = await admin.reserve();
      try {
        await reserved`begin`;
        await hold(reserved);
        const outcome = settle(query());
        await untilBlocked();
        await reserved`commit`;
        return await outcome;
      } finally {
        // A no-op after the commit; after a failure, the connection goes
        // back to the pool out of its aborted transaction.
        await reserved`rollback`.catch(() => {});
        reserved.release();
      }
    };
    const count = async (table: string) =>
      (await admin.unsafe(`select count(*)::int as n from ${table}`))[0].n;

    try {
      await t.step(
        'B120: a singular update beside a concurrent update of another column',
        async () => {
          await reset();
          await posts(1);
          const { value, error } = await behind(
            (tx) => tx`update posts set views = views + 1 where slug = 'm0'`,
            () =>
              client.post.update({
                where: { slug: 'm0' },
                data: { title: 'x' },
              }),
          );
          assert(error === undefined, `no false NotFoundError: ${error}`);
          assertSame(value.title, 'x', 'the update landed');
          const [row] = await admin`select title, views from posts`;
          assertSame([row.title, row.views], ['x', '1'], 'both writes kept');
        },
      );

      await t.step(
        'B120: updateMany behind a lock counts and writes every row',
        async () => {
          await reset();
          await posts(5);
          const { value } = await behind(
            (tx) => tx`update posts set views = views + 1`,
            () =>
              client.post.updateMany({
                where: {},
                data: { views: { increment: 1n } },
              }),
          );
          assertSame(value, 5, 'count');
          const views = await admin`select views from posts order by id`;
          assertSame(
            views.map((row) => row.views),
            ['2', '2', '2', '2', '2'],
            'no increment lost',
          );
        },
      );

      await t.step(
        'B120: deleteMany behind a lock deletes every row (soft and force)',
        async () => {
          for (const force of [false, true]) {
            await reset();
            await posts(5);
            const { value } = await behind(
              (tx) => tx`update posts set views = views + 1`,
              () =>
                client.post.deleteMany(
                  force ? { where: {}, force } : { where: {} },
                ),
            );
            assertSame(value, 5, `count (force: ${force})`);
            const [{ live }] = await admin`
              select count(*)::int as live from posts where deleted_at is null`;
            assertSame(live, 0, `no row left live (force: ${force})`);
          }
        },
      );

      await t.step(
        'B120: a row a concurrent update moves out of the filter is skipped, and not counted',
        async () => {
          await reset();
          await posts(5);
          const { value } = await behind(
            (tx) => tx`update posts set title = 'moved' where slug = 'm0'`,
            () => client.post.deleteMany({ where: { title: 't' } }),
          );
          assertSame(value, 4, 'the count is the rows deleted');
          const live = await admin`
            select slug from posts where deleted_at is null`;
          assertSame(live.map((row) => row.slug), ['m0'], 'm0 survived');
        },
      );

      await t.step(
        'B121: a failed nested connect leaves nothing behind, outside a transaction',
        async () => {
          await reset();
          await throwsWith(
            () =>
              client.author.create({
                data: {
                  email: 'a@x',
                  name: 'a',
                  Posts: {
                    create: {
                      data: [{
                        slug: 's1',
                        title: 't',
                        TagsViaPostTags: {
                          connect: { where: [{ name: 'nope' }] },
                        },
                      }],
                    },
                  },
                },
              }),
            '`connect` on post.TagsViaPostTags matched no row',
          );
          assertSame(
            [await count('authors'), await count('posts')],
            [0, 0],
            'author and post rolled back',
          );
          await admin`insert into posts (slug, title) values ('s1', 't')`;
          await throwsWith(
            () =>
              client.post.update({
                where: { slug: 's1' },
                data: {
                  views: { increment: 5n },
                  TagsViaPostTags: { connect: { where: [{ name: 'nope' }] } },
                },
              }),
            '`connect` on post.TagsViaPostTags matched no row',
          );
          // A `set` naming a missing row says `set` (B394): it said
          // `connect`, an op the call never wrote.
          await throwsWith(
            () =>
              client.post.update({
                where: { slug: 's1' },
                data: { TagsViaPostTags: { set: [{ name: 'nope' }] } },
              }),
            '`set` on post.TagsViaPostTags matched no row',
          );
          const [{ views }] = await admin`select views from posts`;
          assertSame(views, '0', 'the increment rolled back');
        },
      );

      await t.step(
        'B121: an update of a missing row runs none of its nested writes',
        async () => {
          await reset();
          await throwsWith(
            () =>
              client.post.update({
                where: { slug: 'missing' },
                data: {
                  TagsViaPostTags: {
                    create: { data: [{ relation: { name: 'orphan' } }] },
                  },
                },
              }),
            'post.update matched no row',
          );
          assertSame(await count('tags'), 0, 'no orphan tag');
        },
      );

      await t.step(
        "B122: the create branch ignores the update branch's connect",
        async () => {
          await reset();
          const created = await client.author.upsert({
            where: { email: 'new@x' },
            create: { email: 'new@x', name: 'n' },
            update: { Posts: { connect: { where: [{ slug: 'nope' }] } } },
          });
          assertSame(created.email, 'new@x', 'created');
          // The update branch still checks its own connect.
          await throwsWith(
            () =>
              client.author.upsert({
                where: { email: 'new@x' },
                create: { email: 'new@x', name: 'n' },
                update: { Posts: { connect: { where: [{ slug: 'nope' }] } } },
              }),
            '`connect` on author.Posts matched no row',
          );
        },
      );

      await t.step(
        'B122: a lost insert race re-runs outside a transaction',
        async () => {
          await reset();
          const { value, error } = await behind(
            (tx) => tx`insert into tags (name) values ('race')`,
            () =>
              client.tag.upsert({
                where: { name: 'race' },
                create: { name: 'race' },
                update: { hits: { increment: 1 } },
              }),
          );
          assert(error === undefined, `the race re-ran: ${error}`);
          assertSame(value.hits, 1, 'the re-run took the update branch');
        },
      );

      await t.step(
        'B122: inside a transaction a lost race is a retryable ConcurrencyError',
        async () => {
          await reset();
          const { error } = await behind(
            (tx) => tx`insert into tags (name) values ('race')`,
            () =>
              client.$transaction((tx: Loose) =>
                tx.tag.upsert({
                  where: { name: 'race' },
                  create: { name: 'race' },
                  update: { hits: { increment: 1 } },
                })
              ),
          );
          assertSame(error?.name, 'ConcurrencyError', 'class');
          assertSame(error?.retryable, true, 'retryable');
          await reset();
          const retried = await behind(
            (tx) => tx`insert into tags (name) values ('race')`,
            () =>
              client.$transaction(
                (tx: Loose) =>
                  tx.tag.upsert({
                    where: { name: 'race' },
                    create: { name: 'race' },
                    update: { hits: { increment: 1 } },
                  }),
                { retry: true },
              ),
          );
          assertSame(retried.value?.hits, 1, 'retry: true resolves it');
        },
      );

      await t.step(
        'B122: a soft-deleted row holding the key is no race',
        async () => {
          await reset();
          await admin`insert into authors (email, name, deleted_at)
                      values ('gone@x', 'g', now())`;
          const upsert = (on: Loose) =>
            on.author.upsert({
              where: { email: 'gone@x' },
              create: { email: 'gone@x', name: 'n' },
              update: { score: { increment: 1 } },
            });
          // Outside: re-run (it might have been a race), then the honest
          // error once the re-runs change nothing.
          await throwsWith(() => upsert(client), 'author.email must be unique');
          // Inside: surfaced as is, not as a retryable ConcurrencyError.
          const inside = await settle(
            client.$transaction((tx: Loose) => upsert(tx)),
          );
          assertSame(inside.error?.name, 'UniqueViolationError', 'class');
        },
      );

      await t.step('B123: two nested ops on one row refuse', async () => {
        await reset();
        const author = await client.author.create({
          data: {
            email: 'd@x',
            name: 'd',
            Posts: { create: { data: [{ slug: 'q1', title: 't' }] } },
          },
        });
        const [post] = await admin`select id from posts`;
        await throwsWith(
          () =>
            client.author.update({
              where: { id: author.id },
              data: {
                Posts: {
                  delete: { slug: 'q1' },
                  update: {
                    where: { slug: 'q1' },
                    data: { views: { increment: 1n } },
                  },
                },
              },
            }),
          `\`Posts.update\` and \`Posts.delete\` both reach post id ${post.id}; one statement can apply only one of them`,
        );
        await throwsWith(
          () =>
            client.author.update({
              where: { id: author.id },
              data: {
                Posts: {
                  update: {
                    where: { slug: 'q1' },
                    data: { views: { increment: 1n } },
                  },
                  disconnect: { slug: 'q1' },
                },
              },
            }),
          'both reach post id',
        );
        const [row] = await admin`
          select views, author_id, deleted_at from posts`;
        assertSame(
          [row.views, row.author_id, row.deleted_at],
          ['0', author.id, null],
          'nothing applied',
        );
      });

      await t.step(
        'B126: a query awaited after its transaction refuses',
        async () => {
          await reset();
          let pending: Loose;
          await client.$transaction((tx: Loose) => {
            // Built here, never awaited here.
            pending = tx.tag.create({ data: { name: 'late' } });
            return Promise.resolve();
          });
          await throwsWith(
            () => pending,
            'created inside a $transaction that has already committed',
          );
          const manual: Loose = await client.$transaction();
          const later = manual.tag.create({ data: { name: 'later' } });
          await manual.$rollback();
          await throwsWith(() => later, 'already rolled back');
          assertSame(await count('tags'), 0, 'nothing ran outside');
          // Created and awaited inside: unchanged.
          await client.$transaction(async (tx: Loose) => {
            await tx.tag.create({ data: { name: 'inside' } });
          });
          assertSame(await count('tags'), 1, 'inside still works');
        },
      );

      await t.step(
        'B127: a patch under a missing optional parent lands',
        async () => {
          await reset();
          const author = await client.author.create({
            data: { email: 'j@x', name: 'j' },
          });
          await client.author.update({
            where: { id: author.id },
            data: { meta: { patch: [{ path: '.b.c', value: 'x' }] } },
          });
          await client.author.update({
            where: { id: author.id },
            data: { meta: { patch: [{ path: '.b.d.0', value: 7 }] } },
          });
          const [{ meta }] = await admin`select meta from authors`;
          assertSame(meta, { b: { c: 'x', d: [7] } }, 'both patches landed');
        },
      );

      await t.step(
        'B307: a segment-list patch path names keys with dots and number-like keys',
        async () => {
          await reset();
          const author = await client.author.create({
            data: { email: 'k@x', name: 'k' },
          });
          await client.author.update({
            where: { id: author.id },
            data: {
              meta: {
                patch: [
                  // One key holding dots, not three levels.
                  { path: ['com.example.flag'], value: true },
                  // An object key '0' under a missing parent: an object.
                  { path: ['c', '0'], value: 1 },
                  // An index under a missing parent: an array.
                  { path: ['d', 0], value: 2 },
                ],
              },
            } as Loose,
          });
          const [{ meta }] = await admin`select meta from authors`;
          assertSame(
            meta,
            { 'com.example.flag': true, c: { '0': 1 }, d: [2] },
            'each segment as written',
          );
          await throwsWith(
            () =>
              client.author.update({
                where: { id: author.id },
                data: { meta: { patch: [{ path: ['a', 1.5], value: 1 }] } },
              } as Loose),
            'must be a non-empty list of keys (strings) and array indexes (integers), got ["a",1.5]',
          );
        },
      );

      await t.step(
        'B128: a to-one nested update that reaches no row throws, and writes nothing',
        async () => {
          await reset();
          const author = await client.author.create({
            data: { email: 'p@x', name: 'before' },
          });
          await throwsWith(
            () =>
              client.author.update({
                where: { id: author.id },
                data: { name: 'after', Profile: { update: { bio: 'b' } } },
              }),
            '`update` on author.Profile matched no row (missing, or soft-deleted)',
          );
          const [{ name }] = await admin`select name from authors`;
          assertSame(name, 'before', 'the scalar write rolled back');
          const post = await client.post.create({
            data: { slug: 'orphan', title: 't' },
          });
          await throwsWith(
            () =>
              client.post.update({
                where: { id: post.id },
                data: { Author: { score: { increment: 1 } } },
              }),
            '`update` on post.Author matched no row',
          );
          // A hasMany `update: { where, data }` is a filter: none is fine.
          await client.author.update({
            where: { id: author.id },
            data: {
              Posts: {
                update: { where: { slug: 'none' }, data: { title: 'x' } },
              },
            },
          });
        },
      );

      await t.step(
        'B129: a re-delete keeps the first deletion time',
        async () => {
          await reset();
          await posts(1);
          await client.post.delete({ where: { slug: 'm0' } });
          const [{ deleted_at: first }] =
            await admin`select deleted_at from posts`;
          await new Promise((resolve) => setTimeout(resolve, 20));
          await client.post.delete({
            where: { slug: 'm0' },
            withDeleted: true,
          });
          await client.post.deleteMany({ where: {}, withDeleted: true });
          const [{ deleted_at: again }] =
            await admin`select deleted_at from posts`;
          assertSame(+again, +first, 'deletedAt unmoved');
        },
      );
    } finally {
      await client.$disconnect();
      await sql.end();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
