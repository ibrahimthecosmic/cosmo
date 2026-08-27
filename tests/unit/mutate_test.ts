// Mutation-compiler unit suite: pins the CTE-chain SQL each verb produces
// (src/client/mutate.ts) — insert chains, ctid-targeted updates/deletes,
// soft-delete routing, connect checks, upsert's guarded create branch, and
// the i18n translation statements.
import { assertEq, assertSql, ctx, model } from './util.ts';
import {
  compileCreate,
  compileCreateMany,
  compileDelete,
  compileDeleteMany,
  compileDeleteTranslation,
  compileRestore,
  compileTranslations,
  compileUpdate,
  compileUpdateMany,
  compileUpsert,
} from '../../src/client/mutate.ts';

// The singular read-back tail: `__found` + a left-joined projection, so the
// statement always returns exactly one row.
const TAG_READBACK = (source: string, alias: string) =>
  `select exists (select 1 from (${source}) as f) as __found, q.* from (select 1) as __one ` +
  `left join (select "${alias}"."id" as "id", "${alias}"."label" as "label" from (${source}) as "${alias}") as q on true`;

const POST_COLUMNS =
  '"id", "author_id", "title", "views", "published", "deleted_at"';
const POST_READBACK = (source: string, alias: string) =>
  `select exists (select 1 from (${source}) as f) as __found, q.* from (select 1) as __one ` +
  `left join (select "${alias}"."id" as "id", "${alias}"."author_id" as "authorId", ` +
  `"${alias}"."title" as "title", "${alias}"."views" as "views", ` +
  `"${alias}"."published" as "published", "${alias}"."deleted_at" as "deletedAt" ` +
  `from (${source}) as "${alias}") as q on true`;

// Bulk verbs snapshot the target rows by (tableoid, ctid) first, then write
// through that set.
const POST_SNAPSHOT = (where: string) =>
  `with "w1" as (select "t0".tableoid as __toid, "t0".ctid as __tid, "t0".* ` +
  `from "public"."posts" as "t0" where ${where})`;

Deno.test('mutate: create is one insert CTE plus the read-back', () => {
  const compiled = compileCreate(ctx(), model('tag'), {
    data: { label: 'news' },
  });
  assertSql(
    compiled.statement,
    'with "w0" as (insert into "public"."tags" ("label") select $1::text returning *) ' +
      TAG_READBACK('select * from "w0"', 't1'),
    ['news'],
    'create',
  );
  assertEq(compiled.checks, [], 'no checks');
  assertEq(compiled.plan !== undefined, true, 'read-back plan present');
});

Deno.test('mutate: nested hasMany create chains the child insert onto the root CTE', () => {
  assertSql(
    compileCreate(ctx(), model('user'), {
      data: {
        email: 'a@x.com',
        name: 'Ada',
        posts: {
          create: { data: [{ title: 'p1', views: 1n, published: true }] },
        },
      },
    }).statement,
    'with "w0" as (insert into "public"."users" ("email", "name") select $1::text, $2::text returning *), ' +
      '"w1" as (insert into "public"."posts" ("title", "views", "published", "author_id") ' +
      'select $3::text, $4::bigint, $5::boolean, p0."id" from "w0" as p0 returning *) ' +
      'select exists (select 1 from (select * from "w0") as f) as __found, q.* from (select 1) as __one ' +
      'left join (select "t2"."id" as "id", "t2"."email" as "email", "t2"."name" as "name", ' +
      '"t2"."age" as "age", "t2"."active" as "active", "t2"."role" as "role", "t2"."tags" as "tags", ' +
      '"t2"."profile" as "profile", "t2"."created_at" as "createdAt" from (select * from "w0") as "t2") as q on true',
    ['a@x.com', 'Ada', 'p1', 1n, true],
    'nested create',
  );
});

Deno.test('mutate: belongsTo connect resolves the target and registers a count check', () => {
  const compiled = compileCreate(ctx(), model('post'), {
    data: {
      title: 'p',
      views: 1n,
      published: false,
      author: { connect: { where: { id: 7 } } },
    },
  });
  assertSql(
    compiled.statement,
    'with "w1" as (select "t0".* from "public"."users" as "t0" where "t0"."id" = $1), ' +
      '"w2" as (insert into "public"."posts" ("title", "views", "published", "author_id") ' +
      'select $2::text, $3::bigint, $4::boolean, (select "id" from "w1") ' +
      'where exists (select 1 from "w1") returning *) ' +
      'select exists (select 1 from (select * from "w2") as f) as __found, ' +
      '(select count(*) from "w1") as "__chk0", q.* from (select 1) as __one ' +
      'left join (select "t3"."id" as "id", "t3"."author_id" as "authorId", "t3"."title" as "title", ' +
      '"t3"."views" as "views", "t3"."published" as "published", "t3"."deleted_at" as "deletedAt" ' +
      'from (select * from "w2") as "t3") as q on true',
    [7, 'p', 1n, false],
    'connect',
  );
  assertEq(
    compiled.checks,
    [{ cte: 'w1', expected: 1, label: 'post.author', alias: '__chk0' }],
    'connect check',
  );
});

Deno.test('mutate: update snapshots by ctid, updates through it, reads back', () => {
  assertSql(
    compileUpdate(ctx(), model('user'), {
      where: { id: 1 },
      data: { name: 'Bob' },
    })
      .statement,
    'with "w1" as (select "t0".tableoid as __toid, "t0".ctid as __tid, "t0".* ' +
      'from "public"."users" as "t0" where "t0"."id" = $1), ' +
      '"w3" as (update "public"."users" as "u2" set "name" = $2::text ' +
      'where ("u2".tableoid, "u2".ctid) in (select __toid, __tid from "w1") returning "u2".*) ' +
      'select exists (select 1 from (select "id", "email", "name", "age", "active", "role", ' +
      '"tags", "profile", "created_at" from "w3") as f) as __found, q.* from (select 1) as __one ' +
      'left join (select "t4"."id" as "id", "t4"."email" as "email", "t4"."name" as "name", ' +
      '"t4"."age" as "age", "t4"."active" as "active", "t4"."role" as "role", "t4"."tags" as "tags", ' +
      '"t4"."profile" as "profile", "t4"."created_at" as "createdAt" ' +
      'from (select "id", "email", "name", "age", "active", "role", "tags", "profile", "created_at" ' +
      'from "w3") as "t4") as q on true',
    [1, 'Bob'],
    'update',
  );
});

Deno.test('mutate: updateMany counts the snapshot, not the returning set', () => {
  assertSql(
    compileUpdateMany(ctx(), model('post'), {
      where: { published: false },
      data: { published: true },
    }).statement,
    POST_SNAPSHOT('"t0"."deleted_at" is null and "t0"."published" = $1') +
      ', "w3" as (update "public"."posts" as "u2" set "published" = $2::boolean ' +
      'where ("u2".tableoid, "u2".ctid) in (select __toid, __tid from "w1") returning "u2".*) ' +
      'select (select count(*) from "w1") as n',
    [false, true],
    'updateMany',
  );
});

Deno.test('mutate: delete on a soft-delete model routes to a deleted_at update', () => {
  assertSql(
    compileDelete(ctx(), model('post'), { where: { id: 1 } }).statement,
    POST_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is null') +
      ', "w3" as (update "public"."posts" as "u2" set "deleted_at" = now() ' +
      'where ("u2".tableoid, "u2".ctid) in (select __toid, __tid from "w1") returning "u2".*) ' +
      POST_READBACK(`select ${POST_COLUMNS} from "w3"`, 't4'),
    [1],
    'soft delete',
  );
});

Deno.test('mutate: force delete hard-deletes even with deletedAt tagged', () => {
  assertSql(
    compileDelete(ctx(), model('post'), { where: { id: 1 }, force: true })
      .statement,
    POST_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is null') +
      ', "w3" as (delete from "public"."posts" as "u2" ' +
      'where ("u2".tableoid, "u2".ctid) in (select __toid, __tid from "w1") returning "u2".*) ' +
      POST_READBACK(`select ${POST_COLUMNS} from "w3"`, 't4'),
    [1],
    'force delete',
  );
});

Deno.test('mutate: deleteMany on an untagged model is a hard delete count', () => {
  assertSql(
    compileDeleteMany(ctx(), model('tag'), { where: { label: 'x' } }).statement,
    'with "w1" as (select "t0".tableoid as __toid, "t0".ctid as __tid, "t0".* ' +
      'from "public"."tags" as "t0" where "t0"."label" = $1), ' +
      '"w3" as (delete from "public"."tags" as "u2" ' +
      'where ("u2".tableoid, "u2".ctid) in (select __toid, __tid from "w1") returning "u2".*) ' +
      'select (select count(*) from "w1") as n',
    ['x'],
    'deleteMany hard',
  );
});

Deno.test('mutate: restore targets only-deleted rows and clears deleted_at', () => {
  assertSql(
    compileRestore(ctx(), model('post'), { where: { id: 1 } }).statement,
    POST_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is not null') +
      ', "w3" as (update "public"."posts" as "u2" set "deleted_at" = null ' +
      'where ("u2".tableoid, "u2".ctid) in (select __toid, __tid from "w1") returning "u2".*) ' +
      POST_READBACK(`select ${POST_COLUMNS} from "w3"`, 't4'),
    [1],
    'restore',
  );
});

Deno.test('mutate: upsert unions the update branch with a guarded insert', () => {
  assertSql(
    compileUpsert(ctx(), model('tag'), {
      where: { label: 'news' },
      update: { label: 'news2' },
      create: { label: 'news' },
    }).statement,
    'with "w1" as (select "t0".tableoid as __toid, "t0".ctid as __tid, "t0".* ' +
      'from "public"."tags" as "t0" where "t0"."label" = $1), ' +
      '"w3" as (update "public"."tags" as "u2" set "label" = $2::text ' +
      'where ("u2".tableoid, "u2".ctid) in (select __toid, __tid from "w1") returning "u2".*), ' +
      '"w4" as (insert into "public"."tags" ("label") select $3::text ' +
      'where not exists (select 1 from "w1") returning *) ' +
      TAG_READBACK(
        'select "id", "label" from "w3" union all select "id", "label" from "w4"',
        't5',
      ),
    ['news', 'news2', 'news'],
    'upsert',
  );
});

Deno.test('mutate: createMany sums per-element root counts; skipDuplicates adds ON CONFLICT', () => {
  assertSql(
    compileCreateMany(ctx(), model('tag'), {
      data: [{ label: 'a' }, { label: 'b' }],
      skipDuplicates: true,
    }).statement,
    'with "w0" as (insert into "public"."tags" ("label") select $1::text on conflict do nothing returning *), ' +
      '"w1" as (insert into "public"."tags" ("label") select $2::text on conflict do nothing returning *) ' +
      'select (select count(*) from "w0") + (select count(*) from "w1") as n',
    ['a', 'b'],
    'createMany',
  );
});

Deno.test('mutate: createMany with no rows compiles to a constant zero', () => {
  assertSql(
    compileCreateMany(ctx(), model('tag'), { data: [] }).statement,
    'select 0::int8 as n',
    [],
    'empty createMany',
  );
});

Deno.test('mutate: $translations lists the ordered langs behind the parent lookup', () => {
  assertSql(
    compileTranslations(ctx(), model('article'), { id: 3 }),
    'with p as (select "t0"."id" as k from "public"."articles" as "t0" where "t0"."id" = $1) ' +
      'select coalesce((select array_agg(s."lang" order by s."lang") from "public"."article_i18n" as s ' +
      'where s."article_id" = (select k from p)), \'{}\') as langs',
    [3],
    'translations',
  );
});

Deno.test('mutate: $deleteTranslation guards the last-translation invariant in-statement', () => {
  assertSql(
    compileDeleteTranslation(ctx(), model('article'), { slug: 'a' }, 'de'),
    'with p as (select "t0"."id" as k from "public"."articles" as "t0" where "t0"."slug" = $1), ' +
      'del as (delete from "public"."article_i18n" as s where s."article_id" = (select k from p) ' +
      'and s."lang" = $2 and (select count(*) from "public"."article_i18n" as c ' +
      'where c."article_id" = (select k from p)) > 1 returning s."lang" as lang) ' +
      'select exists (select 1 from p) as parent_found, ' +
      'exists (select 1 from "public"."article_i18n" as e where e."article_id" = (select k from p) ' +
      'and e."lang" = $3) as existed, (select count(*) from del) as deleted, ' +
      'coalesce((select array_agg(r."lang" order by r."lang") from "public"."article_i18n" as r ' +
      'where r."article_id" = (select k from p) and r."lang" not in (select lang from del)), \'{}\') as remaining',
    ['a', 'de', 'de'],
    'deleteTranslation',
  );
});
