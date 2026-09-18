// UpdatedAt / Version unit suite (specs/timestamps-versions.md): the
// cosmo-owned columns on every insert, the bumped SET on every update-kind
// action (update, soft delete, restore, bulk), the `ifVersion` guard with its
// `__present` spine column, upsert's create guard keyed on presence, and the
// runtime rejection of `ifVersion` on a model without a Version column.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx,
  model,
  render,
} from './util.ts';
import {
  compileCreate,
  compileCreateMany,
  compileDelete,
  compileRestore,
  compileUpdate,
  compileUpdateMany,
  compileUpsert,
} from '../../src/client/mutate.ts';
import {
  CosmoError,
  DatabaseError,
  VersionConflictError,
} from '../../src/client/errors.ts';

const MEMO_COLUMNS = '"id", "body", "updated_at", "version", "deleted_at"';
// `matched` is the singular verbs' cardinality count (specs/mutations.md
// "Singular cardinality"); `create` addresses nothing, so it has none.
const MEMO_READBACK = (
  source: string,
  alias: string,
  present?: string,
  matched?: string,
) =>
  `select exists (select 1 from (${source}) as f) as __found, ` +
  (present === undefined
    ? ''
    : `exists (select 1 from "${present}") as __present, `) +
  (matched === undefined
    ? ''
    : `(select count(*) from "${matched}") as __matched, `) +
  `q.* from (select 1) as __one left join (select "${alias}"."id" as "id", ` +
  `"${alias}"."body" as "body", "${alias}"."updated_at" as "updatedAt", ` +
  `"${alias}"."version" as "version", "${alias}"."deleted_at" as "deletedAt" ` +
  `from (${source}) as "${alias}") as q on true`;
const MEMO_SNAPSHOT = (where: string) =>
  `with "w1" as (select "t0".tableoid as __toid, "t0".ctid as __tid, "t0".* ` +
  `from "public"."memos" as "t0" where ${where})`;
const BUMP = '"updated_at" = now(), "version" = "u2"."version" + 1';
const BUMP3 = '"updated_at" = now(), "version" = "u3"."version" + 1';
// The singular verbs address through the cardinality guard (specs/mutations.md
// "Singular cardinality"); the bulk ones write the whole snapshot.
const ADDRESSED_MANY = (alias: string) =>
  `where ("${alias}".tableoid, "${alias}".ctid) in (select __toid, __tid from "w1") returning "${alias}".*`;
const ADDRESSED = (alias: string) =>
  `where ("${alias}".tableoid, "${alias}".ctid) in (select __toid, __tid from "w1") ` +
  `and (select count(*) from "w1") = 1 returning "${alias}".*`;

test('versions: create writes now() and 1 into the owned columns', () => {
  const compiled = compileCreate(ctx(), model('memo'), {
    data: { body: 'hi' },
  });
  assertSql(
    compiled.statement,
    'with "w0" as (insert into "public"."memos" ("body", "updated_at", "version") ' +
      'select $1::text, now(), 1 returning *) ' +
      MEMO_READBACK('select * from "w0"', 't1'),
    ['hi'],
    'create',
  );
  assertSql(
    compileCreateMany(ctx(), model('memo'), {
      data: [{ body: 'a' }, { body: 'b' }],
    })
      .statement,
    'with "w0" as (insert into "public"."memos" ("body", "updated_at", "version") select $1::text, now(), 1 returning *), ' +
      '"w1" as (insert into "public"."memos" ("body", "updated_at", "version") select $2::text, now(), 1 returning *) ' +
      'select (select count(*) from "w0") + (select count(*) from "w1") as n',
    ['a', 'b'],
    'createMany',
  );
});

test("versions: every update-kind action bumps before the caller's SET", () => {
  assertSql(
    compileUpdate(ctx(), model('memo'), {
      where: { id: 1 },
      data: { body: 'x' },
    })
      .statement,
    MEMO_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is null') +
      `, "w3" as (update "public"."memos" as "u2" set ${BUMP}, "body" = $2::text ${
        ADDRESSED('u2')
      }) ` +
      MEMO_READBACK(`select ${MEMO_COLUMNS} from "w3"`, 't4', undefined, 'w1'),
    [1, 'x'],
    'update',
  );
  assertSql(
    compileDelete(ctx(), model('memo'), { where: { id: 1 } }).statement,
    MEMO_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is null') +
      `, "w3" as (update "public"."memos" as "u2" set ${BUMP}, "deleted_at" = now() ${
        ADDRESSED('u2')
      }) ` +
      MEMO_READBACK(`select ${MEMO_COLUMNS} from "w3"`, 't4', undefined, 'w1'),
    [1],
    'soft delete',
  );
  assertSql(
    compileRestore(ctx(), model('memo'), { where: { id: 1 } }).statement,
    MEMO_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is not null') +
      `, "w3" as (update "public"."memos" as "u2" set ${BUMP}, "deleted_at" = null ${
        ADDRESSED('u2')
      }) ` +
      MEMO_READBACK(`select ${MEMO_COLUMNS} from "w3"`, 't4', undefined, 'w1'),
    [1],
    'restore',
  );
  assertSql(
    compileUpdateMany(ctx(), model('memo'), {
      where: { body: 'a' },
      data: { body: 'b' },
    }).statement,
    MEMO_SNAPSHOT('"t0"."deleted_at" is null and "t0"."body" = $1') +
      `, "w3" as (update "public"."memos" as "u2" set ${BUMP}, "body" = $2::text ${
        ADDRESSED_MANY('u2')
      }) ` +
      'select (select count(*) from "w1") as n',
    ['a', 'b'],
    'updateMany',
  );
  // A hard delete has nothing to bump.
  assertSql(
    compileDelete(ctx(), model('memo'), { where: { id: 1 }, force: true })
      .statement,
    MEMO_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is null') +
      `, "w3" as (delete from "public"."memos" as "u2" ${ADDRESSED('u2')}) ` +
      MEMO_READBACK(`select ${MEMO_COLUMNS} from "w3"`, 't4', undefined, 'w1'),
    [1],
    'force delete',
  );
});

test('versions: ifVersion joins the addressing and adds the __present spine column', () => {
  const compiled = compileUpdate(ctx(), model('memo'), {
    where: { id: 1 },
    ifVersion: 3,
    data: { body: 'x' },
  });
  assertSql(
    compiled.statement,
    MEMO_SNAPSHOT(
      '"t0"."id" = $1 and "t0"."deleted_at" is null and "t0"."version" = $2',
    ) +
      ', "w2" as (select 1 from "public"."memos" as "t0" where "t0"."id" = $3 and "t0"."deleted_at" is null)' +
      `, "w4" as (update "public"."memos" as "u3" set ${BUMP3}, "body" = $4::text ${
        ADDRESSED('u3')
      }) ` +
      MEMO_READBACK(`select ${MEMO_COLUMNS} from "w4"`, 't5', 'w2', 'w1'),
    [1, 3, 1, 'x'],
    'update ifVersion',
  );
  // Restore addresses deleted rows: presence follows the same visibility.
  assertSql(
    compileRestore(ctx(), model('memo'), { where: { id: 1 }, ifVersion: 2 })
      .statement,
    MEMO_SNAPSHOT(
      '"t0"."id" = $1 and "t0"."deleted_at" is not null and "t0"."version" = $2',
    ) +
      ', "w2" as (select 1 from "public"."memos" as "t0" where "t0"."id" = $3 and "t0"."deleted_at" is not null)' +
      `, "w4" as (update "public"."memos" as "u3" set ${BUMP3}, "deleted_at" = null ${
        ADDRESSED('u3')
      }) ` +
      MEMO_READBACK(`select ${MEMO_COLUMNS} from "w4"`, 't5', 'w2', 'w1'),
    [1, 2, 1],
    'restore ifVersion',
  );
  assert(
    render(
      compileDelete(ctx(), model('memo'), { where: { id: 1 }, ifVersion: 2 })
        .statement,
    ).text.includes('as __present'),
    'delete ifVersion',
  );
});

test('versions: upsert with ifVersion keys the create guard on presence', () => {
  assertSql(
    compileUpsert(ctx(), model('memo'), {
      where: { id: 1 },
      ifVersion: 1,
      update: { body: 'u' },
      create: { body: 'c' },
    }).statement,
    MEMO_SNAPSHOT(
      '"t0"."id" = $1 and "t0"."deleted_at" is null and "t0"."version" = $2',
    ) +
      ', "w2" as (select 1 from "public"."memos" as "t0" where "t0"."id" = $3 and "t0"."deleted_at" is null)' +
      `, "w4" as (update "public"."memos" as "u3" set ${BUMP3}, "body" = $4::text ${
        ADDRESSED('u3')
      })` +
      ', "w5" as (insert into "public"."memos" ("body", "updated_at", "version") ' +
      'select $5::text, now(), 1 where not exists (select 1 from "w2") returning *) ' +
      MEMO_READBACK(
        `select ${MEMO_COLUMNS} from "w4" union all select ${MEMO_COLUMNS} from "w5"`,
        't6',
        'w2',
        'w1',
      ),
    [1, 1, 1, 'u', 'c'],
    'upsert ifVersion',
  );
});

test('versions: ifVersion on a model without a Version column throws', () => {
  assertThrowsMessage(
    () =>
      compileUpdate(ctx(), model('tag'), {
        where: { id: 1 },
        ifVersion: 1,
        data: { label: 'x' },
      }),
    'tag has no Version column',
    'no version column',
  );
});

test('versions: VersionConflictError carries model, verb and expected', () => {
  const error = new VersionConflictError('post', 'update', 3);
  assert(error instanceof CosmoError, 'CosmoError');
  assert(!(error instanceof DatabaseError), 'not a DatabaseError');
  assertEq(error.name, 'VersionConflictError', 'name');
  assertEq(
    [error.model, error.verb, error.expected],
    ['post', 'update', 3],
    'fields',
  );
  assertEq(
    error.message,
    'cosmo: post.update: expected version 3 but the row has moved on — reload and retry',
    'message',
  );
});
