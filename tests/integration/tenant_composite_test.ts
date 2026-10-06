// Composite foreign keys that carry the tenant column (B312): the shape
// docs/tenancy.md recommends and B283's `generate` warning asks for —
// `(workspace_id, task_id) → tasks (workspace_id, id)` — so that Postgres
// itself refuses a cross-tenant reference. Every write over such a key: a
// join row whose two keys share the tenant column, a create naming both
// parents, re-pointing a row to another parent of its tenant, linking from
// the parent's side; and, through `$unscoped`, the same writes across two
// tenants, refused inside the statement with nothing written. Plus two keys
// sharing a column no tenant scopes (`org`), which the same rule covers.
import { test } from '../runtime.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const FIXTURE = `
create table workspaces (id serial primary key, name text not null);
create table tasks (
  id serial primary key,
  workspace_id int not null references workspaces(id),
  number int not null,
  unique (workspace_id, number),
  unique (workspace_id, id)
);
create table labels (
  id serial primary key,
  workspace_id int not null references workspaces(id),
  name text not null,
  unique (workspace_id, name),
  unique (workspace_id, id)
);
create table task_labels (
  workspace_id int not null,
  task_id int not null,
  label_id int not null,
  primary key (task_id, label_id),
  foreign key (workspace_id, task_id) references tasks (workspace_id, id),
  foreign key (workspace_id, label_id) references labels (workspace_id, id)
);
-- task_id is nullable so a comment can be detached from its task.
create table comments (
  id serial primary key,
  workspace_id int not null,
  task_id int,
  body text not null,
  foreign key (workspace_id, task_id) references tasks (workspace_id, id)
);
create table boards (id serial primary key, org int not null, unique (org, id));
create table lanes (id serial primary key, org int not null, unique (org, id));
create table cards (
  id serial primary key,
  org int not null,
  board_id int not null,
  lane_id int not null,
  foreign key (org, board_id) references boards (org, id),
  foreign key (org, lane_id) references lanes (org, id)
);
create publication cosmo for all tables;
`;

const MODELS = [
  ['board', 'Board', 'BoardsBase'],
  ['card', 'Card', 'CardsBase'],
  ['comment', 'Comment', 'CommentsBase'],
  ['label', 'Label', 'LabelsBase'],
  ['lane', 'Lane', 'LanesBase'],
  ['taskLabel', 'TaskLabel', 'TaskLabelsBase'],
  ['task', 'Task', 'TasksBase'],
  ['workspace', 'Workspace', 'WorkspacesBase'],
] as const;

function entry(importSource: string): string {
  return `import type { ModelEntry } from '${importSource}';
import type { ${
    MODELS.map(([, , base]) => base).join(', ')
  } } from './models.base.ts';
${
    MODELS.map(([, name, base]) =>
      `export interface ${name} extends ${base} {}`
    )
      .join('\n')
  }
export type Models = {
${MODELS.map(([key, name]) => `  ${key}: ModelEntry<${name}>;`).join('\n')}
};
`;
}

/** The call's error, which it must raise. */
async function refused(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to be refused');
}

test('composite keys carrying the tenant column (B312)', async (t) => {
  await withDatabase('tenant_composite', FIXTURE, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    writeFileSync(
      join(dir, 'cosmo.json'),
      JSON.stringify({
        url,
        models: { base: 'models.base.ts', entry: 'models.ts' },
        metadata: 'cosmo.metadata.ts',
        import: importSource,
        publication: 'cosmo',
        tenantKey: 'workspace_id',
      }),
    );
    const cli = (args: string[]) => runCli(args, { cwd: dir });
    const admin = postgres(url, { prepare: false, onnotice: () => {} });

    await t.step(
      'generate takes the composite keys without a warning',
      async () => {
        const pull = await cli(['pull', '--no-scaffold']);
        assert(pull.code === 0, `pull: ${pull.err}`);
        writeFileSync(join(dir, 'models.ts'), entry(importSource));
        const generate = await cli(['generate']);
        assert(generate.code === 0, `generate: ${generate.err}`);
        assert(
          !generate.err.includes('leaves out workspace_id'),
          `no B283 warning: ${generate.err}`,
        );
        const artifact = JSON.parse(
          readFileSync(join(dir, 'cosmo.metadata.json'), 'utf8'),
        );
        assert(
          artifact.models.taskLabel.relations.Task.pairs.length === 2,
          'the join row keys its task by (workspaceId, taskId)',
        );
      },
    );

    const { metadata } = await import(
      `file://${join(dir, 'cosmo.metadata.ts')}?v=1`
    );
    const db = createClient({ connection: url, metadata }) as Loose;
    const raw = db.$unscoped;
    const a = db.$scope({ workspaceId: 1 });
    const b = db.$scope({ workspaceId: 2 });
    const rows = (table: string) =>
      admin.unsafe(`select * from ${table} order by 1, 2, 3`);

    try {
      await t.step(
        'seed: two workspaces, a task and a label in each',
        async () => {
          await raw.workspace.createMany({
            data: [{ name: 'one' }, { name: 'two' }],
          });
          for (const scope of [a, b]) {
            await scope.task.createMany({
              data: [{ number: 1 }, { number: 2 }],
            });
            await scope.label.create({ data: { name: 'bug' } });
          }
        },
      );

      await t.step(
        'a scoped client links over the composite keys',
        async () => {
          // A through connect: the join row's two keys share workspace_id,
          // written once from the task and agreed by the label.
          await a.task.update({
            where: { number: 1 },
            data: {
              LabelsViaTaskLabels: { connect: { where: [{ name: 'bug' }] } },
            },
          });
          // A through create: the new label and the task both feed it.
          await a.task.update({
            where: { number: 2 },
            data: {
              LabelsViaTaskLabels: {
                create: { data: [{ relation: { name: 'chore' } }] },
              },
            },
          });
          // The join row named directly, by both of its parents.
          await b.taskLabel.create({
            data: {
              Task: { connect: { where: { number: 2 } } },
              Label: { connect: { where: { name: 'bug' } } },
            },
          });
          // A comment naming its own tenant beside the composite key, and one
          // nested under a task that names it beside its parent.
          await a.comment.create({
            data: {
              workspaceId: 1,
              body: 'first',
              Task: { connect: { where: { number: 1 } } },
            },
          });
          await a.task.create({
            data: {
              number: 3,
              Comments: {
                create: { data: [{ workspaceId: 1, body: 'nested' }] },
              },
            },
          });
          const links = await admin`
          select tl.workspace_id, t.number, l.name
          from task_labels tl join tasks t on t.id = tl.task_id
          join labels l on l.id = tl.label_id order by 1, 2, 3`;
          assert(
            JSON.stringify(links) ===
              JSON.stringify([
                { workspace_id: 1, number: 1, name: 'bug' },
                { workspace_id: 1, number: 2, name: 'chore' },
                { workspace_id: 2, number: 2, name: 'bug' },
              ]),
            `links: ${JSON.stringify(links)}`,
          );
          const comments = await admin`
          select c.workspace_id, t.number, c.body from comments c
          join tasks t on t.id = c.task_id order by c.id`;
          assert(
            JSON.stringify(comments) ===
              JSON.stringify([
                { workspace_id: 1, number: 1, body: 'first' },
                { workspace_id: 1, number: 3, body: 'nested' },
              ]),
            `comments: ${JSON.stringify(comments)}`,
          );
        },
      );

      await t.step(
        're-pointing within the tenant, from either side',
        async () => {
          const [first] = await a.comment.findMany({
            where: { body: 'first' },
          });
          // The comment's own key: task_id moves, workspace_id stays.
          const moved = await a.comment.update({
            where: { id: first.id },
            data: { Task: { connect: { where: { number: 2 } } } },
            include: { Task: true },
          });
          assert(moved.Task.number === 2, 'the comment moved to task 2');
          // From the task's side: connect, connect-or-create and disconnect.
          await a.task.update({
            where: { number: 1 },
            data: { Comments: { connect: { where: [{ id: first.id }] } } },
          });
          await a.task.update({
            where: { number: 1 },
            data: {
              Comments: {
                connect: { where: [{ id: 999 }], create: [{ body: 'made' }] },
              },
            },
          });
          await a.task.update({
            where: { number: 3 },
            data: { Comments: { disconnect: { body: 'nested' } } },
          });
          const comments = await admin`
          select c.workspace_id, t.number, c.body from comments c
          left join tasks t on t.id = c.task_id order by c.id`;
          assert(
            JSON.stringify(comments) ===
              JSON.stringify([
                { workspace_id: 1, number: 1, body: 'first' },
                { workspace_id: 1, number: null, body: 'nested' },
                { workspace_id: 1, number: 1, body: 'made' },
              ]),
            `comments: ${JSON.stringify(comments)}`,
          );
        },
      );

      await t.step(
        'across tenants, every link is refused and nothing is written',
        async () => {
          const before = [
            JSON.stringify(await rows('task_labels')),
            JSON.stringify(await rows('comments')),
          ];
          const [taskA] = await a.task.findMany({ where: { number: 1 } });
          const [taskB] = await b.task.findMany({ where: { number: 1 } });
          const [labelB] = await b.label.findMany({ where: { name: 'bug' } });
          const [commentA] = await a.comment.findMany({
            where: { body: 'first' },
          });
          const otherB = await b.comment.create({
            data: { body: 'b', Task: { connect: { where: { number: 1 } } } },
          });
          const agree = (error: Error, call: string, sources: string) =>
            assertContains(
              error.message,
              `cosmo: ${call}: ${sources} give taskLabel.workspaceId different values — keys that share a column must name rows that agree on it; nothing was written`,
            );
          agree(
            await refused(raw.taskLabel.create({
              data: {
                Task: { connect: { where: { id: taskA.id } } },
                Label: { connect: { where: { id: labelB.id } } },
              },
            })),
            'taskLabel.create',
            'Task and Label',
          );
          agree(
            await refused(raw.task.update({
              where: { id: taskA.id },
              data: {
                LabelsViaTaskLabels: {
                  connect: { where: [{ id: labelB.id }] },
                },
              },
            })),
            'task.update',
            'task and label',
          );
          agree(
            await refused(raw.taskLabel.create({
              data: {
                workspaceId: 2,
                Task: { connect: { where: { id: taskA.id } } },
                Label: { connect: { where: { id: labelB.id } } },
              },
            })),
            'taskLabel.create',
            'data.workspaceId and Task',
          );
          const move = (error: Error, call: string, link: string) =>
            assertContains(
              error.message,
              `cosmo: ${call}: ${link} links a row of another tenant — the key carries the tenant column, so the link would move a row between tenants, which cosmo never does ($execute does it); nothing was written (specs/tenant-scopes.md)`,
            );
          move(
            await refused(raw.comment.update({
              where: { id: commentA.id },
              data: { Task: { connect: { where: { id: taskB.id } } } },
            })),
            'comment.update',
            'comment.Task',
          );
          move(
            await refused(raw.task.update({
              where: { id: taskA.id },
              data: { Comments: { connect: { where: [{ id: otherB.id }] } } },
            })),
            'task.update',
            'task.Comments',
          );
          move(
            await refused(raw.task.update({
              where: { id: taskA.id },
              data: {
                Comments: {
                  connect: {
                    where: [{ id: otherB.id }],
                    create: [{ workspaceId: 1, body: 'x' }],
                  },
                },
              },
            })),
            'task.update',
            'task.Comments',
          );
          // A scope finds no other tenant's row to link at all.
          const missed = await refused(a.task.update({
            where: { number: 1 },
            data: { Comments: { connect: { where: [{ id: otherB.id }] } } },
          }));
          assertContains(missed.message, "or another tenant's");
          await raw.comment.delete({ where: { id: otherB.id } });
          assert(
            JSON.stringify(await rows('task_labels')) === before[0] &&
              JSON.stringify(await rows('comments')) === before[1],
            'nothing was written',
          );
        },
      );

      await t.step('two keys sharing a column no tenant scopes', async () => {
        await admin`insert into boards (org) values (1), (2)`;
        await admin`insert into lanes (org) values (1), (2)`;
        const card = await raw.card.create({
          data: {
            Board: { connect: { where: { id: 1 } } },
            Lane: { connect: { where: { id: 1 } } },
          },
        });
        assert(card.org === 1, 'org written once, from the board');
        const error = await refused(raw.card.update({
          where: { id: card.id },
          data: {
            Board: { connect: { where: { id: 2 } } },
            Lane: { connect: { where: { id: 1 } } },
          },
        }));
        assertContains(
          error.message,
          'cosmo: card.update: Board and Lane give card.org different values',
        );
        const both = await raw.card.update({
          where: { id: card.id },
          data: {
            Board: { connect: { where: { id: 2 } } },
            Lane: { connect: { where: { id: 2 } } },
          },
        });
        assert(
          both.org === 2 && both.boardId === 2 && both.laneId === 2,
          `the card moved to org 2: ${JSON.stringify(both)}`,
        );
      });
    } finally {
      await db.$disconnect();
      await admin.end();
    }
  });
});
