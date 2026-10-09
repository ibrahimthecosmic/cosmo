// Tenant scopes (specs/tenant-scopes.md, B260): the compile side. Every
// scope a statement reaches over a tagged model carries the scope's
// equality — the value a parameter at the reserved `['$scope', prop]` path —
// the root client's compile refuses one by name, and `$unscoped` compiles
// none. Writes stamp the column, guard any other value it gets, and refuse
// the payloads that would move a row between tenants.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx,
  render,
  schemaFor,
  sql,
} from './util.ts';
import { TENANT_METADATA } from './tenant_fixture.ts';
import type { Ctx } from '../../src/client/context.ts';
import {
  compileCount,
  compileFindMany,
  compileFindOne,
  compileRaw,
} from '../../src/client/compile.ts';
import { compileAggregate, compileGroupBy } from '../../src/client/agg.ts';
import {
  compileCreate,
  compileCreateMany,
  compileDelete,
  compileRestore,
  compileUpdate,
  compileUpdateMany,
  compileUpsert,
} from '../../src/client/mutate.ts';
import { extractLiveEquality } from '../../src/client/footprint.ts';
import { ctxFor } from '../../src/client/execute.ts';
import {
  refuseOnRoot,
  scopeValue,
  tenantColumn,
} from '../../src/client/tenancy.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';
import { createClient } from '../../src/client/mod.ts';

const schema = schemaFor(TENANT_METADATA);
const model = (key: string) => schema.models[key];
const scoped = (): Ctx =>
  ctx({ schema, tenant: { prop: 'workspaceId', value: 7 } });
const unscoped = (): Ctx => ctx({ schema, tenant: 'unscoped' });
const root = (): Ctx => ctx({ schema });
const text = (fragment: unknown) =>
  render((fragment as { statement?: unknown }).statement as never ?? fragment)
    .text;

const TASK_COLUMNS =
  `"t0"."id" as "id", "t0"."workspace_id" as "workspaceId", "t0"."number" as "number", "t0"."title" as "title", "t0"."deleted_at"::text as "deletedAt"`;

test('tenant: a scoped read ANDs the tenant beside soft delete', () => {
  const read = compileFindMany(scoped(), model('task'), {
    where: { title: 'x' },
  });
  assertSql(
    read.statement,
    `select ${TASK_COLUMNS} from "public"."tasks" as "t0" where "t0"."deleted_at" is null and "t0"."workspace_id" = $1::integer and "t0"."title" = $2`,
    [7, 'x'],
    'root read',
  );
  // withDeleted lifts soft delete only.
  assertSql(
    compileFindMany(scoped(), model('task'), { withDeleted: true })
      .statement,
    `select ${TASK_COLUMNS} from "public"."tasks" as "t0" where "t0"."workspace_id" = $1::integer`,
    [7],
    'withDeleted',
  );
  // An untagged model reads unfiltered under a scope.
  assertSql(
    compileFindOne(scoped(), model('workspace'), {}).statement,
    `select "t0"."id" as "id", "t0"."name" as "name" from "public"."workspaces" as "t0" limit 1`,
    [],
    'untagged root',
  );
});

test('tenant: every reach of a tagged model is scoped', () => {
  const include = text(
    compileFindMany(scoped(), model('workspace'), {
      include: { Tasks: true },
    }),
  );
  assert(
    include.includes(
      `where "t0"."id" = "t1"."workspace_id" and "t1"."deleted_at" is null and "t1"."workspace_id" = $6::integer`,
    ),
    `include: ${include}`,
  );
  // A through hop: the join rows and the targets are both one tenant's.
  const through = text(
    compileFindMany(scoped(), model('task'), {
      include: { LabelsViaTaskLabels: true },
    }),
  );
  assert(
    through.includes(
      `where "t0"."id" = "t2"."task_id" and "t2"."workspace_id" = $4::integer and "t1"."workspace_id" = $5::integer`,
    ),
    `through: ${through}`,
  );
  const filter = text(
    compileFindMany(scoped(), model('workspace'), {
      where: { Tasks: { some: { title: 'x' } } },
    }),
  );
  assert(
    filter.includes(`"t1"."workspace_id" = $1::integer and "t1"."title"`),
    `relation filter: ${filter}`,
  );
  const counted = text(
    compileFindMany(scoped(), model('workspace'), {
      select: { id: true, _count: { select: { Tasks: true } } },
    }),
  );
  assert(
    counted.includes(`"t1"."workspace_id" = $1::integer) as "c2"`),
    `_count: ${counted}`,
  );
  for (
    const [label, statement] of [
      ['count', compileCount(scoped(), model('task'), {})],
      [
        'aggregate',
        compileAggregate(scoped(), model('task'), { _count: true }).statement,
      ],
      [
        'groupBy',
        compileGroupBy(scoped(), model('task'), {
          by: ['title'],
          _count: true,
        }).statement,
      ],
    ] as const
  ) {
    assert(
      text(statement).includes(
        `where "t0"."deleted_at" is null and "t0"."workspace_id" = $1::integer`,
      ),
      `${label}: ${text(statement)}`,
    );
  }
  // The cursor's anchor is scoped: another tenant's row is no anchor.
  const cursor = render(
    compileFindMany(scoped(), model('task'), {
      cursor: { id: 3 },
      take: 2,
      orderBy: { id: 'asc' },
    }).statement,
  );
  assert(
    cursor.text.includes(
      `(select "t1"."id" from "public"."tasks" as "t1" where "t1"."id" = $2 and "t1"."workspace_id" = $3::integer limit 1)`,
    ),
    `cursor: ${cursor.text}`,
  );
  // The anchor's existence is scoped too (B397).
  assert(
    cursor.text.includes(
      `exists (select 1 from "public"."tasks" as "t2" where "t2"."id" = $4 and "t2"."workspace_id" = $5::integer limit 1)`,
    ),
    `cursor exists: ${cursor.text}`,
  );
  assertEq(cursor.params, [7, 3, 7, 3, 7, 2], 'cursor parameters');
  // $raw's rows are scoped like its composed `where`; soft delete is not
  // applied to a raw source.
  assertSql(
    compileRaw(scoped(), model('task'), sql`select * from tasks`, {})
      .statement,
    `select ${TASK_COLUMNS} from (select * from tasks) as "t0" where "t0"."workspace_id" = $1::integer`,
    [7],
    '$raw',
  );
});

test('tenant: the root client refuses a tagged model; $unscoped filters none', () => {
  assertThrowsMessage(
    () => compileFindMany(root(), model('task'), {}),
    "task is tenant-scoped (workspace_id): the root client does not reach it — use db.$scope({ workspaceId }) for one tenant's rows, or db.$unscoped for every tenant's",
    'root read',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(root(), model('workspace'), {
        include: { Tasks: true },
      }),
    'this statement on workspace reaches it on the root client',
    'root include',
  );
  // An untagged model alone is the root client's.
  compileFindMany(root(), model('workspace'), {});
  assertSql(
    compileCount(unscoped(), model('task'), {}),
    `select count(*) as n from "public"."tasks" as "t0" where "t0"."deleted_at" is null`,
    [],
    '$unscoped',
  );
});

test('tenant: a create is stamped, and any other value it gets is guarded', () => {
  const stamped = render(
    compileCreate(scoped(), model('task'), {
      data: { number: 1, title: 'a' },
    }).statement,
  );
  assert(
    stamped.text.startsWith(
      `with "w0" as (insert into "public"."tasks" ("number", "title", "workspace_id") select $1::integer, $2::text, $3::integer returning *)`,
    ),
    `stamped: ${stamped.text}`,
  );
  assertEq(stamped.params, [1, 'a', 7, 7], 'stamped parameters');
  // The caller's own value: compared in the statement, which raises on a
  // differing one before anything is written.
  const guarded = text(
    compileCreate(scoped(), model('task'), {
      data: { number: 1, title: 'a', workspaceId: 7 },
    }),
  );
  assert(
    guarded.includes(
      `where (case when $4::integer = $5::integer then true else ((select 'cosmo:tenant:task.workspaceId'::text)::int)::boolean end) returning *`,
    ),
    `guarded: ${guarded}`,
  );
  // A parent's key: a nested create under a workspace guards it too.
  const nested = text(
    compileUpdate(scoped(), model('workspace'), {
      where: { id: 2 },
      data: { Tasks: { create: { data: [{ number: 7, title: 'n' }] } } },
    }),
  );
  assert(
    nested.includes(`(case when p0."id" = `) &&
      nested.includes(`'cosmo:tenant:task.workspaceId'`),
    `parent key: ${nested}`,
  );
  // $unscoped stamps nothing: the row names its tenant, or is refused.
  assertThrowsMessage(
    () =>
      compileCreate(unscoped(), model('task'), {
        data: { number: 1, title: 'a' },
      }),
    'task create on $unscoped needs data.workspaceId — $unscoped stamps no tenant',
    '$unscoped create',
  );
  assert(
    !text(
      compileCreate(unscoped(), model('task'), {
        data: { number: 1, title: 'a', workspaceId: 9 },
      }),
    ).includes('cosmo:tenant'),
    '$unscoped writes the value it is given',
  );
});

test('tenant: createMany stamps each batch, guards a given value, and scopes a conflict', () => {
  const batch = render(
    compileCreateMany(scoped(), model('task'), {
      data: [{ number: 1, title: 'a' }, { number: 2, title: 'b' }],
    }).statement,
  );
  assertEq(
    batch.text,
    `with "w0" as (insert into "public"."tasks" ("number", "title", "workspace_id") select u."c0"::integer, u."c1"::text, $1::integer from unnest($2::text[], $3::text[]) as u("c0", "c1") returning *) select (select count(*) from "w0") as n`,
    'batch',
  );
  const given = text(
    compileCreateMany(scoped(), model('task'), {
      data: [{ number: 1, title: 'a', workspaceId: 7 }],
    }),
  );
  assert(
    given.includes(
      `as u("c0", "c1", "c2") where (case when u."c2"::integer = $4::integer then true`,
    ),
    `given: ${given}`,
  );
  const upsert = text(
    compileCreateMany(scoped(), model('task'), {
      data: [{ number: 1, title: 'a' }],
      onConflict: { target: ['workspaceId', 'number'], update: ['title'] },
    }),
  );
  assert(
    upsert.includes(
      `do update set "title" = excluded."title" where "__t"."deleted_at" is null and "__t"."workspace_id" = $4::integer returning *`,
    ),
    `onConflict: ${upsert}`,
  );
  // An untagged model's conflict keeps no WHERE beyond its own.
  assert(
    !text(
      compileCreateMany(scoped(), model('workspace'), {
        data: [{ id: 1, name: 'a' }],
        onConflict: { target: ['id'], update: ['name'] },
      }),
    ).includes(' where '),
    'untagged conflict',
  );
  assertThrowsMessage(
    () =>
      compileCreateMany(unscoped(), model('task'), {
        data: [{ number: 1, title: 'a' }],
      }),
    'task create on $unscoped needs data[0].workspaceId',
    '$unscoped batch',
  );
  // $unscoped with the column given: plain.
  assert(
    !text(
      compileCreateMany(unscoped(), model('task'), {
        data: [{ number: 1, title: 'a', workspaceId: 9 }],
      }),
    ).includes('cosmo:tenant'),
    '$unscoped batch with the column',
  );
});

test('tenant: rows never move between tenants through a payload', () => {
  assertThrowsMessage(
    () =>
      compileUpdate(scoped(), model('task'), {
        where: { id: 1 },
        data: { workspaceId: 9 },
      }),
    'task update: data.workspaceId is the tenant column — rows never move between tenants through cosmo',
    'tenant column',
  );
  assertThrowsMessage(
    () =>
      compileUpdateMany(unscoped(), model('task'), {
        data: { workspaceId: 9 },
      }),
    'is the tenant column',
    '$unscoped too',
  );
  assertThrowsMessage(
    () =>
      compileUpdate(scoped(), model('task'), {
        where: { id: 1 },
        data: { Workspace: { connect: { where: { id: 9 } } } },
      }),
    'task update: data.Workspace.connect re-points workspaceId, the tenant column',
    'belongsTo connect',
  );
  for (
    const [op, value] of [
      ['connect', { where: [{ id: 1 }] }],
      ['set', [{ id: 1 }]],
      ['disconnect', { id: 1 }],
    ] as const
  ) {
    assertThrowsMessage(
      () =>
        compileUpdate(scoped(), model('workspace'), {
          where: { id: 1 },
          data: { Tasks: { [op]: value } },
        }),
      `workspace update: data.Tasks.${op} re-points task.workspaceId, the tenant column`,
      `hasMany ${op}`,
    );
  }
  // A to-one's own fields, and a link through another key, stay writable.
  compileUpdate(scoped(), model('task'), {
    where: { id: 1 },
    data: { Workspace: { name: 'renamed' } },
  });
  compileUpdate(scoped(), model('task'), {
    where: { id: 1 },
    data: { Comments: { connect: { where: [{ id: 1 }] } } },
  });
});

test("tenant: a link through a tagged join table selects the scope's links", () => {
  // `set` and `disconnect` pick the parent's join rows; another tenant's
  // link is no link, so the selection and the delete both carry the scope.
  for (
    const op of [{ set: [{ id: 2 }] }, { disconnect: { id: 2 } }] as const
  ) {
    const sql = text(
      compileUpdate(scoped(), model('task'), {
        where: { id: 1 },
        data: { LabelsViaTaskLabels: op },
      }),
    );
    for (const alias of ['t3', 'u6']) {
      assert(
        sql.includes(`"${alias}"."workspace_id" = $`),
        `${Object.keys(op)[0]}: ${alias} is scoped in ${sql}`,
      );
    }
  }
});

test('tenant: a selector the scope completes, and $unscoped naming the tenant', () => {
  // `{ number }` is unique through (workspace_id, number) inside a scope.
  const update = text(
    compileUpdate(scoped(), model('task'), {
      where: { number: 1 },
      data: { title: 'b' },
    }),
  );
  assert(
    update.includes(
      `where "t0"."number" = $1 and "t0"."deleted_at" is null and "t0"."workspace_id" = $2::integer`,
    ),
    `completed: ${update}`,
  );
  assertThrowsMessage(
    () =>
      compileUpdate(unscoped(), model('task'), {
        where: { number: 1 },
        data: { title: 'b' },
      }),
    'task: where is unique only with workspaceId, and $unscoped has no tenant to supply it — name workspaceId',
    '$unscoped selector',
  );
  compileUpdate(unscoped(), model('task'), {
    where: { number: 1, workspaceId: 7 },
    data: { title: 'b' },
  });
  compileDelete(unscoped(), model('task'), { where: { id: 1 } });
  // One row per tenant: `{}` selects it inside a scope, and only there.
  assert(
    text(
      compileUpdate(scoped(), model('setting'), {
        where: {},
        data: { theme: 'x' },
      }),
    ).includes(`where true and "t0"."workspace_id" = $1::integer`),
    'settings {}',
  );
  assertThrowsMessage(
    () =>
      compileUpdate(unscoped(), model('setting'), {
        where: {},
        data: { theme: 'x' },
      }),
    'setting: where is unique only with workspaceId, and $unscoped has no tenant to supply it',
    '$unscoped {}',
  );
  // A lost race on the completed unique names the tenant column too.
  const upsert = compileUpsert(scoped(), model('task'), {
    where: { number: 1 },
    update: { title: 'b' },
    create: { number: 1, title: 'b' },
  });
  assertEq(
    upsert.races,
    [{ model: 'task', props: ['number', 'workspaceId'], certain: false }],
    'upsert race',
  );
  assertEq(
    compileUpsert(scoped(), model('task'), {
      where: { id: 1 },
      update: { title: 'b' },
      create: { number: 1, title: 'b' },
    }).races[0].props,
    ['id'],
    'a key unique on its own',
  );
  // Restore addresses deleted rows of the scope only.
  assert(
    text(compileRestore(scoped(), model('task'), { where: { id: 1 } }))
      .includes(
        `"t0"."deleted_at" is not null and "t0"."workspace_id" = $2::integer`,
      ),
    'restore',
  );
});

test('tenant: the live footprint pins the tenant on every tagged table', () => {
  const equality = extractLiveEquality(schema, model('workspace'), {
    include: { Tasks: { include: { LabelsViaTaskLabels: true } } },
    $scope: { workspaceId: 7 },
  });
  assertEq(
    equality.get('public.tasks'),
    [
      { column: 'workspace_id', keys: new Set(['7']) },
    ],
    'tasks',
  );
  assertEq(
    equality.get('public.task_labels'),
    [{ column: 'workspace_id', keys: new Set(['7']) }],
    'join rows',
  );
  assertEq(
    equality.get('public.labels'),
    [{ column: 'workspace_id', keys: new Set(['7']) }],
    'labels',
  );
  assertEq(equality.get('public.workspaces'), null, 'untagged root');
  const root = extractLiveEquality(schema, model('task'), {
    where: { title: 'x' },
    $scope: { workspaceId: 7 },
  });
  assertEq(
    root.get('public.tasks'),
    [
      { column: 'title', keys: new Set(['x']) },
      { column: 'workspace_id', keys: new Set(['7']) },
    ],
    'root',
  );
  // $unscoped and the root client pin nothing.
  assertEq(
    extractLiveEquality(schema, model('task'), { $scope: 'unscoped' }).get(
      'public.tasks',
    ),
    null,
    'unscoped',
  );
});

test('tenant: a tenant column with no equality key pins nothing', () => {
  // A nondeterministic collation's `=` is no equality of any text form, so
  // the scope adds no level-3 key: the footprint stays a superset.
  const metadata = structuredClone(TENANT_METADATA) as CosmoMetadata;
  metadata.models.task.columns.workspaceId.nondeterministic = true;
  const loose = schemaFor(metadata);
  const equality = extractLiveEquality(loose, loose.models.task, {
    where: { title: 'x' },
    $scope: { workspaceId: 7 },
  });
  assertEq(
    equality.get('public.tasks'),
    [{ column: 'title', keys: new Set(['x']) }],
    'the title alone',
  );
});

test("tenant: the context reads the query's reserved $scope member", () => {
  const core = {
    sql,
    schema,
    defaultLang: undefined,
    counters: undefined,
    warn: () => {},
  } as never;
  assertEq(ctxFor(core, {}).tenant, undefined, 'root');
  assertEq(
    ctxFor(core, { $scope: 'unscoped' }).tenant,
    'unscoped',
    'unscoped',
  );
  assertEq(
    ctxFor(core, { $scope: { workspaceId: 7 } }).tenant,
    { prop: 'workspaceId', value: 7 },
    'scoped',
  );
});

test('tenant: $scope takes one value of the tenant column', () => {
  assertEq(scopeValue(schema, { workspaceId: 7 }), {
    prop: 'workspaceId',
    value: 7,
  }, 'a value');
  for (
    const [arg, message] of [
      [null, 'got null'],
      [[7], 'got an array'],
      [{ orgId: 7 }, '`orgId` is not the tenant column'],
      [
        { workspaceId: null },
        'a scope is one tenant: workspaceId cannot be null',
      ],
      [{}, 'a scope is one tenant: workspaceId cannot be undefined'],
      [{ workspaceId: [7, 9] }, 'one value per scope'],
      [{ workspaceId: '7' }, 'workspaceId is a whole number, got "7"'],
      [{ workspaceId: 1.5 }, 'workspaceId is a whole number, got 1.5'],
      // B289: the column's own range, not Postgres' 22003 at the first query.
      [
        { workspaceId: 2 ** 31 },
        'workspaceId is a whole number within integer (-2147483648 to 2147483647), got 2147483648',
      ],
      // B289: an inherited key is not the caller's — own keys only.
      [
        Object.create({ workspaceId: 2 }),
        'a scope is one tenant: workspaceId cannot be undefined',
      ],
    ] as const
  ) {
    assertThrowsMessage(
      () => scopeValue(schema, arg),
      `$scope takes { workspaceId: <value> } — ${message}`,
      JSON.stringify(arg),
    );
  }
  assertEq(tenantColumn(schemaFor())?.prop, undefined, 'no tenancy');
});

/** The fixture with `member` the one tagged model, its tenant column of
 * `decode` / `pgType`. */
function memberKeyed(
  decode: string,
  pgType: string,
  enums: Record<string, unknown>,
): CosmoMetadata {
  const models: Record<string, unknown> = {};
  for (const [key, meta] of Object.entries(TENANT_METADATA.models)) {
    const { tenant: _, ...rest } = meta;
    models[key] = rest;
  }
  const member = TENANT_METADATA.models.member;
  models.member = {
    ...member,
    columns: {
      ...member.columns,
      workspaceId: { ...member.columns.workspaceId, decode, pgType },
    },
  };
  return { ...TENANT_METADATA, enums, models } as unknown as CosmoMetadata;
}

test('tenant: $scope checks every carrier the tenant column can have', () => {
  const carriers: [string, string, unknown, unknown, string][] = [
    ['bigint', 'bigint', 7n, 'x', 'a bigint (or a safe integer number)'],
    [
      'bigint',
      'bigint',
      2n ** 63n - 1n,
      2n ** 63n,
      'within bigint (-9223372036854775808 to 9223372036854775807)',
    ],
    ['number', 'smallint', -32768, 32768, 'within smallint'],
    ['number', 'real', 2 ** 40, 0.5, 'a whole number'],
    ['boolean', 'boolean', true, 1, 'true or false'],
    ['date', 'date', new Date(0), new Date(NaN), 'a valid Date'],
    ['bytes', 'bytea', new Uint8Array(1), 'x', 'a Uint8Array'],
    ['uuid', 'uuid', 'a', 7, 'a string'],
    ['enum:tier', 'tier', 'gold', 'tin', 'is not a member of tier (gold)'],
  ];
  for (const [decode, pgType, good, bad, message] of carriers) {
    const typed = schemaFor(
      memberKeyed(decode, pgType, {
        tier: {
          kind: 'enum',
          pgName: 'tier',
          schema: 'public',
          members: ['gold'],
        },
      }),
    );
    scopeValue(typed, { workspaceId: good });
    assertThrowsMessage(
      () => scopeValue(typed, { workspaceId: bad }),
      message,
      decode,
    );
  }
  // A domain's carrier is its base type's: text-carried.
  const domain = schemaFor(
    memberKeyed('enum:slug', 'slug', {
      slug: {
        kind: 'domain',
        pgName: 'slug',
        schema: 'public',
        baseType: 'text',
      },
    }),
  );
  scopeValue(domain, { workspaceId: 'anything' });
});

test("tenant: the root client's member for a tagged model says what to use", () => {
  const client: Record<string, unknown> = {};
  refuseOnRoot(client, model('task'));
  assertThrowsMessage(
    () => client.task,
    "task is tenant-scoped (workspace_id): the root client does not reach it — use db.$scope({ workspaceId }) for one tenant's rows",
    'getter',
  );
  assert(!Object.keys(client).includes('task'), 'not enumerable');
});

/** The fixture plus `pin`, a tagged model with every reference shape B283's
 * guard reads: a key composite with the tenant column, a composite key one
 * create may leave half unwritten, a key into an untagged model, and a
 * polymorphic one whose arms are tagged and untagged. */
function pinned(): ReturnType<typeof schemaFor> {
  const column = (name: string, nullable = true, pgType = 'integer') => ({
    column: name,
    pgType,
    decode: pgType === 'text' ? 'string' : 'number',
    nullable,
    auto: false,
    generated: false,
  });
  const meta = structuredClone(TENANT_METADATA) as unknown as {
    models: Record<string, unknown>;
  };
  meta.models.pin = {
    table: 'pins',
    schema: 'public',
    kind: 'table',
    columns: {
      id: { ...column('id', false), auto: true },
      workspaceId: column('workspace_id', false),
      taskId: column('task_id'),
      taskNumber: column('task_number'),
      auditId: column('audit_id'),
      targetType: column('target_type', true, 'text'),
      targetId: column('target_id'),
    },
    primaryKey: ['id'],
    uniques: {},
    tenant: 'workspaceId',
    relations: {
      Task: {
        kind: 'belongsTo',
        target: 'task',
        pairs: [['workspaceId', 'workspaceId'], ['taskId', 'id']],
      },
      Numbered: {
        kind: 'belongsTo',
        target: 'task',
        pairs: [['taskId', 'id'], ['taskNumber', 'number']],
      },
      Audit: { kind: 'belongsTo', target: 'audit', pairs: [['auditId', 'id']] },
      Target: {
        kind: 'belongsTo',
        target: 'task',
        pairs: [['targetId', 'id']],
        discriminator: {
          column: 'targetType',
          map: { task: 'task', audit: 'audit' },
        },
      },
    },
    replicaIdentity: 'default',
  };
  return schemaFor(meta as unknown as CosmoMetadata);
}

test('tenant: a reference written as a column is guarded per relation (B283)', () => {
  const pins = pinned();
  const pin = pins.models.pin;
  const inScope = () =>
    ctx({ schema: pins, tenant: { prop: 'workspaceId', value: 7 } });
  const guards = (statement: string) =>
    [...statement.matchAll(/'cosmo:tenant-ref:([^']*)'/g)].map((m) => m[1]);
  const data = { taskId: 5, auditId: 1, targetType: 'task', targetId: 3 };
  // Task (its tenant pair read off the stamp) and the polymorphic arm into a
  // tagged model; not the half-written composite, not the untagged targets.
  const created = text(compileCreate(inScope(), pin, { data }));
  assertEq(guards(created), ['pin.taskId:task', 'pin.targetId:task'], 'create');
  // The arm's guard holds only for rows the discriminator sends to it.
  const arm = created.slice(created.lastIndexOf('not exists'));
  assert(
    /\$\d+::text = \$\d+ and/.test(arm),
    `the arm compares its discriminator: ${arm}`,
  );
  // The batch path reads the same values out of its arrays.
  assertEq(
    guards(text(compileCreateMany(inScope(), pin, { data: [data, data] }))),
    ['pin.taskId:task', 'pin.targetId:task'],
    'createMany',
  );
  // An update that moves only the discriminator re-points the reference: the
  // id is the row's own.
  assertEq(
    guards(
      text(
        compileUpdate(inScope(), pin, {
          where: { id: 1 },
          data: { targetType: 'task' },
        }),
      ),
    ),
    ['pin.targetId:task'],
    'update by discriminator',
  );
  // Nothing outside a scope.
  assertEq(
    guards(
      text(
        compileCreate(ctx({ schema: pins, tenant: 'unscoped' }), pin, {
          data: { ...data, workspaceId: 7 },
        }),
      ),
    ),
    [],
    '$unscoped',
  );
});

test('tenant: the derived clients carry the members their types name, with replicas too', () => {
  // A unit client never connects: the members are wiring, read off the
  // object. `$unscoped` is a view like a scope (B321) — its lifecycle
  // members were the root's, and `db.$unscoped.$disconnect()` ended the
  // app's pool. With replicas, `$primary` was a bare model client: no
  // `$scope` on the root's, no `$transaction` on a scope's.
  const url = 'postgres://unit:unit@127.0.0.1:1/unit';
  for (
    const connection of [url, { primary: url, replicas: [url] }] as const
  ) {
    const db = createClient({
      connection,
      metadata: TENANT_METADATA as unknown as CosmoMetadata,
    }) as unknown as Record<string, Record<string, unknown>>;
    const label = typeof connection === 'string' ? 'pool' : 'replicas';
    const lifecycle = [
      '$disconnect',
      '$metrics',
      '$cache',
      '$ready',
      '$verify',
    ];
    for (const member of lifecycle) {
      assert(member in db, `${label}: root ${member}`);
    }
    const flavors = {
      unscoped: db.$unscoped,
      scoped: (db.$scope as unknown as (v: unknown) => Record<string, unknown>)(
        {
          workspaceId: 7,
        },
      ),
    };
    for (const [name, client] of Object.entries(flavors)) {
      for (const member of [...lifecycle, '$scope', '$unscoped']) {
        assert(!(member in client), `${label}: ${name}.${member}`);
      }
      const primary = client.$primary as Record<string, unknown>;
      for (const view of [client, primary]) {
        assert(
          typeof view.$transaction === 'function',
          `${label}: ${name} $transaction`,
        );
        assert(
          typeof (view.task as Record<string, unknown>).findMany ===
            'function',
          `${label}: ${name} task`,
        );
      }
    }
    const primary = db.$primary as Record<string, unknown>;
    assert(typeof primary.$scope === 'function', `${label}: $primary.$scope`);
    assert(primary.$unscoped !== undefined, `${label}: $primary.$unscoped`);
  }
});
