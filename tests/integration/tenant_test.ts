// Tenant scopes end to end (specs/tenant-scopes.md, B260). The spine is the
// leak matrix: two workspaces, and for every read surface and every write
// verb a call from workspace 1's scope that must neither return nor touch a
// row of workspace 2 — plus the root client's refusals, `$unscoped`, the CLI
// that declares the scope (`cosmo.json#tenantKey` → pull's `Tenant` tag →
// generate's checks), and live queries that a write in one tenant never
// marks in another.
import { test } from '../runtime.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { CosmoError, createClient, NotFoundError } from '../../src/mod.ts';
import { cacheOf } from '../../src/client/cache.ts';
import { assertSame } from './asserts.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  importSourceFor,
  makeProjectDir,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const FIXTURE = `
create table workspaces (id serial primary key, name text not null);
create table tasks (
  id serial primary key,
  workspace_id int not null references workspaces(id),
  number int not null,
  title text not null,
  deleted_at timestamptz,
  unique (workspace_id, number)
);
create table comments (
  id serial primary key,
  task_id int not null references tasks(id),
  body text not null
);
create table notes (
  id serial primary key,
  task_id int not null references tasks(id),
  workspace_id int,
  body text not null
);
create table members (
  workspace_id int not null references workspaces(id),
  user_id int not null,
  role text not null,
  primary key (workspace_id, user_id)
);
create table labels (
  id serial primary key,
  workspace_id int not null references workspaces(id),
  name text not null
);
create table task_labels (
  task_id int not null references tasks(id),
  label_id int not null references labels(id),
  workspace_id int not null,
  primary key (task_id, label_id)
);
create table settings (
  workspace_id int primary key references workspaces(id),
  theme text not null
);
create table accounts (
  id serial primary key,
  workspace_id int not null references workspaces(id),
  email text not null unique
);
create table audit (id serial primary key, workspace_id int, note text);
create table docs (id serial primary key, workspace_id jsonb not null);
create collation folded (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
create table tags (id serial primary key, workspace_id text collate folded not null);
create view task_titles as select id, workspace_id, title from tasks;
create publication cosmo for all tables;
`;

const BASES = [
  'AccountsBase',
  'AuditBase',
  'CommentsBase',
  'DocsBase',
  'LabelsBase',
  'MembersBase',
  'NotesBase',
  'SettingsBase',
  'TagsBase',
  'TaskLabelsBase',
  'TasksBase',
  'TaskTitlesBase',
  'WorkspacesBase',
];

/** The entry file: every base registered, tasks soft-deleted; `overrides`
 * replaces one interface's body (`interface Task extends …`). */
function entry(
  importSource: string,
  overrides: Record<string, string> = {},
): string {
  const lines: Record<string, string> = {
    Account: 'export interface Account extends AccountsBase {}',
    Audit: 'export interface Audit extends AuditBase {}',
    Comment: 'export interface Comment extends CommentsBase {}',
    Doc: 'export interface Doc extends DocsBase {}',
    Label: 'export interface Label extends LabelsBase {}',
    Member: 'export interface Member extends MembersBase {}',
    Note: 'export interface Note extends NotesBase {}',
    Setting: 'export interface Setting extends SettingsBase {}',
    Tag: 'export interface Tag extends TagsBase {}',
    TaskLabel: 'export interface TaskLabel extends TaskLabelsBase {}',
    TaskTitle: 'export interface TaskTitle extends TaskTitlesBase {}',
    Task:
      'export interface Task extends TasksBase {\n  deletedAt: DeletedAt;\n}',
    Workspace: 'export interface Workspace extends WorkspacesBase {}',
    ...overrides,
  };
  return `import type {
  DeletedAt,
  FKey,
  Json,
  ModelEntry,
  Nullable,
  Numeric,
  Tenant,
  Unique,
  View,
} from '${importSource}';
import type { ${BASES.join(', ')} } from './models.base.ts';
${Object.values(lines).join('\n')}
export type Models = {
  account: ModelEntry<Account>;
  audit: ModelEntry<Audit>;
  comment: ModelEntry<Comment>;
  doc: ModelEntry<Doc>;
  label: ModelEntry<Label>;
  member: ModelEntry<Member>;
  note: ModelEntry<Note>;
  setting: ModelEntry<Setting>;
  tag: ModelEntry<Tag>;
  taskLabel: ModelEntry<TaskLabel>;
  taskTitle: ModelEntry<View<TaskTitle>>;
  task: ModelEntry<Task>;
  workspace: ModelEntry<Workspace>;
};
// Silence unused-import noise in the variants that use none of these.
export type _Unused = [FKey<1>, Json<1>, Nullable<1>, Numeric, Tenant<1>, Unique<1>];
`;
}

/** Watch a live query's events. */
function watch(sub: Loose) {
  const events: { type: string; args: Loose[] }[] = [];
  for (const type of ['data', 'error']) {
    sub.on(type, (...args: Loose[]) => events.push({ type, args }));
  }
  const count = () => events.filter((event) => event.type === 'data').length;
  return {
    sub,
    events,
    count,
    async next(after: number, what: string) {
      for (let i = 0; i < 400; i++) {
        if (count() > after) {
          return events.filter((e) => e.type === 'data').at(-1)!;
        }
        await sleep(25);
      }
      throw new Error(
        `timed out waiting for ${what} (saw ${events.map((e) => e.type)})`,
      );
    },
  };
}

test('tenant scopes (B260)', async (t) => {
  await withDatabase('tenant', FIXTURE, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const configPath = join(dir, 'cosmo.json');
    const config = (extra: Record<string, unknown> = {}) =>
      writeFileSync(
        configPath,
        JSON.stringify({
          url,
          models: { base: 'models.base.ts', entry: 'models.ts' },
          metadata: 'cosmo.metadata.ts',
          import: importSource,
          publication: 'cosmo',
          tenantKey: 'workspace_id',
          ...extra,
        }),
      );
    const cli = (args: string[]) => runCli(args, { cwd: dir });
    const writeEntry = (overrides: Record<string, string> = {}) =>
      writeFileSync(join(dir, 'models.ts'), entry(importSource, overrides));
    const admin = postgres(url, { prepare: false, onnotice: () => {} });

    try {
      await t.step(
        'pull tags the tenant column and says what it left untagged',
        async () => {
          config();
          const pull = await cli(['pull', '--no-scaffold']);
          assert(pull.code === 0, `pull: ${pull.err}`);
          const base = readFileSync(join(dir, 'models.base.ts'), 'utf8');
          assertContains(
            base,
            "  workspaceId: Tenant<\n    Unique<FKey<Numeric<number>>, 'tasksWorkspaceIdNumberKey'>\n  >;",
          );
          assertContains(
            base,
            'workspaceId: Tenant<PKey<FKey<Numeric<number>>>>;',
          );
          // A view reads every column nullable: tagged regardless.
          assertContains(
            base,
            'workspaceId: Tenant<Nullable<Numeric<number>>>;',
          );
          assertContains(
            pull.err,
            'cosmo pull: public.audit: workspace_id is not tenant-scoped — it is nullable (a NULL row would be in no scope, and the root client could not reach it); make it NOT NULL',
          );
          assertContains(
            pull.err,
            'cosmo pull: public.docs: workspace_id is not tenant-scoped — it is jsonb, which has no equality key',
          );
          assertContains(
            pull.err,
            'cosmo pull: public.tags: workspace_id is not tenant-scoped — it is under a nondeterministic collation',
          );
          const cache = JSON.parse(
            readFileSync(join(dir, 'models.base.meta.json'), 'utf8'),
          );
          assert(
            cache.models.TasksBase.columns.workspaceId.tenant === true,
            'the cache records the tag',
          );
          assert(
            cache.models.AuditBase.columns.workspaceId.tenant === undefined,
            'an untagged column has no flag',
          );
          // A column no table has: said.
          config({ tenantKey: 'org_id' });
          const none = await cli(['pull', '--no-scaffold']);
          assertContains(
            none.err,
            'cosmo pull: no table has a org_id column (cosmo.json tenantKey) — no model is tenant-scoped',
          );
          config();
          assert((await cli(['pull', '--no-scaffold'])).code === 0, 're-pull');
        },
      );

      await t.step(
        'generate keeps one tenant column, and warns about an unscoped child',
        async () => {
          const fails = async (
            overrides: Record<string, string>,
            message: string,
          ) => {
            writeEntry(overrides);
            const result = await cli(['generate']);
            assert(result.code !== 0, `expected a refusal: ${message}`);
            assertContains(result.err, message);
          };
          await fails(
            {
              Task:
                "export interface Task extends TasksBase {\n  deletedAt: DeletedAt;\n  number: Tenant<Unique<Numeric<number>, 'tasksWorkspaceIdNumberKey'>>;\n}",
            },
            'task: two Tenant columns (number, workspaceId) — a model has one scope column',
          );
          await fails(
            {
              Doc:
                'export interface Doc extends DocsBase {\n  workspaceId: Tenant<Json<number>>;\n}',
            },
            "doc.workspaceId: Tenant needs a column with an equality key (int, bigint, uuid, text, an enum), got 'jsonb'",
          );
          await fails(
            {
              Audit:
                'export interface Audit extends AuditBase {\n  workspaceId: Tenant<Nullable<Numeric<number>>>;\n}',
            },
            'audit.workspaceId: Tenant needs a NOT NULL column',
          );
          await fails(
            {
              Label:
                'export interface Label extends LabelsBase {\n  workspaceId: FKey<Numeric<number>>;\n}',
            },
            'label.workspaceId: pull tagged this column Tenant (cosmo.json tenantKey) and the entry re-declares it without the tag',
          );
          writeEntry();
          config({ tenantKey: undefined });
          const unset = await cli(['generate']);
          assertContains(
            unset.err,
            'Tenant on column workspace_id, but cosmo.json sets no tenantKey — one column scopes every model',
          );
          config({ tenantKey: 'org_id' });
          const other = await cli(['generate']);
          assertContains(other.err, 'but cosmo.json tenantKey is org_id');
          config();
          // Two property names for the one column: `$scope` takes one.
          await admin.unsafe(
            `create table odd (id serial primary key, "workspaceId" int, workspace_id int not null)`,
          );
          assert((await cli(['pull', '--no-scaffold'])).code === 0, 'odd pull');
          writeFileSync(
            join(dir, 'models.ts'),
            entry(importSource).replace(
              'import type { AccountsBase',
              'import type { OddBase, AccountsBase',
            ).replace(
              'export type Models = {',
              'export interface Odd extends OddBase {}\nexport type Models = {\n  odd: ModelEntry<Odd>;',
            ),
          );
          const odd = await cli(['generate']);
          assertContains(
            odd.err,
            'name the tenant column workspace_id differently',
          );
          await admin.unsafe('drop table odd');
          assert((await cli(['pull', '--no-scaffold'])).code === 0, 're-pull');
          writeEntry();
          const ok = await cli(['generate']);
          assert(ok.code === 0, `generate: ${ok.err}`);
          assertContains(
            ok.err,
            "cosmo generate: comment: belongs to task (tenant-scoped by workspace_id) but has no workspace_id — it is not scoped, and a scoped client reads every tenant's comment rows by their own key; add the column (docs/tenancy/declaring.md)",
          );
          assertContains(
            ok.err,
            'cosmo generate: note: belongs to task (tenant-scoped by workspace_id) but its workspace_id is not tagged Tenant — it is not scoped, and a scoped client reads every tenant',
          );
          const artifact = JSON.parse(
            readFileSync(join(dir, 'cosmo.metadata.json'), 'utf8'),
          );
          assert(artifact.version === 4, 'format 4');
          assert(
            artifact.tenantKey.column === 'workspace_id' &&
              artifact.tenantKey.prop === 'workspaceId',
            'the artifact names the column',
          );
          // B283: a tagged table's key into another leaves the tenant out.
          assertContains(
            ok.err,
            "cosmo generate: taskLabel.Label: the foreign key (label_id) → labels leaves out workspace_id, so the database accepts a reference to another tenant's label (a scoped client refuses one; $execute does not) — key it (workspace_id, label_id) → labels (workspace_id, id) (docs/tenancy/declaring.md)",
          );
          // B284: the one table the tenant columns reference is the root.
          assertSame(
            artifact.tenantKey.root,
            { model: 'workspace', prop: 'id' },
            'the tenant root',
          );
          assert(artifact.models.task.tenant === 'workspaceId', 'task tagged');
          assert(artifact.models.comment.tenant === undefined, 'comment not');
        },
      );

      const { metadata } = await import(
        `file://${join(dir, 'cosmo.metadata.ts')}?v=1`
      );
      const sql = postgres(url, { max: 4, publications: 'cosmo' });
      const db = createClient({
        connection: sql,
        metadata,
        cache: {
          ...CACHE_OPTIONS,
          reads: { ttl: 60_000, models: { label: true } },
        },
        subscribe: { throttle: 40 },
      }) as Loose;
      const raw = db.$unscoped;
      const a = db.$scope({ workspaceId: 1 });
      const b = db.$scope({ workspaceId: 2 });

      try {
        await t.step(
          'seed two workspaces through $unscoped and the scopes',
          async () => {
            assert(db.$unscoped === raw, '$unscoped is built once');
            // A view on the root, as a scope is (B321): its lifecycle
            // members were the root's, so `$unscoped.$disconnect()` ended
            // the app's pool.
            for (
              const member of [
                '$disconnect',
                '$metrics',
                '$cache',
                '$ready',
                '$verify',
                '$scope',
              ]
            ) {
              assert(!(member in raw), `$unscoped.${member}`);
            }
            assert(
              typeof (raw as Loose).$transaction === 'function' &&
                (raw as Loose).$primary !== undefined,
              '$unscoped keeps $transaction and $primary',
            );
            await raw.workspace.createMany({
              data: [{ name: 'one' }, { name: 'two' }],
            });
            for (const [scope, prefix] of [[a, 'a'], [b, 'b']] as const) {
              await scope.task.create({
                data: {
                  number: 1,
                  title: `${prefix}1`,
                  Comments: { create: { data: [{ body: `${prefix} says` }] } },
                  LabelsViaTaskLabels: {
                    create: {
                      data: [{ relation: { name: `${prefix}-label` } }],
                    },
                  },
                },
              });
              await scope.task.create({
                data: { number: 2, title: `${prefix}2` },
              });
              await scope.member.create({ data: { userId: 10, role: prefix } });
              await scope.setting.create({ data: { theme: prefix } });
            }
            // $unscoped names the tenant itself.
            await raw.account.create({
              data: { workspaceId: 2, email: 'shared@example.com' },
            });
            const rows =
              await admin`select workspace_id, title from tasks order by id`;
            assert(
              JSON.stringify(rows) ===
                JSON.stringify([
                  { workspace_id: 1, title: 'a1' },
                  { workspace_id: 1, title: 'a2' },
                  { workspace_id: 2, title: 'b1' },
                  { workspace_id: 2, title: 'b2' },
                ]),
              `stamped: ${JSON.stringify(rows)}`,
            );
            const links =
              await admin`select workspace_id from task_labels order by task_id`;
            assert(
              links.map((row) => row.workspace_id).join() === '1,2',
              'join rows stamped',
            );
          },
        );

        await t.step('the root client refuses the tagged models', async () => {
          let message = '';
          try {
            db.task.findMany();
          } catch (error) {
            message = (error as Error).message;
            assert(
              (error as CosmoError).reason === 'tenant-scope',
              'root refusal reason (B322)',
            );
          }
          assertContains(
            message,
            "task is tenant-scoped (workspace_id): the root client does not reach it — use db.$scope({ workspaceId }) for one tenant's rows, or db.$unscoped for every tenant's",
          );
          message = '';
          try {
            await db.workspace.findMany({ include: { Tasks: true } });
          } catch (error) {
            message = (error as Error).message;
          }
          assertContains(
            message,
            'this statement on workspace reaches it on the root client',
          );
          // An untagged model stays the root client's.
          assert((await db.workspace.count()) === 2, 'workspaces');
          assert((await db.comment.count()) === 2, 'comments (unscoped)');
        });

        await t.step('the leak matrix: reads', async () => {
          const titles = (rows: Loose[]) =>
            rows.map((row: Loose) => row.title).sort().join();
          assert(titles(await a.task.findMany()) === 'a1,a2', 'findMany');
          assert(
            (await a.task.findOne({ where: { title: 'b1' } })) === null,
            'findOne',
          );
          assert((await a.task.count()) === 2, 'count');
          const agg = await a.task.aggregate({
            _count: true,
            _max: { number: true },
          });
          assert(agg._count === 2, `aggregate ${JSON.stringify(agg)}`);
          const groups = await a.task.groupBy({ by: ['title'], _count: true });
          assert(groups.length === 2, 'groupBy');
          const workspaces = await a.workspace.findMany({
            orderBy: { id: 'asc' },
            include: {
              Tasks: { select: { title: true } },
              _count: { select: { Tasks: true } },
            },
          });
          assert(
            JSON.stringify(
              workspaces.map((w: Loose) => [w.Tasks.length, w._count.Tasks]),
            ) ===
              '[[2,2],[0,0]]',
            `include: ${JSON.stringify(workspaces)}`,
          );
          const some = await a.workspace.findMany({
            where: { Tasks: { some: { title: 'b1' } } },
          });
          assert(some.length === 0, 'relation filter');
          const labels = await a.task.findMany({
            where: { number: 1 },
            include: { LabelsViaTaskLabels: true },
          });
          assert(
            labels[0].LabelsViaTaskLabels.map((l: Loose) => l.name).join() ===
              'a-label',
            'through',
          );
          // A cursor anchored on another tenant's row: no anchor, no page.
          const [bTask] = await b.task.findMany({ where: { number: 1 } });
          const page = await a.task.findMany({
            cursor: { id: bTask.id },
            take: 2,
            orderBy: { id: 'asc' },
          });
          assert(page.length === 0, 'cursor');
          // Over a nullable key too, either way (B397): the null-aware
          // keyset terms were true against a missing anchor.
          for (const take of [2, -2]) {
            const nullable = await a.task.findMany({
              cursor: { id: bTask.id },
              take,
              orderBy: { deletedAt: { dir: 'desc', nulls: 'first' } },
              withDeleted: true,
            });
            assert(nullable.length === 0, `cursor over a nullable key ${take}`);
          }
          const viaRaw = await a.task.$raw((q: Loose) =>
            q`select * from tasks`
          );
          assert(titles(viaRaw) === 'a1,a2', '$raw');
          const titlesView = await a.taskTitle.findMany();
          assert(titlesView.length === 2, 'a tagged view');
          // A where naming the tenant composes: no rows.
          assert(
            (await a.task.findMany({ where: { workspaceId: 2 } })).length === 0,
            'where on the tenant column',
          );
          // A child without the column reads every tenant's rows.
          assert((await a.comment.count()) === 2, 'comments');
          const stream = [];
          for await (const row of a.task.findMany({ stream: true })) {
            stream.push(row);
          }
          assert(stream.length === 2, 'stream');
          assert((await raw.task.count()) === 4, '$unscoped reads all');
        });

        await t.step('the leak matrix: writes', async () => {
          const [bTask] = await b.task.findMany({ where: { number: 1 } });
          const missing = async (run: () => Promise<unknown>, what: string) => {
            let message = '';
            try {
              await run();
            } catch (error) {
              message = (error as Error).message;
            }
            assertContains(message, "or another tenant's");
            assert(message !== '', what);
          };
          await missing(
            () =>
              a.task.update({ where: { id: bTask.id }, data: { title: 'x' } }),
            'update',
          );
          await missing(
            () => a.task.delete({ where: { id: bTask.id } }),
            'delete',
          );
          assert(
            (await a.task.updateMany({
              where: {},
              data: { title: 'bulk' },
            })) === 2,
            'updateMany counts its own',
          );
          assert(
            (await b.task.findMany()).every((row: Loose) =>
              row.title !== 'bulk'
            ),
            'updateMany left B alone',
          );
          // The selector the scope completes: `{ number }`.
          const one = await a.task.update({
            where: { number: 1 },
            data: { title: 'a1' },
          });
          assert(one.title === 'a1', 'by number');
          // Upsert: the update branch misses B's row, so a global unique
          // conflict is the create branch's.
          let conflict = '';
          try {
            await a.account.upsert({
              where: { email: 'shared@example.com' },
              update: { email: 'shared@example.com' },
              create: { email: 'shared@example.com' },
            });
          } catch (error) {
            conflict = (error as Error).constructor.name;
          }
          assert(conflict === 'UniqueViolationError', `upsert: ${conflict}`);
          const upserted = await a.task.upsert({
            where: { number: 3 },
            update: { title: 'a3!' },
            create: { number: 3, title: 'a3' },
          });
          assert(upserted.workspaceId === 1, 'upsert create stamped');
          // createMany's conflict on a unique without the tenant: B's row is
          // neither updated nor inserted, and not counted.
          const counted = await a.account.createMany({
            data: [{ email: 'shared@example.com' }],
            onConflict: { target: ['email'], update: ['email'] },
          });
          assert(counted === 0, `onConflict counted ${counted}`);
          // Soft delete and restore stay inside the scope.
          await a.task.delete({ where: { number: 3 } });
          await missing(
            () => a.task.restore({ where: { id: bTask.id } }),
            'restore',
          );
          await a.task.restore({ where: { number: 3 } });
          assert(
            (await a.task.deleteMany({ where: { number: 3 } })) === 1,
            'deleteMany',
          );
          // A differing tenant value, a parent of another tenant: refused in
          // the statement, nothing written.
          let guard = '';
          try {
            await a.task.create({
              data: { number: 9, title: 'x', workspaceId: 2 },
            });
          } catch (error) {
            guard = (error as Error).message;
            assert(
              (error as CosmoError).reason === 'tenant-scope',
              'stamp guard reason (B322)',
            );
          }
          assertContains(
            guard,
            "task.create: task.workspaceId is not the scope's tenant — a scoped client writes its own tenant's rows only; nothing was written",
          );
          // Another tenant's root is not addressed at all (B284); a root
          // created in the same statement is not the scope's either.
          await missing(
            () =>
              a.workspace.update({
                where: { id: 2 },
                data: {
                  Tasks: { create: { data: [{ number: 9, title: 'x' }] } },
                },
              }),
            'nested create under B',
          );
          guard = '';
          try {
            await a.workspace.create({
              data: {
                name: 'new',
                Tasks: { create: { data: [{ number: 9, title: 'x' }] } },
              },
            });
          } catch (error) {
            guard = (error as Error).message;
          }
          assertContains(
            guard,
            "workspace.create: task.workspaceId is not the scope's tenant",
          );
          guard = '';
          try {
            await a.task.createMany({
              data: [{ number: 9, title: 'x', workspaceId: 2 }],
            });
          } catch (error) {
            guard = (error as Error).message;
          }
          assertContains(guard, 'task.createMany');
          const nines =
            await admin`select count(*)::int as n from tasks where number = 9`;
          assert(nines[0].n === 0, 'nothing written');
          // An equal value is a row copied within the tenant: accepted.
          await a.task.create({
            data: { number: 9, title: 'copy', workspaceId: 1 },
          });
          // A connect looks the target up through the scope.
          const [bLabel] = await b.label.findMany();
          let connect = '';
          try {
            await a.task.update({
              where: { number: 9 },
              data: {
                LabelsViaTaskLabels: {
                  connect: { where: [{ id: bLabel.id }] },
                },
              },
            });
          } catch (error) {
            connect = (error as Error).message;
          }
          assertContains(connect, "another tenant's");
          // One row per tenant: `{}` selects it.
          const theme = await a.setting.update({
            where: {},
            data: { theme: 'dark' },
          });
          assert(theme.workspaceId === 1, 'settings');
          // $unscoped needs the tenant on a selector unique only with it.
          let named = '';
          try {
            await raw.task.update({
              where: { number: 9 },
              data: { title: 'x' },
            });
          } catch (error) {
            named = (error as Error).message;
          }
          assertContains(named, 'is unique only with workspaceId');
          // B283: a reference written as a column is looked up through the
          // scope, as `connect` is — on every verb that writes the column.
          const [aTask] = await a.task.findMany({ where: { number: 1 } });
          const [aComment] = await raw.comment.findMany({
            where: { taskId: aTask.id },
          });
          const [bComment] = await raw.comment.findMany({
            where: { taskId: bTask.id },
          });
          const crossRef = async (
            run: () => Promise<unknown>,
            message: string,
          ) => {
            let refused = '';
            try {
              await run();
            } catch (error) {
              refused = (error as Error).message;
              // Its own reason, to alert on (B322) — but a miss stays a
              // NotFoundError, as a missing row's.
              assert(
                error instanceof NotFoundError ||
                  (error instanceof CosmoError &&
                    error.reason === 'tenant-scope'),
                `reason: ${(error as CosmoError).reason}`,
              );
            }
            assertContains(refused, message);
          };
          await crossRef(
            () => a.comment.create({ data: { body: 'x', taskId: bTask.id } }),
            "comment.create: comment.taskId names another tenant's task — a scoped client writes references into its own tenant only",
          );
          await crossRef(
            () =>
              a.comment.update({
                where: { id: aComment.id },
                data: { taskId: bTask.id },
              }),
            "comment.update: comment.taskId names another tenant's task",
          );
          await crossRef(
            () =>
              a.comment.updateMany({
                where: { id: aComment.id },
                data: { taskId: bTask.id },
              }),
            "comment.updateMany: comment.taskId names another tenant's task",
          );
          await crossRef(
            () =>
              a.taskLabel.create({
                data: { taskId: aTask.id, labelId: bLabel.id },
              }),
            "taskLabel.labelId names another tenant's label",
          );
          await crossRef(
            () =>
              a.taskLabel.createMany({
                data: [{ taskId: aTask.id, labelId: bLabel.id }],
              }),
            "taskLabel.createMany: taskLabel.labelId names another tenant's label",
          );
          await crossRef(
            () =>
              a.comment.upsert({
                where: { id: aComment.id },
                update: { taskId: bTask.id },
                create: { body: 'x', taskId: bTask.id },
              }),
            "comment.taskId names another tenant's task",
          );
          const crossed = await admin`
            select count(*)::int as n from comments c join tasks t on t.id = c.task_id
            where t.workspace_id = 2 and c.body <> 'b says'`;
          assert(crossed[0].n === 0, 'no reference crossed');
          assert(
            (await admin`select task_id from comments where id = ${aComment.id}`)[
              0
            ]
              .task_id === aTask.id,
            'the comment kept its task',
          );
          // The scope's own row passes; a missing one is the foreign key's.
          const own = await a.comment.create({
            data: { body: 'own', taskId: aTask.id },
          });
          let missingKey = '';
          try {
            await a.comment.create({ data: { body: 'x', taskId: 999_999 } });
          } catch (error) {
            missingKey = (error as Error).constructor.name;
          }
          assert(
            missingKey === 'ForeignKeyError',
            `missing: ${missingKey}`,
          );
          await raw.comment.delete({ where: { id: own.id } });
          // B289: a nested to-one update that misses another tenant's row
          // says so, as every scoped miss does.
          await crossRef(
            () =>
              a.comment.update({
                where: { id: bComment.id },
                data: { Task: { title: 'x' } },
              }),
            "matched no row (missing, soft-deleted, or another tenant's)",
          );
          // B284: the tenant root's writes are the scope's own row; its
          // reads stay open.
          await missing(
            () =>
              a.workspace.update({ where: { id: 2 }, data: { name: 'pwned' } }),
            'root update',
          );
          await missing(
            () => a.workspace.delete({ where: { id: 2 } }),
            'root delete',
          );
          assert(
            (await a.workspace.updateMany({
              where: {},
              data: { name: 'one' },
            })) === 1,
            'root updateMany: the scope only',
          );
          assert(
            (await a.workspace.createMany({
              data: [{ id: 2, name: 'pwned' }],
              onConflict: { target: ['id'], update: ['name'] },
            })) === 0,
            'root conflict update: skipped',
          );
          assert(
            (await a.workspace.deleteMany({ where: { id: 2 } })) === 0,
            'root deleteMany',
          );
          const names = await admin`select name from workspaces order by id`;
          assertSame(
            names.map((row: Loose) => row.name),
            ['one', 'two'],
            'B untouched',
          );
          assert((await a.workspace.findMany()).length === 2, 'reads open');
          const renamed = await a.workspace.update({
            where: { id: 1 },
            data: { name: 'one' },
          });
          assert(renamed.name === 'one', 'its own row');
          // A create addresses no row: allowed (the user's decision).
          const third = await a.workspace.create({ data: { name: 'three' } });
          await raw.workspace.delete({ where: { id: third.id } });
          // Streams claim inside the scope.
          const streamed = [];
          for await (
            const row of a.task.updateMany({
              where: {},
              data: { title: 'streamed' },
              stream: true,
            })
          ) streamed.push(row);
          assert(
            streamed.length === 3 &&
              streamed.every((row: Loose) => row.workspaceId === 1),
            `streamed ${streamed.length}`,
          );
          const created = [];
          for await (
            const row of b.task.createMany({
              data: [{ number: 20, title: 's' }, { number: 21, title: 't' }],
              stream: true,
            })
          ) created.push(row);
          assert(
            created.every((row: Loose) => row.workspaceId === 2),
            'createMany stream',
          );
        });

        await t.step(
          'transactions, $primary and the statement cache',
          async () => {
            // The rows the writes step left, per tenant, counted beside cosmo.
            const rows = await admin`
              select workspace_id as w, count(*)::int as n from tasks
              where deleted_at is null group by workspace_id`;
            const of = (w: number) =>
              rows.find((row: Loose) => row.w === w)?.n ?? 0;
            const [inA, inB] = [of(1), of(2)];
            await db.$transaction(async (tx: Loose) => {
              let message = '';
              try {
                tx.task.findMany();
              } catch (error) {
                message = (error as Error).message;
              }
              assertContains(message, 'tenant-scoped');
              assert(
                (await tx.$scope({ workspaceId: 2 }).task.count()) === inB,
                'tx scope',
              );
              assert(
                (await tx.$unscoped.task.count()) === inA + inB,
                'tx unscoped',
              );
            });
            const manual = await db.$transaction();
            assert(
              (await manual.$scope({ workspaceId: 1 }).task.count()) === inA,
              'manual',
            );
            await manual.$rollback();
            await a.$transaction(async (tx: Loose) => {
              assert((await tx.task.count()) === inA, 'scoped tx');
            });
            const batch = await db.$transaction([
              a.task.count(),
              b.task.count(),
            ]);
            assertSame(batch, [inA, inB], 'batch');
            assert((await a.$primary.task.count()) === inA, '$primary');
            await raw.$transaction(async (tx: Loose) => {
              assert((await tx.task.count()) === inA + inB, '$unscoped tx');
            });
            // One statement text for every tenant. (A number's marker keeps
            // 0, 1 and the negatives apart, so tenant 1 holds an entry of
            // its own: compare two others.)
            const cache = cacheOf(db)!;
            await b.task.findMany({ where: { title: 'probe' } });
            const before = cache.stats.compiles;
            await db.$scope({ workspaceId: 3 }).task.findMany({
              where: { title: 'probe' },
            });
            assert(
              cache.stats.compiles === before,
              'tenants share the compile',
            );
            let refused = '';
            try {
              db.$scope({ workspaceId: '1' });
            } catch (error) {
              refused = (error as Error).message;
            }
            assertContains(
              refused,
              '$scope takes { workspaceId: <value> } — workspaceId is a whole number',
            );
            let reserved = '';
            try {
              a.task.findMany({ $scope: 'unscoped' } as Loose);
            } catch (error) {
              reserved = (error as Error).message;
            }
            assertContains(reserved, '$scope');
          },
        );

        await t.step(
          'live queries: a write in one tenant never marks another',
          async () => {
            await db.$ready();
            const liveA = watch(a.task.findMany({ subscribe: true }));
            const liveB = watch(b.task.findMany({ subscribe: true }));
            await liveA.next(0, 'A initial');
            await liveB.next(0, 'B initial');
            await untilStreaming(admin);
            const marks = () => db.$metrics().live.marks as number;
            const before = marks();
            await b.task.create({ data: { number: 30, title: 'b30' } });
            await liveB.next(1, 'B refresh');
            await sleep(300);
            assert(
              liveA.count() === 1,
              `A refreshed on B's insert (${liveA.count()})`,
            );
            assert(marks() - before >= 1, 'B was marked');
            // A patch cannot re-scope a live query.
            liveA.sub.patch({ $scope: 'unscoped', where: { title: 'b30' } });
            await liveA.next(1, 'A patched');
            assert(
              liveA.events.filter((e) => e.type === 'data').at(-1)!.args[0]
                .data.length === 0,
              'the patched query is still A',
            );
            liveA.sub.destroy();
            liveB.sub.destroy();
            // The read cache keys each tenant apart and evicts by footprint.
            const first = await a.label.findMany();
            const second = await b.label.findMany();
            assert(first[0].name !== second[0].name, 'cache keys per tenant');
          },
        );

        await t.step(
          'subscription-setup provisions the tenant-key identity from tenantKey',
          async () => {
            const setup = await cli(['subscription-setup']);
            assert(setup.code === 0, `setup: ${setup.err}`);
            const [identity] = await admin`
            select relreplident from pg_class where relname = 'tasks'`;
            assert(
              identity.relreplident === 'i',
              'tasks has an index identity',
            );
          },
        );
      } finally {
        await db.$disconnect();
        await sql.end();
      }
    } finally {
      await admin.end();
      rmSync(dir, { recursive: true });
    }
  });
});
