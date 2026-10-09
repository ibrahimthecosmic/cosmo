// A write's returned rows after the database's own foreign-key actions
// (B320, the eighteenth round). Every CTE of a statement reads one snapshot
// and `ON DELETE CASCADE` / `SET NULL` / `ON UPDATE CASCADE` run at its end,
// so the projection returned rows the action had just removed or moved.
// `pull` records the actions, the artifact carries them (format 4), and a
// write that sets one off re-reads its returned tree in a second statement,
// in its transaction. A write that sets none off stays one statement.
// deno-lint-ignore-file no-explicit-any
import { test } from '../runtime.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { assertSame } from './asserts.ts';
import {
  assert,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';

const FIXTURE = `
create table authors (id int primary key, name text not null);
create table posts (
  id int primary key,
  author_id int references authors (id) on delete cascade,
  title text not null
);
create table comments (
  id int primary key,
  post_id int not null references posts (id) on delete cascade,
  author_id int references authors (id) on delete set null,
  body text not null
);
create table warehouses (id int primary key, code text not null unique);
create table shipments (
  id int primary key,
  warehouse_code text references warehouses (code) on update cascade,
  label text not null
);
-- No primary key: the re-read finds the root by its image alone.
create table codes (code text not null unique, note text);
create table items (
  id int primary key,
  code text not null references codes (code) on delete cascade
);
-- No action anywhere: one statement, as before.
create table notes (id int primary key, body text not null);
create table marks (
  id int primary key,
  note_id int not null references notes (id),
  label text not null
);
-- Two keys over one column pair (B331), as a Rails FK swap leaves them:
-- one relation, with the stronger action.
create table projects (id int primary key);
create table replies (id int primary key, project_id int not null);
alter table replies add constraint fk_b foreign key (project_id)
  references projects (id) on delete cascade not valid;
alter table replies add constraint fk_a foreign key (project_id)
  references projects (id);
`;

const SEED = `
truncate authors, posts, comments, warehouses, shipments, codes, items, notes, marks cascade;
insert into authors values (1, 'Ann'), (2, 'Bob');
insert into posts values (10, 1, 'mine'), (11, 2, 'theirs');
insert into comments values (100, 10, 1, 'on my post'), (101, 11, 1, 'on theirs'),
  (102, 11, 2, 'by bob');
insert into warehouses values (1, 'A');
insert into shipments values (1, 'A', 's1'), (2, 'A', 's2');
insert into codes values ('x', 'n'), ('y', 'm');
insert into items values (1, 'x'), (2, 'x'), (3, 'y');
insert into notes values (1, 'n');
insert into marks values (1, 1, 'm');
`;

const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort();

test('foreign-key actions: returned rows read the state the write left (B320)', async (t) => {
  await withDatabase('fk_actions', FIXTURE, async (url) => {
    const dir = makeProjectDir();
    writeFileSync(
      join(dir, 'cosmo.json'),
      JSON.stringify({
        url,
        models: { base: 'models.base.ts', entry: 'models.ts' },
        metadata: 'cosmo.metadata.ts',
        import: importSourceFor(dir),
      }),
    );
    const statements: string[] = [];
    let db: any;
    try {
      for (const args of [['pull'], ['generate']]) {
        const done = await runCli(args, { cwd: dir });
        assert(done.code === 0, `${args[0]}: ${done.err}`);
      }
      await t.step('pull and generate record the actions', () => {
        const cache = JSON.parse(
          readFileSync(join(dir, 'models.base.meta.json'), 'utf8'),
        );
        assert(cache.cacheVersion === 3, 'cache version 3');
        const artifact = JSON.parse(
          readFileSync(join(dir, 'cosmo.metadata.json'), 'utf8'),
        );
        assert(artifact.version === 4, 'format 4');
        const rel = (model: string, prop: string) =>
          artifact.models[model].relations[prop];
        assertSame(rel('comment', 'Post').onDelete, 'cascade', 'cascade');
        assertSame(rel('comment', 'Author').onDelete, 'setNull', 'set null');
        assertSame(
          rel('shipment', 'WarehouseCodeRef') ?? rel('shipment', 'Warehouse'),
          {
            kind: 'belongsTo',
            target: 'warehouse',
            pairs: [['warehouseCode', 'code']],
            onUpdate: 'cascade',
          },
          'on update cascade',
        );
        assertSame(rel('mark', 'Note').onDelete, undefined, 'no action');
        assertSame(
          Object.keys(artifact.models.reply.relations),
          ['Project'],
          'two keys over one column are one relation (B331)',
        );
        assertSame(rel('reply', 'Project').onDelete, 'cascade', 'stronger');
      });

      await t.step('a second pull changes nothing (B331)', async () => {
        const base = readFileSync(join(dir, 'models.base.ts'), 'utf8');
        const again = await runCli(['pull'], { cwd: dir });
        assert(again.code === 0, `re-pull: ${again.err}`);
        assert(!again.err.includes('gone since'), again.err);
        assertSame(
          readFileSync(join(dir, 'models.base.ts'), 'utf8'),
          base,
          'the same base file',
        );
      });

      const { metadata } = await import(
        `file://${join(dir, 'cosmo.metadata.ts')}`
      );
      db = createClient({
        connection: url,
        metadata,
        onQuery: (event: any) => statements.push(event.verb),
      } as any);
      const reset = () => db.$execute.unsafe(SEED);
      const counted = async (run: () => Promise<any>) => {
        statements.length = 0;
        const result = await run();
        return { result, statements: [...statements] };
      };

      await t.step('a cascade from a nested delete', async () => {
        await reset();
        const { result, statements: ran } = await counted(() =>
          db.author.update({
            where: { id: 1 },
            data: { Posts: { delete: {} } },
            include: { Comments: true, _count: { select: { Comments: true } } },
          })
        );
        // Comment 100 was on Ann's post, which the cascade removed with it.
        assertSame(ids(result.Comments), [101], 'the cascaded comment is gone');
        assertSame(result._count.Comments, 1, '_count');
        assertSame(ran, ['update', 'update'], 'the write and its re-read');
      });

      await t.step(
        'a deleted root keeps its image; its relations move',
        async () => {
          await reset();
          const post = await db.post.delete({
            where: { id: 10 },
            include: {
              Comments: true,
              Author: { include: { Comments: true } },
            },
          });
          assertSame(post.title, 'mine', 'the deleted row as it was');
          assertSame(post.Comments, [], 'its comments went with it');
          assertSame(ids(post.Author.Comments), [101], 'the author keeps 101');
        },
      );

      await t.step('SET NULL', async () => {
        await reset();
        const author = await db.author.delete({
          where: { id: 1 },
          include: { Comments: true },
        });
        // 101's author_id is null now; 100 went with Ann's post.
        assertSame(author.Comments, [], 'no comment names the author');
        const [comment] = await db.comment.findMany({ where: { id: 101 } });
        assertSame(comment.authorId, null, 'the database agrees');
      });

      await t.step('ON UPDATE CASCADE follows the key', async () => {
        await reset();
        const relation = Object.keys(metadata.models.warehouse.relations)[0];
        const warehouse = await db.warehouse.update({
          where: { id: 1 },
          data: { code: 'B' },
          include: { [relation]: true },
        });
        assertSame(ids(warehouse[relation]), [1, 2], 'the shipments followed');
        // A column no action follows: one statement.
        const { statements: ran } = await counted(() =>
          db.warehouse.update({ where: { id: 1 }, data: { id: 1 } })
        );
        assertSame(ran, ['update'], 'one statement');
      });

      await t.step('a root with no primary key', async () => {
        await reset();
        const code = await db.code.delete({
          where: { code: 'x' },
          include: { Items: true },
        });
        assertSame(code.note, 'n', 'the image');
        assertSame(code.Items, [], 'the items went with it');
      });

      await t.step('no action, one statement', async () => {
        await reset();
        const { result, statements: ran } = await counted(() =>
          db.note.update({
            where: { id: 1 },
            data: { body: 'm' },
            include: { Marks: true },
          })
        );
        assertSame(ids(result.Marks), [1], 'marks');
        assertSame(ran, ['update'], 'one statement');
      });

      await t.step(
        'inside a transaction, and row by row in a stream',
        async () => {
          await reset();
          const inside = await db.$transaction((tx: any) =>
            tx.author.update({
              where: { id: 1 },
              data: { Posts: { delete: {} } },
              include: { Comments: true },
            })
          );
          assertSame(ids(inside.Comments), [101], 'in a transaction');
          await reset();
          const rows: any[] = [];
          for await (
            const row of db.post.deleteMany({
              where: { id: { in: [10, 11] } },
              stream: true,
              include: { Comments: true },
            })
          ) rows.push(row);
          assertSame(
            rows.map((row) => row.Comments),
            [[], []],
            'each deleted post, its comments gone',
          );
          // An update's action re-reads its row too, and keeps the
          // translations it reads (a delete's come from the row it took).
          await reset();
          const updated: any[] = [];
          for await (
            const row of db.author.updateMany({
              where: { id: 1 },
              data: { Posts: { delete: {} } },
              stream: true,
              include: { Comments: true },
            })
          ) updated.push(row);
          assertSame(
            updated.map((row) => ids(row.Comments)),
            [[101]],
            'each updated author, as the action left it',
          );
        },
      );

      await t.step(
        'the re-read rides a column type change (B383)',
        async () => {
          // The write and its re-read run in a transaction of cosmo's own,
          // where the driver cannot re-prepare a plan an `ALTER COLUMN …
          // TYPE` made stale: the caller opened none and has no `retry` to
          // turn on, so cosmo runs it again, once. One connection, so the
          // plan the ALTER invalidates is the one the delete uses.
          const one = createClient({
            connection: postgres(url, { max: 1 }),
            metadata,
          } as any) as any;
          const remove = () =>
            one.post.delete({ where: { id: 10 }, include: { Comments: true } });
          try {
            // Twice: a shape prepares from its second use (B158).
            for (let i = 0; i < 2; i++) {
              await reset();
              await remove();
            }
            await reset();
            await db
              .$execute`alter table posts alter column title type varchar(200)`;
            const post = await remove();
            assertSame(post.title, 'mine', 'the delete and its re-read');
            assertSame(post.Comments, [], 'the re-read ran');
          } finally {
            await db.$execute`alter table posts alter column title type text`;
            await one.$disconnect();
          }
        },
      );
    } finally {
      await db?.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
