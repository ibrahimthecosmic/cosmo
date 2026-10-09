// Cursor walks at their edges (backlog B397, B398), against Postgres's own
// answer. A cursor whose row is gone is an empty page whatever the order —
// a nullable key, a nulls placement, a `_count`, a to-one hop, a relation
// aggregate — where the null-aware keyset terms resumed mid-order (B397). A
// cursor over a `distinct` read walks a window of the plain `distinct` read:
// the walk's union is that read, and a backward page shows the same rows
// (B398), awaited and live.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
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

const SCHEMA = `
create table owners (id serial primary key, name text not null);
create table projects (
  id serial primary key,
  owner_id int references owners(id),
  title text not null,
  budget int
);
create table tasks (
  id serial primary key,
  project_id int not null references projects(id),
  prio int
);
create table comments (id serial primary key, body text not null, n int);
insert into owners (name) values ('ann'), ('bob'), ('cy');
insert into projects (owner_id, title, budget) values
  (1, 'a', 10), (null, 'b', null), (2, 'c', 30), (3, 'd', null),
  (null, 'e', 50), (1, 'f', 60), (2, 'g', null), (null, 'h', 80),
  (3, 'i', 90), (1, 'j', 5), (null, 'k', null), (2, 'l', 12);
insert into tasks (project_id, prio) values
  (1, 3), (1, 1), (3, 2), (5, null), (5, 7), (5, 1), (8, 4), (12, 9);
insert into comments (body, n) values
  ('hay', 1), ('oat', 2), ('rye', 3), ('bran', 4), ('hay', 5), ('oat', 6),
  ('corn', 7), ('hay', 8), ('rye', 9), ('millet', 10), ('oat', 11),
  ('corn', 12), ('hay', 13), ('spelt', 14), ('rye', 15), ('hay', 16);
alter table comments replica identity full;
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type {
  CommentsBase,
  OwnersBase,
  ProjectsBase,
  TasksBase,
} from './models.base.ts';
export interface Comment extends CommentsBase {}
export interface Owner extends OwnersBase {}
export interface Project extends ProjectsBase {}
export interface Task extends TasksBase {}
export type Models = {
  comment: ModelEntry<Comment>;
  owner: ModelEntry<Owner>;
  project: ModelEntry<Project>;
  task: ModelEntry<Task>;
};
`;

test('cursor walks at their edges (B397, B398)', async (t) => {
  await withDatabase('cursorwalk', SCHEMA, async (url) => {
    const { metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { throttle: 20 },
    } as never);
    const relations = metadata.models.project.relations;
    const owner = Object.keys(relations).find((name) =>
      relations[name].target === 'owner'
    )!;
    const tasks = Object.keys(relations).find((name) =>
      relations[name].target === 'task'
    )!;
    const ids = (rows: Loose[]) => rows.map((row) => row.id);
    try {
      await t.step(
        'a gone anchor is an empty page, any order (B397)',
        async () => {
          const orders: [string, Loose][] = [
            ['the key', { id: 'asc' }],
            ['a NOT NULL column', { title: 'asc' }],
            ['a nullable column', { ownerId: 'desc' }],
            ['nulls first', { budget: { dir: 'asc', nulls: 'first' } }],
            ['a _count', { [tasks]: { _count: 'desc' } }],
            ['a to-one hop', { [owner]: { name: 'asc' } }],
            ['a relation aggregate', { [tasks]: { _max: { prio: 'asc' } } }],
          ];
          for (const [what, orderBy] of orders) {
            for (const take of [3, -3]) {
              const page = await client.project.findMany({
                orderBy,
                cursor: { id: 9999 },
                take,
                select: { id: true },
              });
              assertSame(ids(page), [], `${what}, take ${take}`);
            }
          }
          // A walk whose last row went away between requests ends there.
          const walk = { orderBy: { ownerId: 'desc' }, take: 3 } as const;
          const first = await client.project.findMany({
            orderBy: walk.orderBy,
            pageSize: 3,
          });
          const last = first.at(-1);
          await admin`insert into projects (title) values ('gone')`;
          const [gone] =
            await admin`select id from projects where title = 'gone'`;
          await admin`delete from projects where id = ${gone.id}`;
          const after = await client.project.findMany({
            ...walk,
            cursor: { id: gone.id },
            skip: 1,
          });
          assertSame(ids(after), [], 'a deleted endCursor');
          assert(last !== undefined, 'the first page');
        },
      );

      await t.step(
        'a distinct walk is a window of the distinct read (B398)',
        async () => {
          const plain = await client.comment.findMany({
            distinct: ['body'],
            orderBy: { id: 'asc' },
          });
          assertSame(
            plain.map((row: Loose) => row.body),
            ['hay', 'oat', 'rye', 'bran', 'corn', 'millet', 'spelt'],
            'the distinct read',
          );
          // Forward: every group once, then the end.
          const walked: Loose[] = [];
          let page = await client.comment.findMany({
            distinct: ['body'],
            orderBy: { id: 'asc' },
            pageSize: 3,
          });
          for (let n = 0; page.length > 0; n++) {
            assert(n < 10, `the walk never ended: ${ids(walked)}`);
            walked.push(...page);
            page = await client.comment.findMany({
              distinct: ['body'],
              orderBy: { id: 'asc' },
              cursor: { id: page.at(-1).id },
              take: 3,
              skip: 1,
            });
          }
          assertSame(ids(walked), ids(plain), 'the walk is the read');
          // Backward from the end: the same rows, each group's first.
          const back = await client.comment.findMany({
            distinct: ['body'],
            orderBy: { id: 'asc' },
            cursor: { id: plain.at(-1).id },
            take: -3,
          });
          assertSame(ids(back), ids(plain.slice(-3)), 'a backward page');
          const before = await client.comment.findMany({
            distinct: ['body'],
            orderBy: { id: 'asc' },
            cursor: { id: back[0].id },
            take: -3,
            skip: 1,
          });
          assertSame(ids(before), ids(plain.slice(1, 4)), 'and the one before');
          // Over a descending, nullable order too.
          const byN = await client.comment.findMany({
            distinct: ['body'],
            orderBy: { n: { dir: 'desc', nulls: 'last' } },
          });
          const second = await client.comment.findMany({
            distinct: ['body'],
            orderBy: { n: { dir: 'desc', nulls: 'last' } },
            cursor: { id: byN[2].id },
            take: 3,
          });
          assertSame(ids(second), ids(byN.slice(2, 5)), 'a descending window');
          // A gone anchor is still no page.
          assertSame(
            ids(
              await client.comment.findMany({
                distinct: ['body'],
                orderBy: { id: 'asc' },
                cursor: { id: 9999 },
                take: 3,
              }),
            ),
            [],
            'a gone anchor',
          );
        },
      );

      await t.step(
        'live: the same window, peeks over the read (B398)',
        async () => {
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
          const plain = await client.comment.findMany({
            distinct: ['body'],
            orderBy: { id: 'asc' },
          });
          const events: Loose[] = [];
          const sub = client.comment.findMany({
            distinct: ['body'],
            orderBy: { id: 'asc' },
            cursor: { id: plain[2].id },
            take: 3,
            subscribe: true,
          });
          sub.on('data', (payload: Loose) => events.push(payload));
          try {
            const until = async (count: number, what: string) => {
              for (let n = 0; events.length < count; n++) {
                assert(n < 200, `timed out waiting for ${what}`);
                await sleep(25);
              }
            };
            await until(1, 'the first window');
            assertSame(ids(events[0].data), ids(plain.slice(2, 5)), 'window');
            assert(sub.hasPrev === true && sub.hasNext === true, 'both peeks');
            sub.prev();
            await until(2, 'the backward window');
            assertSame(ids(events[1].data), ids(plain.slice(0, 3)), 'backward');
            assert(sub.hasPrev === false, 'nothing before the first group');
            // A row that joins a group past the window moves nothing.
            await untilStreaming(admin);
            await admin`insert into comments (body, n) values ('bran', 99)`;
            await sleep(300);
            assertSame(
              ids(events.at(-1).data),
              ids(plain.slice(0, 3)),
              'the window holds',
            );
          } finally {
            sub.destroy();
          }
        },
      );
    } finally {
      await client.$disconnect();
      await admin.end();
    }
  });
});
