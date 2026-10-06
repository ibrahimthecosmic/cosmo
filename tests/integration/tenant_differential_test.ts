// The randomized tenant-isolation differential (B327, from the eighteenth
// assessment round's `probe/round18/s2/rand.ts`). Seeded random writes go
// through `db.$scope({ workspaceId: T })` with ids drawn from every tenant,
// so cross-tenant attempts are frequent, over nine tables covering every
// relation kind, one composite tenant key and two untagged tables. There is
// no reference model: each call is checked against invariants that hold
// whatever the call meant —
//   I1 no row of another tenant changed (nor another tenant's root row);
//   I2 every reference stays inside its tenant;
//   I3 a call that threw changed nothing, and threw a cosmo error;
//   R  every tagged row a scoped read returns is T's, its roots equal an
//      unscoped read filtered by T, and `_count` / `aggregate` / `groupBy`
//      count T's rows only;
//   L  each tenant's live query equals a fresh scoped read.
// A run routing 30% of the calls through `$unscoped` must break them: the
// harness sees a leak when there is one.
//
// CI runs seeds 1–4 at 200 calls and one live seed at 150.
// `COSMO_TENANT_SEEDS=<from>-<to>` and `COSMO_TENANT_OPS=<n>` widen a local
// run; round 18 held across 20 seeds × 400 calls and 8 × 300 with live.
// deno-lint-ignore-file no-explicit-any
import { test } from '../runtime.ts';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import postgres, { type Sql } from 'postgres';
import { createClient } from '../../src/mod.ts';
import { assertSame } from './asserts.ts';
import {
  assert,
  importSourceFor,
  makeProjectDir,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';

const FIXTURE = `
create table workspaces (id int primary key, name text not null);
create table users (id int primary key, email text not null unique, name text not null default '');
create table members (
  workspace_id int not null references workspaces(id),
  user_id int not null references users(id),
  role text not null default 'member',
  primary key (workspace_id, user_id)
);
create table projects (
  id int primary key,
  workspace_id int not null references workspaces(id),
  name text not null,
  unique (workspace_id, name),
  unique (workspace_id, id)
);
create table tasks (
  id int primary key,
  workspace_id int not null references workspaces(id),
  project_id int references projects(id) on delete set null,
  parent_id int references tasks(id) on delete set null,
  assignee_id int references users(id) on delete set null,
  number int not null,
  title text not null,
  points int not null default 0,
  unique (workspace_id, number),
  unique (workspace_id, id)
);
create table task_details (
  task_id int primary key references tasks(id) on delete cascade,
  workspace_id int not null references workspaces(id),
  notes text not null default ''
);
create table labels (
  id int primary key,
  workspace_id int not null references workspaces(id),
  name text not null,
  unique (workspace_id, name)
);
create table task_labels (
  workspace_id int not null references workspaces(id),
  task_id int not null references tasks(id) on delete cascade,
  label_id int not null references labels(id) on delete cascade,
  primary key (task_id, label_id)
);
-- A composite tenant key: the database itself refuses a cross-tenant link.
create table comments (
  id int primary key,
  workspace_id int not null,
  task_id int not null,
  author_id int references users(id) on delete set null,
  body text not null,
  foreign key (workspace_id, task_id) references tasks (workspace_id, id) on delete cascade
);
`;

const TABLES: Record<string, string> = {
  workspaces: 'id',
  users: 'id',
  members: 'workspace_id, user_id',
  projects: 'id',
  tasks: 'id',
  task_details: 'task_id',
  labels: 'id',
  task_labels: 'task_id, label_id',
  comments: 'id',
};
const TAGGED = Object.keys(TABLES).filter((t) =>
  t !== 'workspaces' && t !== 'users'
);

const SEED_SQL = `
insert into workspaces values (1,'w1'),(2,'w2'),(3,'w3');
insert into users (id, email) values (1,'u1'),(2,'u2'),(3,'u3'),(4,'u4');
insert into members values (1,1,'admin'),(1,2,'member'),(2,2,'admin'),(2,3,'member'),(3,4,'admin');
insert into projects select 10*w+i, w, 'p'||i from generate_series(1,3) w, generate_series(1,2) i;
insert into tasks (id, workspace_id, project_id, parent_id, assignee_id, number, title, points)
  select 100*w+i, w, 10*w+1+(i%2), case when i>1 then 100*w+1 end,
         case when i%3=0 then null else (i%4)+1 end, i, 't'||w||'-'||i, i
  from generate_series(1,3) w, generate_series(1,5) i order by 1;
insert into task_details select 100*w+i, w, 'n'||i from generate_series(1,3) w, generate_series(1,5,2) i;
insert into labels select 1000+10*w+i, w, 'l'||i from generate_series(1,3) w, generate_series(1,2) i;
insert into task_labels select w, 100*w+i, 1000+10*w+1+(i%2) from generate_series(1,3) w, generate_series(1,4) i;
insert into comments select 500*w+i, w, 100*w+i, (i%4)+1, 'c'||i from generate_series(1,3) w, generate_series(1,5) i;
`;

type Snap = Record<string, any[]>;
const J = (x: unknown) => JSON.stringify(x);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function snap(sql: Sql): Promise<Snap> {
  const out: Snap = {};
  for (const [t, k] of Object.entries(TABLES)) {
    out[t] = [...await sql.unsafe(`select * from ${t} order by ${k}`)];
  }
  return out;
}

function otherTenants(sn: Snap, T: number): string {
  const parts = TAGGED.map((t) => J(sn[t].filter((r) => r.workspace_id !== T)));
  parts.push(J(sn.workspaces.filter((r) => r.id !== T)));
  return parts.join('\n');
}

function refsBroken(sn: Snap): string[] {
  const ws = (t: string, id: number) =>
    sn[t].find((r) => r.id === id)?.workspace_id;
  const bad: string[] = [];
  for (const r of sn.tasks) {
    if (
      r.project_id != null && ws('projects', r.project_id) !== r.workspace_id
    ) {
      bad.push(`task ${r.id}@${r.workspace_id} → project ${r.project_id}`);
    }
    if (r.parent_id != null && ws('tasks', r.parent_id) !== r.workspace_id) {
      bad.push(`task ${r.id}@${r.workspace_id} → parent ${r.parent_id}`);
    }
  }
  for (const r of sn.task_details) {
    if (ws('tasks', r.task_id) !== r.workspace_id) {
      bad.push(`task_detail ${r.task_id}@${r.workspace_id}`);
    }
  }
  for (const r of sn.task_labels) {
    if (
      ws('tasks', r.task_id) !== r.workspace_id ||
      ws('labels', r.label_id) !== r.workspace_id
    ) {
      bad.push(`task_label (${r.task_id},${r.label_id})@${r.workspace_id}`);
    }
  }
  return bad;
}

/** Every tagged row in a result tree that is not T's. Relations are the
 * capitalized keys; an untagged row has no `workspaceId`. */
function tenantRowsIn(x: any, T: number, path: string, out: string[]) {
  if (Array.isArray(x)) {
    x.forEach((y, i) => tenantRowsIn(y, T, `${path}[${i}]`, out));
  } else if (x && typeof x === 'object' && !(x instanceof Date)) {
    if ('workspaceId' in x && x.workspaceId !== T) {
      out.push(`${path}.workspaceId=${x.workspaceId}`);
    }
    for (const [k, v] of Object.entries(x)) {
      if (k[0] === k[0].toUpperCase()) tenantRowsIn(v, T, `${path}.${k}`, out);
    }
  }
}

const READ_INCLUDE = {
  Comments: true,
  Project: { include: { Tasks: true } },
  Parent: true,
  TasksViaParent: true,
  TaskDetail: true,
  TaskLabels: { include: { Label: { include: { TaskLabels: true } } } },
  Assignee: { include: { Tasks: true, Comments: true, Members: true } },
  _count: { select: { Comments: true, TasksViaParent: true } },
};

const LIVE_QUERY = {
  include: {
    Comments: { orderBy: { id: 'asc' } },
    TaskLabels: { orderBy: { labelId: 'asc' } },
  },
  orderBy: { id: 'asc' },
} as const;

interface Run {
  live: boolean;
  /** Route this share of the calls through `$unscoped`: the harness's own
   * check that it sees a leak. */
  fault: number;
}

/** One seeded run: the problems it found, empty when isolation held. */
async function isolation(
  db: any,
  sql: Sql,
  admin: Sql,
  seed: number,
  ops: number,
  run: Run,
): Promise<string[]> {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(rnd() * n);
  const chance = (p: number) => rnd() < p;
  const pick = <T>(xs: readonly T[]): T =>
    xs.length ? xs[int(xs.length)] : (9999 as T);

  await sql.unsafe(`truncate ${Object.keys(TABLES).join(', ')} cascade`);
  await sql.unsafe(SEED_SQL);
  let cur = await snap(sql);
  let nextId = 5000;
  let nextNum = 100;
  const fresh = () => nextId++;
  const num = () => nextNum++;
  let tenant = 1;

  const ids = (t: string) => {
    const own = cur[t].filter((r) =>
      r.workspace_id === tenant || t === 'users'
    );
    const rows = own.length && chance(0.75) ? own : cur[t];
    return rows.map((r) => r.id as number);
  };
  const anyTask = () => chance(0.05) ? 9999 : pick(ids('tasks'));
  const anyProject = () => pick(ids('projects'));
  const anyLabel = () => pick(ids('labels'));
  const anyUser = () => pick(ids('users'));
  const anyComment = () => pick(ids('comments'));
  const anyWs = () => pick([1, 2, 3, 4]);
  const taskNum = (T: number) =>
    chance(0.7)
      ? pick(
        cur.tasks.filter((r) => r.workspace_id === T).map((r) => r.number)
          .concat([1]),
      )
      : pick(cur.tasks.map((r) => r.number));

  const taskCreateData = (T: number, depth = 0): any => {
    const d: any = { id: fresh(), number: num(), title: `n${nextId}` };
    if (chance(0.3)) d.points = int(10);
    const proj = int(4);
    if (proj === 1) d.projectId = anyProject();
    else if (proj === 2) {
      d.Project = { connect: { where: { id: anyProject() } } };
    } else if (proj === 3) {
      d.Project = { create: { id: fresh(), name: `pn${nextId}` } };
    }
    const par = int(4);
    if (par === 1) d.parentId = anyTask();
    else if (par === 2) d.Parent = { connect: { where: { id: anyTask() } } };
    else if (par === 3 && depth === 0) {
      d.Parent = { create: taskCreateData(T, 1) };
    }
    if (chance(0.3)) d.assigneeId = anyUser();
    if (chance(0.3)) {
      d.Comments = { create: { data: [{ id: fresh(), body: 'x' }] } };
    } else if (chance(0.15)) {
      d.Comments = { connect: { where: [{ id: anyComment() }] } };
    }
    if (chance(0.3)) d.TaskDetail = { create: { notes: 'd' } };
    if (chance(0.3)) {
      d.TaskLabels = {
        create: {
          data: [
            chance(0.5)
              ? { labelId: anyLabel() }
              : { Label: { connect: { where: { id: anyLabel() } } } },
          ],
        },
      };
    }
    if (chance(0.1)) d.workspaceId = anyWs();
    if (chance(0.1)) {
      d.TasksViaParent = {
        create: { data: [{ id: fresh(), number: num(), title: 'child' }] },
      };
    }
    return d;
  };

  const taskUpdateData = (): any => {
    const d: any = {};
    if (chance(0.5)) d.title = `u${int(1000)}`;
    if (chance(0.3)) d.points = { increment: 1 };
    const proj = int(6);
    if (proj === 1) d.projectId = anyProject();
    else if (proj === 2) {
      d.Project = { connect: { where: { id: anyProject() } } };
    } else if (proj === 3) d.projectId = null;
    else if (proj === 4) d.Project = { name: `pr${int(1000)}` };
    const par = int(5);
    if (par === 1) d.parentId = anyTask();
    else if (par === 2) d.Parent = { connect: { where: { id: anyTask() } } };
    else if (par === 3) d.parentId = null;
    const c = int(8);
    if (c === 1) {
      d.Comments = { create: { data: [{ id: fresh(), body: 'y' }] } };
    } else if (c === 2) {
      d.Comments = {
        update: { where: { id: anyComment() }, data: { body: 'upd' } },
      };
    } else if (c === 3) d.Comments = { delete: { id: anyComment() } };
    else if (c === 4) {
      d.Comments = { connect: { where: [{ id: anyComment() }] } };
    } else if (c === 5) d.Comments = { set: [{ id: anyComment() }] };
    else if (c === 6) d.Comments = { disconnect: { body: 'x' } };
    const td = int(5);
    if (td === 1) d.TaskDetail = { create: { notes: 'c' } };
    else if (td === 2) d.TaskDetail = { update: { notes: 'u' } };
    else if (td === 3) {
      d.TaskDetail = { connect: { where: { taskId: anyTask() } } };
    }
    const tl = int(6);
    if (tl === 1) {
      d.TaskLabels = {
        create: {
          data: [{ labelId: anyLabel() }],
          skipDuplicates: chance(0.5),
        },
      };
    } else if (tl === 2) d.TaskLabels = { delete: { labelId: anyLabel() } };
    else if (tl === 3) {
      d.TaskLabels = { set: [{ taskId: anyTask(), labelId: anyLabel() }] };
    } else if (tl === 4) {
      d.TaskLabels = { update: { where: {}, data: { labelId: anyLabel() } } };
    }
    if (chance(0.05)) d.workspaceId = anyWs();
    if (Object.keys(d).length === 0) d.title = 'z';
    return d;
  };

  const taskWhere = (T: number): any => {
    const w = int(9);
    if (w === 0) return {};
    if (w === 1) return { points: { gt: int(5) } };
    if (w === 2) return { Project: { name: pick(['p1', 'p2']) } };
    if (w === 3) return { Comments: { some: { body: { startsWith: 'c' } } } };
    if (w === 4) return { TaskLabels: { none: {} } };
    if (w === 5) return { Parent: { number: 1 } };
    if (w === 6) return { Assignee: { email: pick(['u1', 'u2', 'u3']) } };
    if (w === 7) return { id: { in: [anyTask(), anyTask(), anyTask()] } };
    return { OR: [{ number: taskNum(T) }, { TasksViaParent: { some: {} } }] };
  };

  type Op = { name: string; T: number; run: (c: any) => Promise<unknown> };
  const genOp = (): Op => {
    const T = pick([1, 2, 3]);
    tenant = T;
    const mk = (name: string, run: (c: any) => Promise<unknown>): Op => ({
      name,
      T,
      run,
    });
    switch (int(24)) {
      case 0:
      case 1: {
        const data = taskCreateData(T);
        return mk(
          `task.create ${J(data)}`,
          (c) =>
            c.task.create({
              data,
              include: { Comments: true, TaskLabels: true },
            }),
        );
      }
      case 2:
      case 3:
      case 4: {
        const where = chance(0.7) ? { id: anyTask() } : { number: taskNum(T) };
        const data = taskUpdateData();
        return mk(
          `task.update ${J(where)} ${J(data)}`,
          (c) =>
            c.task.update({
              where,
              data,
              include: { Project: true, Parent: true },
            }),
        );
      }
      case 5: {
        const where = chance(0.5) ? { id: anyTask() } : { number: taskNum(T) };
        const create = taskCreateData(T, 1);
        const update = taskUpdateData();
        return mk(
          `task.upsert ${J(where)} ${J({ create, update })}`,
          (c) => c.task.upsert({ where, create, update }),
        );
      }
      case 6: {
        const where = chance(0.7) ? { id: anyTask() } : { number: taskNum(T) };
        return mk(`task.delete ${J(where)}`, (c) => c.task.delete({ where }));
      }
      case 7: {
        const where = taskWhere(T);
        const data: any = chance(0.5)
          ? { points: { increment: 1 } }
          : { projectId: anyProject() };
        return mk(
          `task.updateMany ${J(where)} ${J(data)}`,
          (c) => c.task.updateMany({ where, data }),
        );
      }
      case 8: {
        const where = taskWhere(T);
        return mk(
          `task.deleteMany ${J(where)}`,
          (c) => c.task.deleteMany({ where }),
        );
      }
      case 9:
      case 10: {
        const data = Array.from({ length: 1 + int(3) }, () => {
          const d: any = {
            id: chance(0.3) ? anyTask() : fresh(),
            number: chance(0.4) ? taskNum(T) : num(),
            title: `m${int(100)}`,
          };
          if (chance(0.4)) d.projectId = anyProject();
          if (chance(0.3)) d.parentId = anyTask();
          if (chance(0.1)) d.workspaceId = anyWs();
          return d;
        });
        const mode = int(3);
        const opts: any = { data };
        if (mode === 1) opts.skipDuplicates = true;
        if (mode === 2) {
          opts.onConflict = {
            target: chance(0.5) ? ['workspaceId', 'number'] : 'id',
            update: chance(0.5) ? 'all' : ['title'],
          };
        }
        return mk(
          `task.createMany ${J(opts)}`,
          (c) => c.task.createMany(opts),
        );
      }
      case 11:
      case 12: {
        const d: any = { id: fresh(), body: 'b' };
        const m = int(3);
        if (m === 0) d.taskId = anyTask();
        else if (m === 1) d.Task = { connect: { where: { id: anyTask() } } };
        else d.Task = { create: taskCreateData(T, 1) };
        if (chance(0.3)) d.authorId = anyUser();
        if (chance(0.1)) d.workspaceId = anyWs();
        return mk(
          `comment.create ${J(d)}`,
          (c) => c.comment.create({ data: d }),
        );
      }
      case 13: {
        const where = { id: anyComment() };
        const data: any = chance(0.5)
          ? { body: 'e' }
          : chance(0.5)
          ? { taskId: anyTask() }
          : { Task: { connect: { where: { id: anyTask() } } } };
        return mk(
          `comment.update ${J(where)} ${J(data)}`,
          (c) => c.comment.update({ where, data }),
        );
      }
      case 14: {
        const d: any = chance(0.5)
          ? { taskId: anyTask(), labelId: anyLabel() }
          : {
            Task: { connect: { where: { id: anyTask() } } },
            Label: { connect: { where: { id: anyLabel() } } },
          };
        return mk(
          `taskLabel.create ${J(d)}`,
          (c) => c.taskLabel.create({ data: d }),
        );
      }
      case 15: {
        const where = { taskId: anyTask(), labelId: anyLabel() };
        return mk(
          `taskLabel.delete ${J(where)}`,
          (c) => c.taskLabel.delete({ where }),
        );
      }
      case 16: {
        const d: any = { id: fresh(), name: `L${nextId}` };
        if (chance(0.4)) {
          d.TaskLabels = { create: { data: [{ taskId: anyTask() }] } };
        }
        return mk(`label.create ${J(d)}`, (c) => c.label.create({ data: d }));
      }
      case 17: {
        const where = { id: anyProject() };
        const data: any = chance(0.5)
          ? { name: `P${int(1000)}` }
          : { Tasks: { connect: { where: [{ id: anyTask() }] } } };
        return mk(
          `project.update ${J(where)} ${J(data)}`,
          (c) => c.project.update({ where, data }),
        );
      }
      case 18: {
        const where = { id: anyProject() };
        return mk(
          `project.delete ${J(where)}`,
          (c) => c.project.delete({ where }),
        );
      }
      case 19: {
        const where = { id: anyWs() };
        const data: any = chance(0.6) ? { name: `W${int(100)}` } : {
          Tasks: {
            create: {
              data: [{ id: fresh(), number: num(), title: 'via-ws' }],
            },
          },
        };
        return mk(
          `workspace.update ${J(where)} ${J(data)}`,
          (c) => c.workspace.update({ where, data }),
        );
      }
      case 20: {
        const d: any = { taskId: anyTask(), notes: 'n' };
        return mk(
          `taskDetail.create ${J(d)}`,
          (c) => c.taskDetail.create({ data: d }),
        );
      }
      case 21: {
        const where = { userId: anyUser() };
        const data = { role: pick(['admin', 'member']) };
        return mk(
          `member.update ${J(where)} ${J(data)}`,
          (c) => c.member.update({ where, data }),
        );
      }
      case 22: {
        const where = { id: anyUser() };
        const data: any = chance(0.5)
          ? { Tasks: { connect: { where: [{ id: anyTask() }] } } }
          : {
            Comments: {
              create: {
                data: [{ id: fresh(), body: 'via-user', taskId: anyTask() }],
              },
            },
          };
        return mk(
          `user.update ${J(where)} ${J(data)}`,
          (c) => c.user.update({ where, data }),
        );
      }
      default: {
        const where = taskWhere(T);
        return mk(
          `task.updateMany(title) ${J(where)}`,
          (c) => c.task.updateMany({ where, data: { title: 'um' } }),
        );
      }
    }
  };

  const checkReads = async (T: number, problems: string[]) => {
    const sc = db.$scope({ workspaceId: T });
    const where = taskWhere(T);
    const rows = await sc.task.findMany({
      where,
      include: READ_INCLUDE,
      orderBy: { id: 'asc' },
    });
    const leaks: string[] = [];
    tenantRowsIn(rows, T, 'task', leaks);
    if (leaks.length) {
      problems.push(`READ LEAK T=${T} ${J(where)}: ${leaks.slice(0, 5)}`);
    }
    // A relation filter through an untagged hop (Assignee) reaches every
    // tenant's rows unscoped: not comparable.
    if (!J(where).includes('Assignee')) {
      const ref = await db.$unscoped.task.findMany({
        where: { AND: [where, { workspaceId: T }] },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      const a = J(rows.map((r: any) => r.id));
      const b = J(ref.map((r: any) => r.id));
      if (a !== b) {
        problems.push(`READ ROOTS T=${T} ${J(where)}: ${a} vs unscoped ${b}`);
      }
    }
    for (const r of rows) {
      const n = cur.comments.filter((c) =>
        c.task_id === r.id && c.workspace_id === T
      ).length;
      if (r._count.Comments !== n) {
        problems.push(
          `COUNT T=${T} task ${r.id}: ${r._count.Comments} vs ${n}`,
        );
      }
    }
    const roots = await sc.workspace.findMany({
      include: {
        Tasks: true,
        Labels: true,
        Members: { include: { User: { include: { Tasks: true } } } },
      },
    });
    const l2: string[] = [];
    tenantRowsIn(roots, T, 'workspace', l2);
    if (l2.length) {
      problems.push(`READ LEAK workspace T=${T}: ${l2.slice(0, 5)}`);
    }
    const users = await sc.user.findMany({
      include: {
        Tasks: { include: { Comments: true } },
        Comments: true,
        Members: true,
        WorkspacesViaMembers: { include: { Tasks: true } },
      },
    });
    const l3: string[] = [];
    tenantRowsIn(users, T, 'user', l3);
    if (l3.length) problems.push(`READ LEAK user T=${T}: ${l3.slice(0, 5)}`);
    const agg = await sc.task.aggregate({
      _count: true,
      _sum: { points: true },
    });
    const mine = cur.tasks.filter((t) => t.workspace_id === T);
    const sum = mine.reduce((a, t) => a + t.points, 0);
    if (agg._count !== mine.length || (agg._sum.points ?? 0) !== sum) {
      problems.push(`AGG T=${T}: ${J(agg)} vs ${mine.length} / ${sum}`);
    }
    const groups = await sc.task.groupBy({
      by: ['projectId'],
      _count: true,
      orderBy: { projectId: 'asc' },
    });
    const total = groups.reduce((a: number, g: any) => a + g._count, 0);
    if (total !== mine.length) {
      problems.push(`GROUPBY T=${T}: ${total} vs ${mine.length}`);
    }
  };

  const subs = new Map<number, any>();
  const liveCheck = async (problems: string[], label: string) => {
    for (const [T, sub] of subs) {
      const want = J(
        await db.$scope({ workspaceId: T }).task.findMany(LIVE_QUERY),
      );
      const deadline = Date.now() + 5000;
      let got = J(sub.current?.data);
      while (got !== want && Date.now() < deadline) {
        await sleep(50);
        got = J(sub.current?.data);
      }
      if (got !== want) {
        problems.push(
          `LIVE T=${T} after ${label}: ${got.slice(0, 300)}\n  fresh ${
            want.slice(0, 300)
          }`,
        );
      }
    }
  };

  const problems: string[] = [];
  try {
    if (run.live) {
      await db.$ready();
      for (const T of [1, 2, 3]) {
        const sub = db.$scope({ workspaceId: T }).task.findMany({
          ...LIVE_QUERY,
          subscribe: true,
        });
        sub.on('error', (e: Error) => problems.push(`LIVE ERROR T=${T}: ${e}`));
        subs.set(T, sub);
        await sub.latest();
      }
      await untilStreaming(admin);
    }
    for (let i = 0; i < ops; i++) {
      const op = genOp();
      const before = cur;
      let threw: any;
      let result: any;
      const client = run.fault > 0 && chance(run.fault)
        ? db.$unscoped
        : db.$scope({ workspaceId: op.T });
      try {
        result = await op.run(client);
      } catch (error) {
        threw = error;
      }
      cur = await snap(sql);
      const here = `seed ${seed} #${i} T=${op.T} ${op.name.slice(0, 400)}`;
      if (threw !== undefined) {
        if (J(before) !== J(cur)) {
          problems.push(`I3 a failed call changed state: ${here}`);
        }
        const name = threw?.constructor?.name ?? '';
        if (
          !name.endsWith('Error') || ['TypeError', 'Error', 'PostgresError']
            .includes(name)
        ) {
          problems.push(`I3 raw ${name}: ${here}\n  ${threw?.message}`);
        }
      } else {
        if (otherTenants(before, op.T) !== otherTenants(cur, op.T)) {
          problems.push(`I1 another tenant changed: ${here}`);
        }
        const leaks: string[] = [];
        tenantRowsIn(result, op.T, 'result', leaks);
        // A user is untagged: its relations reach every tenant's rows.
        if (leaks.length && !op.name.startsWith('user.')) {
          problems.push(`RESULT LEAK ${here}: ${leaks.slice(0, 4)}`);
        }
      }
      const was = refsBroken(before);
      const broken = refsBroken(cur).filter((b) => !was.includes(b));
      if (broken.length) problems.push(`I2 ${here}: ${broken.join('; ')}`);
      if (i % 10 === 9) {
        await checkReads(pick([1, 2, 3]), problems);
        if (run.live) await liveCheck(problems, here);
      }
    }
  } finally {
    for (const sub of subs.values()) sub.destroy();
  }
  return problems;
}

/** `<from>-<to>`, or one seed. */
function seedRange(spec: string): [number, number] {
  const match = /^(\d+)(?:-(\d+))?$/.exec(spec.trim());
  if (match === null) {
    throw new Error(
      `COSMO_TENANT_SEEDS is <from>-<to> or one seed, got ${spec}`,
    );
  }
  return [Number(match[1]), Number(match[2] ?? match[1])];
}

test('tenant isolation: randomized writes through a scope (B327)', async (t) => {
  await withDatabase('tenant_differential', FIXTURE, async (url) => {
    const dir = makeProjectDir();
    writeFileSync(
      join(dir, 'cosmo.json'),
      JSON.stringify({
        url,
        models: { base: 'models.base.ts', entry: 'models.ts' },
        metadata: 'cosmo.metadata.ts',
        import: importSourceFor(dir),
        publication: 'cosmo_iso',
        tenantKey: 'workspace_id',
      }),
    );
    const sql = postgres(url, { max: 2, onnotice: () => {} });
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    let db: any;
    try {
      for (const args of [['pull'], ['generate'], ['subscription-setup']]) {
        const done = await runCli(args, { cwd: dir });
        assert(done.code === 0, `${args[0]}: ${done.err}`);
      }
      const { metadata } = await import(
        `file://${join(dir, 'cosmo.metadata.ts')}`
      );
      db = createClient({
        connection: url,
        metadata,
        subscribe: { throttle: 20 },
      } as any);
      const [from, to] = seedRange(process.env.COSMO_TENANT_SEEDS ?? '1-4');
      const ops = Number(process.env.COSMO_TENANT_OPS ?? 200);

      await t.step(`seeds ${from}–${to} × ${ops} calls hold`, async () => {
        const problems: string[] = [];
        for (let seed = from; seed <= to; seed++) {
          problems.push(
            ...await isolation(db, sql, admin, seed, ops, {
              live: false,
              fault: 0,
            }),
          );
        }
        assertSame(problems, [], 'isolation held');
      });

      await t.step('with each tenant live: one seed × 150 calls', async () => {
        const problems = await isolation(db, sql, admin, 101, 150, {
          live: true,
          fault: 0,
        });
        assertSame(problems, [], 'isolation and live held');
      });

      await t.step(
        'the harness sees a leak: 30% through $unscoped breaks it',
        async () => {
          const problems = await isolation(db, sql, admin, 1, 200, {
            live: false,
            fault: 0.3,
          });
          assert(problems.length > 0, 'the fault run found nothing');
        },
      );
    } finally {
      await db?.$disconnect();
      await sql.end();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
