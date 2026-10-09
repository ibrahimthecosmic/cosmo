// Mutation-compiler unit suite: pins the CTE-chain SQL each verb produces
// (src/client/mutate.ts) — insert chains, ctid-targeted updates/deletes,
// soft-delete routing, connect checks, upsert's guarded create branch, and
// the i18n translation statements.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx,
  METADATA,
  model,
  render,
  schemaFor,
} from './util.ts';
import {
  BATCH_TEXT_BUDGET,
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
  createManyChunks,
  PARAM_CEILING,
  PER_ROW_CHUNK,
  textWeight,
} from '../../src/client/mutate.ts';
import { JsonNull } from '../../src/client/json-null.ts';

// The singular read-back tail: `__found` + a left-joined projection, so the
// statement always returns exactly one row.
// `matched` is the CTE the singular verbs count for their cardinality guard
// (specs/mutations.md "Singular cardinality"); `create` has no `where`, so it
// has no such column.
const MATCHED = (cte?: string) =>
  cte === undefined ? '' : `(select count(*) from "${cte}") as __matched, `;

// A chain of more than one write raises its checks and its not-found inside
// the statement (B121): the root's marker carries `__matched`.
const ROOT = (source: string, matched: string) =>
  `case when not exists (select 1 from (${source}) as f) then (select 'cosmo:check:root:'::text || (select count(*) from "${matched}") || ':' || '')::int end as __root, `;

const TAG_READBACK = (
  source: string,
  alias: string,
  matched?: string,
  raising = false,
) =>
  `select exists (select 1 from (${source}) as f) as __found, ${
    MATCHED(matched)
  }${raising ? ROOT(source, matched!) : ''}q.* from (select 1) as __one ` +
  `left join (select "${alias}"."id" as "id", "${alias}"."label" as "label" from (${source}) as "${alias}") as q on true`;

const POST_COLUMNS =
  '"id", "author_id", "title", "views", "published", "deleted_at"';
const POST_READBACK = (source: string, alias: string, matched?: string) =>
  `select exists (select 1 from (${source}) as f) as __found, ${
    MATCHED(matched)
  }q.* from (select 1) as __one ` +
  `left join (select "${alias}"."id" as "id", "${alias}"."author_id" as "authorId", ` +
  `"${alias}"."title" as "title", "${alias}"."views" as "views", ` +
  `"${alias}"."published" as "published", "${alias}"."deleted_at"::text as "deletedAt" ` +
  `from (${source}) as "${alias}") as q on true`;

// Writes snapshot the target rows first, then address them by primary key
// with the addressing re-applied (B120), so a concurrent update is re-checked
// on the row's new version.
const POST_SNAPSHOT = (where: string) =>
  `with "w1" as (select "t0".* ` +
  `from "public"."posts" as "t0" where ${where})`;

test('mutate: create is one insert CTE plus the read-back', () => {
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

test('mutate: nested hasMany create chains the child insert onto the root CTE', () => {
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
      '"t2"."profile" as "profile", "t2"."created_at"::text as "createdAt" from (select * from "w0") as "t2") as q on true',
    ['a@x.com', 'Ada', 'p1', 1n, true],
    'nested create',
  );
});

test('mutate: belongsTo connect resolves the target and registers a count check', () => {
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
      '"t3"."views" as "views", "t3"."published" as "published", "t3"."deleted_at"::text as "deletedAt" ' +
      'from (select * from "w2") as "t3") as q on true',
    [7, 'p', 1n, false],
    'connect',
  );
  assertEq(
    compiled.checks,
    [{
      kind: 'connect',
      cte: 'w1',
      expected: 1,
      label: 'post.author',
      alias: '__chk0',
    }],
    'connect check',
  );
});

test('mutate: update snapshots, updates by key with the addressing re-applied, reads back', () => {
  assertSql(
    compileUpdate(ctx(), model('user'), {
      where: { id: 1 },
      data: { name: 'Bob' },
    })
      .statement,
    'with "w1" as (select "t0".* ' +
      'from "public"."users" as "t0" where "t0"."id" = $1), ' +
      '"w3" as (update "public"."users" as "u2" set "name" = $2::text ' +
      'where ("u2"."id") in (select "id" from "w1") and (select count(*) from "w1") = 1 and "u2"."id" = $3 returning "u2".*) ' +
      'select exists (select 1 from (select "id", "email", "name", "age", "active", "role", ' +
      '"tags", "profile", "secret", "created_at" from "w3") as f) as __found, ' +
      '(select count(*) from "w1") as __matched, q.* from (select 1) as __one ' +
      'left join (select "t4"."id" as "id", "t4"."email" as "email", "t4"."name" as "name", ' +
      '"t4"."age" as "age", "t4"."active" as "active", "t4"."role" as "role", "t4"."tags" as "tags", ' +
      '"t4"."profile" as "profile", "t4"."created_at"::text as "createdAt" ' +
      'from (select "id", "email", "name", "age", "active", "role", "tags", "profile", "secret", "created_at" ' +
      'from "w3") as "t4") as q on true',
    [1, 'Bob', 1],
    'update',
  );
});

test('mutate: updateMany counts the rows it wrote, not the snapshot', () => {
  assertSql(
    compileUpdateMany(ctx(), model('post'), {
      where: { published: false },
      data: { published: true },
    }).statement,
    POST_SNAPSHOT('"t0"."deleted_at" is null and "t0"."published" = $1') +
      ', "w3" as (update "public"."posts" as "u2" set "published" = $2::boolean ' +
      'where ("u2"."id") in (select "id" from "w1") and "u2"."deleted_at" is null and "u2"."published" = $3 returning "u2".*) ' +
      'select (select count(*) from "w3") as n',
    [false, true, false],
    'updateMany',
  );
});

test('mutate: delete on a soft-delete model routes to a deleted_at update', () => {
  assertSql(
    compileDelete(ctx(), model('post'), { where: { id: 1 } }).statement,
    POST_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is null') +
      ', "w3" as (update "public"."posts" as "u2" set "deleted_at" = coalesce("u2"."deleted_at", now()) ' +
      'where ("u2"."id") in (select "id" from "w1") and (select count(*) from "w1") = 1 and "u2"."id" = $2 and "u2"."deleted_at" is null returning "u2".*) ' +
      POST_READBACK(`select ${POST_COLUMNS} from "w3"`, 't4', 'w1'),
    [1, 1],
    'soft delete',
  );
});

test('mutate: a naive or date DeletedAt is stamped in UTC (B212)', () => {
  for (
    const [pgType, stamp] of [
      ['timestamp(3) without time zone', `(now() at time zone 'UTC')`],
      ['date', `(now() at time zone 'UTC')::date`],
      ['timestamp with time zone', 'now()'],
    ]
  ) {
    const metadata = structuredClone(METADATA);
    metadata.models.post.columns.deletedAt.pgType = pgType;
    const schema = schemaFor(metadata);
    const text = render(
      compileDelete(ctx({ schema }), schema.models.post, { where: { id: 1 } })
        .statement,
    ).text;
    assert(
      text.includes(`coalesce("u2"."deleted_at", ${stamp}) `),
      `${pgType}: ${text}`,
    );
  }
});

test('mutate: force delete hard-deletes even with deletedAt tagged', () => {
  assertSql(
    compileDelete(ctx(), model('post'), { where: { id: 1 }, force: true })
      .statement,
    POST_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is null') +
      ', "w3" as (delete from "public"."posts" as "u2" ' +
      'where ("u2"."id") in (select "id" from "w1") and (select count(*) from "w1") = 1 and "u2"."id" = $2 and "u2"."deleted_at" is null returning "u2".*) ' +
      POST_READBACK(`select ${POST_COLUMNS} from "w3"`, 't4', 'w1'),
    [1, 1],
    'force delete',
  );
});

test('mutate: deleteMany on an untagged model is a hard delete count', () => {
  assertSql(
    compileDeleteMany(ctx(), model('tag'), { where: { label: 'x' } }).statement,
    'with "w1" as (select "t0".* ' +
      'from "public"."tags" as "t0" where "t0"."label" = $1), ' +
      '"w3" as (delete from "public"."tags" as "u2" ' +
      'where ("u2"."id") in (select "id" from "w1") and "u2"."label" = $2 returning "u2".*) ' +
      'select (select count(*) from "w3") as n',
    ['x', 'x'],
    'deleteMany hard',
  );
});

test('mutate: restore targets only-deleted rows and clears deleted_at', () => {
  assertSql(
    compileRestore(ctx(), model('post'), { where: { id: 1 } }).statement,
    POST_SNAPSHOT('"t0"."id" = $1 and "t0"."deleted_at" is not null') +
      ', "w3" as (update "public"."posts" as "u2" set "deleted_at" = null ' +
      'where ("u2"."id") in (select "id" from "w1") and (select count(*) from "w1") = 1 and "u2"."id" = $2 and "u2"."deleted_at" is not null returning "u2".*) ' +
      POST_READBACK(`select ${POST_COLUMNS} from "w3"`, 't4', 'w1'),
    [1, 1],
    'restore',
  );
});

test('mutate: upsert unions the update branch with a guarded insert', () => {
  assertSql(
    compileUpsert(ctx(), model('tag'), {
      where: { label: 'news' },
      update: { label: 'news2' },
      create: { label: 'news' },
    }).statement,
    'with "w1" as (select "t0".* ' +
      'from "public"."tags" as "t0" where "t0"."label" = $1), ' +
      '"w3" as (update "public"."tags" as "u2" set "label" = $2::text ' +
      'where ("u2"."id") in (select "id" from "w1") and (select count(*) from "w1") = 1 and "u2"."label" = $3 returning "u2".*), ' +
      '"w4" as (insert into "public"."tags" ("label") select $4::text ' +
      'where not exists (select 1 from "w1") returning *) ' +
      TAG_READBACK(
        'select "id", "label" from "w3" union all select "id", "label" from "w4"',
        't5',
        'w1',
        true,
      ),
    ['news', 'news2', 'news', 'news'],
    'upsert',
  );
});

// specs/mutations.md "`createMany` at scale" (B108).
test('mutate: createMany batches a column set through unnest; skipDuplicates adds ON CONFLICT', () => {
  assertSql(
    compileCreateMany(ctx(), model('tag'), {
      data: [{ label: 'a' }, { label: 'b' }],
      skipDuplicates: true,
    }).statement,
    'with "w0" as (insert into "public"."tags" ("label") select u."c0"::text ' +
      'from unnest($1::text[]) as u("c0") on conflict do nothing returning *) ' +
      'select (select count(*) from "w0") as n',
    ['{"a","b"}'],
    'createMany',
  );
});

test('mutate: createMany gives each column set its own insert, in order of first appearance', () => {
  const at = new Date('2026-01-02T03:04:05.000Z');
  assertSql(
    compileCreateMany(ctx(), model('user'), {
      data: [
        { name: 'Ada', email: 'a@x.com' },
        {
          email: 'b@x.com',
          name: 'Bo "B"',
          age: 3,
          active: true,
          role: 'admin',
          tags: ['x', null],
          profile: { k: [1, 'two'] },
          createdAt: at,
        },
        { email: 'c@x.com', name: null, age: undefined },
        {
          email: 'd@x.com',
          name: 'Di\\',
          age: null,
          active: false,
          role: 'member',
          tags: [],
          profile: null,
          createdAt: at,
        },
      ],
    }).statement,
    'with "w0" as (insert into "public"."users" ("email", "name") select u."c0"::text, u."c1"::text ' +
      'from unnest($1::text[], $2::text[]) as u("c0", "c1") returning *), ' +
      '"w1" as (insert into "public"."users" ("active", "age", "created_at", "email", "name", "profile", "role", "tags") ' +
      'select u."c0"::boolean, u."c1"::integer, u."c2"::timestamp with time zone, u."c3"::text, u."c4"::text, ' +
      'u."c5"::jsonb, u."c6"::role, u."c7"::text[] ' +
      'from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[]) ' +
      'as u("c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7") returning *) ' +
      'select (select sum(c)::int8 from (values ((select count(*) from "w0")), ((select count(*) from "w1"))) as v(c)) as n',
    [
      '{"a@x.com","c@x.com"}',
      '{"Ada",NULL}',
      '{"true","false"}',
      '{"3",NULL}',
      '{"2026-01-02T03:04:05.000Z","2026-01-02T03:04:05.000Z"}',
      '{"b@x.com","d@x.com"}',
      '{"Bo \\"B\\"","Di\\\\"}',
      '{"{\\"k\\":[1,\\"two\\"]}",NULL}',
      '{"admin","member"}',
      '{"{\\"x\\",NULL}","{}"}',
    ],
    'two column sets',
  );
});

test('mutate: createMany keeps a chain per element with nested writes beside the batch', () => {
  assertSql(
    compileCreateMany(ctx(), model('user'), {
      data: [
        { email: 'a@x.com', name: 'A' },
        {
          email: 'b@x.com',
          name: 'B',
          posts: {
            create: { data: [{ title: 'p', views: 1n, published: true }] },
          },
        },
        { email: 'c@x.com', name: 'C' },
        {},
      ],
    }).statement,
    'with "w0" as (insert into "public"."users" ("email", "name") select u."c0"::text, u."c1"::text ' +
      'from unnest($1::text[], $2::text[]) as u("c0", "c1") returning *), ' +
      '"w1" as (insert into "public"."users" ("email", "name") select $3::text, $4::text returning *), ' +
      '"w2" as (insert into "public"."posts" ("title", "views", "published", "author_id") ' +
      'select $5::text, $6::bigint, $7::boolean, p0."id" from "w1" as p0 returning *), ' +
      '"w3" as (insert into "public"."users" default values returning *) ' +
      'select (select sum(c)::int8 from (values ((select count(*) from "w0")), ((select count(*) from "w1")), ' +
      '((select count(*) from "w3"))) as v(c)) as n',
    ['{"a@x.com","c@x.com"}', '{"A","C"}', 'b@x.com', 'B', 'p', 1n, true],
    'mixed',
  );
});

test('mutate: a batch value is checked as a single create checks it', () => {
  const many = (data: Record<string, unknown>) => () =>
    compileCreateMany(ctx(), model('user'), {
      data: [{ email: 'a@x.com', name: 'A' }, data],
    });
  assertThrowsMessage(
    many({ email: 'b@x.com', age: { increment: 1 } }),
    '`data[1].age`: increment/decrement/multiply/divide are update ops',
    'op object',
  );
  assertThrowsMessage(
    many({ email: 'b@x.com', name: { first: 'B' } }),
    '`data[1].name`: a `text` column takes a single value',
    'object into a scalar',
  );
  assertThrowsMessage(
    many({ email: 'b@x.com', tags: 'x' }),
    '`data[1].tags`: a `text[]` column takes an array',
    'bare list element',
  );
  assertThrowsMessage(
    many({ email: 'b@x.com', tags: [{ $ref: 'name' }] }),
    '`data[1].tags[0]`',
    'reference as a list element',
  );
  assertThrowsMessage(
    many({ email: 'b@x.com', name: { $ref: 'email' } }),
    '`data[1].name`',
    'reference in a create',
  );
  assertThrowsMessage(
    many({ email: 'b@x.com', nope: 1 }),
    'nope',
    'unknown column (per-row path)',
  );
});

test('mutate: createManyChunks splits per-row elements, batch ones by size only', () => {
  const sizes = (data: Record<string, unknown>[]) =>
    createManyChunks(model('user'), data).map((chunk) => chunk.length);
  const nested = {
    email: 'n@x.com',
    posts: { create: { data: [{ title: 'p' }] } },
  };
  const flat = { email: 'f@x.com', name: 'F' };
  assertEq(sizes([]), [0], 'empty');
  assertEq(
    sizes(Array(50_000).fill(flat)),
    [50_000],
    'a row count never splits a batch',
  );
  assertEq(
    sizes(Array(PER_ROW_CHUNK * 2 + 1).fill(nested)),
    [PER_ROW_CHUNK, PER_ROW_CHUNK, 1],
    'per-row chunks at PER_ROW_CHUNK',
  );
  assertEq(
    sizes([...Array(PER_ROW_CHUNK).fill(nested), flat, flat, nested]),
    [PER_ROW_CHUNK + 2, 1],
    'batch elements ride the slice they fall in',
  );
  // A list binds one parameter, but the weight counts each element: an
  // upper bound, so a slice never passes the ceiling.
  const heavy = {
    email: 'h@x.com',
    posts: { create: { data: [{ title: 'p' }] } },
    tags: Array(Math.ceil(PARAM_CEILING / 2)).fill('t'),
  };
  assertEq(sizes([heavy, heavy, heavy]), [1, 1, 1], 'parameter ceiling');
  assertEq(sizes([flat, heavy]), [2], 'a heavy element alone still runs');
  // A translated model writes its shadow row per element: never batched.
  assertEq(
    createManyChunks(model('article'), Array(PER_ROW_CHUNK + 1).fill({}))
      .map((chunk) => chunk.length),
    [PER_ROW_CHUNK, 1],
    'i18n is per-row',
  );
  // A geometry or geography column writes an expression, not a parameter.
  const user = model('user');
  const mapped = {
    ...user,
    meta: {
      ...user.meta,
      columns: {
        ...user.meta.columns,
        home: {
          column: 'home',
          pgType: 'geography(Point,4326)',
          decode: 'geography',
          nullable: true,
          auto: false,
          generated: false,
          srid: 4326,
        },
      },
    },
  } as typeof user;
  const point = { type: 'Point', coordinates: [1, 2] };
  assertEq(
    createManyChunks(mapped, [
      ...Array(PER_ROW_CHUNK).fill({ email: 'g@x.com', home: point }),
      flat,
      { email: 'g@x.com', home: point },
    ]).map((chunk) => chunk.length),
    [PER_ROW_CHUNK + 1, 1],
    'geography is per-row',
  );
  assertEq(
    createManyChunks(
      mapped,
      Array(PER_ROW_CHUNK + 1).fill({
        ...flat,
        home: null,
      }),
    ).map((chunk) => chunk.length),
    [PER_ROW_CHUNK, 1],
    'even a null one',
  );
});

test('mutate: createMany with no rows compiles to a constant zero', () => {
  assertSql(
    compileCreateMany(ctx(), model('tag'), { data: [] }).statement,
    'select 0::int8 as n',
    [],
    'empty createMany',
  );
});

test('mutate: $translations lists the ordered langs behind the parent lookup', () => {
  assertSql(
    compileTranslations(ctx(), model('article'), { id: 3 }),
    'with p as (select "t0"."id" as k from "public"."articles" as "t0" where "t0"."id" = $1) ' +
      'select coalesce((select array_agg(s."lang" order by s."lang") from "public"."article_i18n" as s ' +
      'where s."article_id" = (select k from p)), \'{}\') as langs',
    [3],
    'translations',
  );
});

test('mutate: $deleteTranslation guards the last-translation invariant in-statement', () => {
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

// ---------------------- self-write images (M8) ----------------------

test('mutate: self-write images ride the closer for watched tables only', () => {
  const watchAll = { watched: () => true, cap: 2 };
  const updated = compileUpdate(
    ctx({ selfWrite: watchAll }),
    model('post'),
    { where: { id: 1 }, data: { title: 'x' }, select: { id: true } },
  );
  assertSql(
    updated.statement,
    'with "w1" as (select "t0".* from "public"."posts" as "t0" where "t0"."id" = $1 and "t0"."deleted_at" is null), "w3" as (update "public"."posts" as "u2" set "title" = $2::text where ("u2"."id") in (select "id" from "w1") and (select count(*) from "w1") = 1 and "u2"."id" = $3 and "u2"."deleted_at" is null returning "u2".*) select exists (select 1 from (select "id", "author_id", "title", "views", "published", "deleted_at" from "w3") as f) as __found, (select count(*) from "w1") as __matched, (select coalesce(jsonb_agg(x.j), \'[]\'::jsonb) from (select to_jsonb(s) as j from "w3" as s limit $4) as x) as "__sw5_new", (select coalesce(jsonb_agg(x.j), \'[]\'::jsonb) from (select to_jsonb(s) as j from "w1" as s limit $5) as x) as "__sw5_old", q.* from (select 1) as __one left join (select "t4"."id" as "id" from (select "id", "author_id", "title", "views", "published", "deleted_at" from "w3") as "t4") as q on true',
    [1, 'x', 1, 3, 3],
    'update: post-images from the update CTE, pre-images from sel, cap + 1',
  );
  assertEq(
    updated.images,
    [
      {
        schema: 'public',
        table: 'posts',
        alias: '__sw5_new',
        kind: 'new',
        key: ['id'],
      },
      {
        schema: 'public',
        table: 'posts',
        alias: '__sw5_old',
        kind: 'old',
        key: ['id'],
      },
    ],
    'update image columns',
  );
  assertEq(updated.cap, 2, 'the cap rides the compiled mutation');

  const deleted = compileDeleteMany(
    ctx({ selfWrite: watchAll }),
    model('user'),
    { where: { age: 3 } },
  );
  assertSql(
    deleted.statement,
    'with "w1" as (select "t0".* from "public"."users" as "t0" where "t0"."age" = $1), "w3" as (delete from "public"."users" as "u2" where ("u2"."id") in (select "id" from "w1") and "u2"."age" = $2 returning "u2".*) select (select count(*) from "w3") as n, (select coalesce(jsonb_agg(x.j), \'[]\'::jsonb) from (select to_jsonb(s) as j from "w3" as s limit $3) as x) as "__sw4_del"',
    [3, 3, 3],
    'deleteMany: the delete CTE returns the old rows',
  );
  assertEq(deleted.images.map((i) => i.kind), ['del'], 'delete kind');

  // Nested create: one insert group per written table; a translated upsert
  // splits into the on-conflict branch (doubt) and the create branch.
  const created = compileCreate(ctx({ selfWrite: watchAll }), model('user'), {
    data: {
      email: 'a',
      posts: { create: { data: [{ title: 't', views: 1n, published: true }] } },
    },
    select: { id: true },
  });
  assertEq(
    created.images.map((i) => [i.table, i.kind]),
    [['users', 'ins'], ['posts', 'ins']],
    'create: an ins group per table',
  );
  const upserted = compileUpsert(
    ctx({ selfWrite: watchAll, lang: 'en' }),
    model('article'),
    {
      where: { id: 1 },
      update: { title: 'T' },
      create: { slug: 's', title: 'T' },
      select: { id: true },
    },
  );
  assertEq(
    upserted.images.map((i) => [i.table, i.kind]),
    [['article_i18n', 'upd'], ['article_i18n', 'ins'], ['articles', 'ins']],
    'upsert: shadow on-conflict is doubt, both create-branch inserts image',
  );

  // Unwatched tables and a plain context add nothing.
  const partial = compileCreate(
    ctx({ selfWrite: { watched: (_s, table) => table === 'posts', cap: 2 } }),
    model('user'),
    {
      data: {
        email: 'a',
        posts: {
          create: { data: [{ title: 't', views: 1n, published: true }] },
        },
      },
      select: { id: true },
    },
  );
  assertEq(partial.images.map((i) => i.table), ['posts'], 'watched only');
  const plain = compileUpdate(ctx(), model('post'), {
    where: { id: 1 },
    data: { title: 'x' },
    select: { id: true },
  });
  assertEq(plain.images, [], 'no context, no images');
  assertEq(plain.cap, 0, 'no cap either');
  assert(!render(plain.statement).text.includes('__sw'), 'plain SQL');
});

// ---------------------- the claim form (specs/row-locking.md) -------------

test('mutate: the claim form orders, bounds and locks the snapshot', () => {
  assertSql(
    compileUpdateMany(ctx(), model('post'), {
      where: { published: false },
      data: { published: true },
      limit: 10,
      orderBy: { id: 'asc' },
      lock: { skipLocked: true },
    }).statement,
    POST_SNAPSHOT(
      '"t0"."deleted_at" is null and "t0"."published" = $1 ' +
        'order by "t0"."id" asc limit $2 for update of "t0" skip locked',
    ) +
      ', "w3" as (update "public"."posts" as "u2" set "published" = $3::boolean ' +
      'where ("u2"."id") in (select "id" from "w1") and "u2"."deleted_at" is null and "u2"."published" = $4 returning "u2".*) ' +
      'select (select count(*) from "w3") as n',
    [false, 10, true, false],
    'order + limit + skip locked',
  );
  // A bound alone still locks its pick: two claimants must not agree on
  // the same rows before the update reaches them.
  assertSql(
    compileUpdateMany(ctx(), model('tag'), {
      where: {},
      data: { label: 'x' },
      limit: 3,
    }).statement,
    'with "w1" as (select "t0".* ' +
      'from "public"."tags" as "t0" limit $1 for update of "t0"), ' +
      '"w3" as (update "public"."tags" as "u2" set "label" = $2::text ' +
      'where ("u2"."id") in (select "id" from "w1") returning "u2".*) ' +
      'select (select count(*) from "w3") as n',
    [3, 'x'],
    'limit only',
  );
  assertSql(
    compileDeleteMany(ctx(), model('tag'), {
      where: { label: 'x' },
      lock: { nowait: true },
    }).statement,
    'with "w1" as (select "t0".* ' +
      'from "public"."tags" as "t0" where "t0"."label" = $1 for update of "t0" nowait), ' +
      '"w3" as (delete from "public"."tags" as "u2" ' +
      'where ("u2"."id") in (select "id" from "w1") and "u2"."label" = $2 returning "u2".*) ' +
      'select (select count(*) from "w3") as n',
    ['x', 'x'],
    'lock only',
  );
  assertThrowsMessage(
    () =>
      compileUpdateMany(ctx(), model('tag'), {
        where: {},
        data: { label: 'x' },
        orderBy: { id: 'asc' },
      }),
    'needs `limit`',
    'orderBy without limit',
  );
  assertThrowsMessage(
    () => compileDeleteMany(ctx(), model('tag'), { where: {}, limit: 0 }),
    'positive integer',
    'limit 0',
  );
  assertThrowsMessage(
    () =>
      compileDeleteMany(ctx(), model('tag'), {
        where: {},
        lock: { skipLocked: true, nowait: true },
      }),
    'not both',
    'both wait policies',
  );
});

test('payload: an update op object is checked once per family — B68', () => {
  // specs/mutation-payloads.md gives each family its ops. A typo, a key
  // from another family, or none at all compiled to `set col = col` and
  // reported success: a write that wrote nothing.
  const rows: [
    label: string,
    data: Record<string, unknown>,
    expected: string,
  ][] = [
    [
      'a typo on a numeric op',
      { age: { incremnt: 1 } },
      "cosmo: `data.age`: unknown update op 'incremnt' (did you mean 'increment'?) — a numeric column takes increment, decrement, multiply, divide",
    ],
    [
      '`set` is not a numeric op — it used to be dropped beside increment',
      { age: { increment: 1, set: 5 } },
      "cosmo: `data.age`: unknown update op 'set' — a numeric column takes increment, decrement, multiply, divide",
    ],
    [
      'an empty numeric op object',
      { age: {} },
      'cosmo: `data.age`: an update op object needs at least one of increment, decrement, multiply, divide — as written it compiles to `set col = col` and reports success',
    ],
    [
      'an op object whose only key is undefined',
      { age: { increment: undefined } },
      'cosmo: `data.age`: an update op object needs at least one of increment, decrement, multiply, divide',
    ],
    [
      'an unknown list op',
      { tags: { nope: [] } },
      "cosmo: `data.tags`: unknown update op 'nope' — a list column takes push, remove, set",
    ],
    [
      'an empty list op object',
      { tags: {} },
      'cosmo: `data.tags`: an update op object needs at least one of push, remove, set',
    ],
    [
      'a list `set` that is not a list',
      { tags: { set: 'x' } },
      'cosmo: `data.tags.set` must be an array, got "x" — `set` replaces the whole list',
    ],
    [
      'a patch that is not a list',
      { profile: { patch: 'x' } },
      'cosmo: `data.profile.patch` must be a non-empty array of { path, value }, got "x"',
    ],
    [
      'an empty patch list writes nothing',
      { profile: { patch: [] } },
      'cosmo: `data.profile.patch` must be a non-empty array of { path, value }, got an array',
    ],
    [
      'a patch entry that is not a pair',
      { profile: { patch: [5] } },
      'cosmo: `data.profile.patch[0]` must be { path, value }, got 5',
    ],
    [
      'a patch entry with no path',
      { profile: { patch: [{ value: 1 }] } },
      "cosmo: `data.profile.patch[0].path` must be a dotted Shape path starting with '.', or a list of segments, got undefined",
    ],
    [
      'a path without the leading dot replaced the whole document',
      { profile: { patch: [{ path: 'a', value: 1 }] } },
      'cosmo: `data.profile.patch[0].path` must be a dotted Shape path starting with \'.\', or a list of segments, got "a" — without the leading dot the patch replaces the whole document',
    ],
    [
      'a patch entry with a path and no value',
      { profile: { patch: [{ path: '.a' }] } },
      'cosmo: `data.profile.patch[0]` has a path but no `value`',
    ],
    [
      'a key beside patch',
      { profile: { patch: [{ path: '.a', value: 1 }], theme: 'dark' } },
      "cosmo: `data.profile`: unknown update op 'theme' — a Json column takes patch",
    ],
  ];
  for (const [label, data, expected] of rows) {
    assertThrowsMessage(
      () => compileUpdate(ctx(), model('user'), { where: { id: 1 }, data }),
      expected,
      label,
    );
  }
});

test('mutate: relation ops are checked before either walker reads them — B68', () => {
  // Both walkers reach their relations through one split, which checks each
  // op (src/client/relation-ops.ts; every message is pinned in
  // relation_ops_test.ts). Before it, these were a TypeError inside the
  // compiler or a write that silently did nothing.
  const post = { title: 't', views: 1n, published: true };
  assertThrowsMessage(
    () =>
      compileCreate(ctx(), model('post'), {
        data: { ...post, author: { connect: { id: 1 } } },
      }),
    "cosmo: `data.author.connect` needs `where` — it takes { where, create? }; Prisma's `connect: { id: 1 }` is `connect: { where: { id: 1 } }` here",
    'a create',
  );
  assertThrowsMessage(
    () =>
      compileUpdate(ctx(), model('user'), {
        where: { id: 1 },
        data: { posts: { set: 5 } },
      }),
    'cosmo: `data.posts.set` takes a list of unique filters — `[]` detaches every row — got 5',
    'an update',
  );
  // The path runs through the nesting, into a through relation two levels
  // down.
  assertThrowsMessage(
    () =>
      compileCreate(ctx(), model('user'), {
        data: {
          email: 'a@x.com',
          name: 'Ada',
          posts: {
            create: {
              data: [{ ...post, tags: { create: [{ relation: {} }] } }],
            },
          },
        },
      }),
    "cosmo: `data.posts.create.data[0].tags.create` takes { data, skipDuplicates? }, got an array — Prisma's `create: [ … ]` is `create: { data: [ … ] }` here",
    'nested',
  );
  // A belongsTo update's bare payload is the target's own fields; a Prisma
  // op that is not one of them is named for what it meant.
  assertThrowsMessage(
    () =>
      compileUpdate(ctx(), model('post'), {
        where: { id: 1 },
        data: { author: { disconnect: true } },
      }),
    'cosmo: `data.author.disconnect`: a belongsTo has no `disconnect` — unlink it through its foreign key: `authorId: null`',
    "Prisma's disconnect",
  );
  // The target's own column and relation pass through to the walker.
  compileUpdate(ctx(), model('post'), {
    where: { id: 1 },
    data: { author: { name: 'Grace', posts: { disconnect: { id: 2 } } } },
  });
});

test('payload: an op object is refused where a value belongs — B68', () => {
  // "Ops are update-only — nothing to increment, append to, or patch on a
  // row that doesn't exist" (specs/mutation-payloads.md). `create` stored
  // the op object itself.
  const rows: [
    label: string,
    data: Record<string, unknown>,
    expected: string,
  ][] = [
    [
      'increment on create',
      {
        email: 'a@b.c',
        age: { increment: 1 },
        active: true,
        role: 'admin',
        tags: [],
      },
      'cosmo: `data.age`: increment/decrement/multiply/divide are update ops — this position takes a value',
    ],
    [
      'patch on create was stored as the document',
      {
        email: 'a@b.c',
        active: true,
        role: 'admin',
        tags: [],
        profile: { patch: [] },
      },
      'cosmo: `data.profile`: patch are update ops — this position takes a value',
    ],
    [
      'a list op on create',
      { email: 'a@b.c', active: true, role: 'admin', tags: { push: 'a' } },
      'cosmo: `data.tags`: push/remove/set are update ops — this position takes a value',
    ],
  ];
  for (const [label, data, expected] of rows) {
    assertThrowsMessage(
      () => compileCreate(ctx(), model('user'), { data }),
      expected,
      label,
    );
  }
  // createMany names the row the op is in.
  assertThrowsMessage(
    () =>
      compileCreateMany(ctx(), model('user'), {
        data: [
          { email: 'a@b.c', active: true, role: 'admin', tags: [] },
          {
            email: 'd@e.f',
            active: true,
            role: 'admin',
            tags: [],
            age: { increment: 1 },
          },
        ],
      }),
    'cosmo: `data[1].age`: increment/decrement/multiply/divide are update ops',
    'createMany row index',
  );
});

test('payload: the ops a family does have still compile as they did', () => {
  // The fold order and the list/patch SQL are unchanged: several numeric ops
  // in one object, and `remove` before `push`, are the spec's own examples.
  const folded = render(
    compileUpdate(ctx(), model('user'), {
      where: { id: 1 },
      data: { age: { increment: 1, decrement: 2, multiply: 3, divide: 4 } },
    }).statement,
  );
  assert(
    folded.text.includes(
      '(((("u2"."age" + $2::integer) - $3::integer) * $4::integer) / $5::integer)',
    ),
    `numeric fold: ${folded.text}`,
  );
  const listed = render(
    compileUpdate(ctx(), model('user'), {
      where: { id: 1 },
      data: { tags: { remove: ['spam'], push: 'clean' } },
    }).statement,
  );
  assert(
    listed.text.includes('array_cat(coalesce(array_remove('),
    `list ops: ${listed.text}`,
  );
});

test('payload: a written value matches the column it is written to — B69', () => {
  // `writeValue` handed whatever arrived to the family's encoder. A bare
  // element on a list column died inside `arrayLiteral` as `values.map is
  // not a function`; an object or an array on a scalar column did not fail
  // at all — it bound as a parameter, the driver stringified it, and
  // `[object Object]` landed in the column as a successful write.
  const base = { email: 'a@b.c', active: true, role: 'admin', tags: [] };
  const rows: [
    label: string,
    data: Record<string, unknown>,
    expected: string,
  ][] = [
    [
      'a bare element on a list column',
      { ...base, tags: 'news' },
      'cosmo: `data.tags`: a `text[]` column takes an array, got "news"',
    ],
    [
      'an object on a text column',
      { ...base, email: { a: 1 } },
      'cosmo: `data.email`: a `text` column takes a single value, got an object — it would be stringified into the column',
    ],
    [
      'an array on a text column',
      { ...base, email: ['a@b.c'] },
      'cosmo: `data.email`: a `text` column takes a single value, got an array — it would be stringified into the column',
    ],
    [
      'an array on a numeric column — not an op object, so it reached the encoder',
      { ...base, age: [1] },
      'cosmo: `data.age`: a `integer` column takes a single value, got an array',
    ],
  ];
  for (const [label, data, expected] of rows) {
    assertThrowsMessage(
      () => compileCreate(ctx(), model('user'), { data }),
      expected,
      label,
    );
  }
  // `set` replaces the whole list and keeps its own message, which says so.
  assertThrowsMessage(
    () =>
      compileUpdate(ctx(), model('user'), {
        where: { id: 1 },
        data: { tags: { set: 'news' } },
      }),
    'cosmo: `data.tags.set` must be an array, got "news" — `set` replaces the whole list',
    'the `set` message still wins',
  );
  // The carriers that ARE objects still write: a Date, bytes, a JSON
  // document, a geo shape and a range (specs/scalars.md).
  assertEq(
    render(
      compileUpdate(ctx(), model('user'), {
        where: { id: 1 },
        data: {
          createdAt: new Date(0),
          profile: { theme: 'dark' },
          tags: ['a'],
        },
      }).statement,
    ).params.length > 0,
    true,
    'Date, JSON and list carriers still compile',
  );
});

test('mutate: a nested JSON patch creates its missing parents first (B127)', () => {
  const statement = compileUpdateMany(ctx(), model('user'), {
    where: { id: 1 },
    data: {
      profile: {
        patch: [
          { path: '.bio', value: 'x' },
          { path: '.links.0.url', value: 'u' },
        ],
      },
    },
  }).statement;
  const { text, params } = render(statement);
  // A one-segment patch stays one jsonb_set; a deeper one names the
  // document once, in a sub-select, and coalesces each parent into being —
  // an array where the next segment is an index.
  assert(
    text.includes(
      '"profile" = (select jsonb_set(jsonb_set(jsonb_set(d, $2::text[], coalesce(d #> $3::text[], \'[]\'::jsonb), true), ' +
        "$4::text[], coalesce(d #> $5::text[], '{}'::jsonb), true), $6::text[], $7::jsonb, true) " +
        'from (select jsonb_set("u2"."profile", $8::text[], $9::jsonb, true) as d) as __doc)',
    ),
    `nested patch SQL: ${text}`,
  );
  assertEq(
    params.slice(1, 9),
    [
      ['links'],
      ['links'],
      ['links', '0'],
      ['links', '0'],
      ['links', '0', 'url'],
      'u',
      ['bio'],
      'x',
    ],
    'paths and values',
  );
});

test('mutate: a direct write re-reads its rows for the overlap refusal (B123)', () => {
  // A connect's FK update and a nested update of the same table: the connect
  // is compared on the rows its `where` names (live ones), not on RETURNING.
  const connect = render(
    compileUpdate(ctx(), model('user'), {
      where: { id: 1 },
      data: {
        posts: {
          connect: { where: [{ id: 5 }] },
          update: { where: { id: 5 }, data: { title: 'x' } },
        },
      },
    }).statement,
  ).text;
  assert(
    connect.includes('as __a join') &&
      /"w\d+" as \(select "t\d+"\.\* from "public"\."posts" as "t\d+" where "t\d+"\."id" = \$\d+ and "t\d+"\."deleted_at" is null and exists \(select 1 from "w\d+"\)\) select/
        .test(connect),
    `connect pick: ${connect}`,
  );
  // Connect-or-create's FK update is compared the same way.
  const orCreate = render(
    compileUpdate(ctx(), model('user'), {
      where: { id: 1 },
      data: {
        posts: {
          connect: {
            where: [{ id: 5 }],
            create: [{ title: 'n', views: 1n, published: false }],
          },
          update: { where: { id: 5 }, data: { title: 'x' } },
        },
      },
    }).statement,
  ).text;
  assert(orCreate.includes('as __a join'), `connect-or-create: ${orCreate}`);
});

test('mutate: a translated-only singular update guards its shadow upsert on the count', () => {
  // No parent SET to follow: the shadow upsert reads `sel` under the
  // cardinality guard, as before.
  const text = render(
    compileUpdate(ctx({ lang: 'en' }), model('article'), {
      where: { id: 1 },
      data: { title: 'x' },
    }).statement,
  ).text;
  assert(
    text.includes(
      'from "w1" as s where (select count(*) from "w1") = 1 on conflict',
    ),
    text,
  );
});

test('mutate: a translated-only updateMany upserts every matched shadow row', () => {
  const text = render(
    compileUpdateMany(ctx({ lang: 'en' }), model('article'), {
      where: { slug: 'a' },
      data: { title: 'x' },
    }).statement,
  ).text;
  assert(text.includes('from "w1" as s on conflict'), text);
});

test('mutate: JsonNull writes the JSON document null, and nothing else (B360)', () => {
  const one = render(
    compileCreate(ctx(), model('user'), {
      data: { email: 'a@x.com', name: 'Ada', profile: JsonNull },
    }).statement,
  );
  // The text `null`, typed unknown, read as JSON by the column's cast — a
  // JS null would bind SQL NULL.
  assert(
    /\$3::jsonb/.test(one.text) && one.params[2] === 'null',
    `${one.text} ${JSON.stringify(one.params)}`,
  );
  const many = render(
    compileCreateMany(ctx(), model('user'), {
      data: [
        { email: 'a@x.com', name: 'Ada', profile: JsonNull },
        { email: 'b@x.com', name: 'Bob', profile: { a: 1 } },
      ],
    }).statement,
  );
  // The batch's array literal quotes it: the JSON text, never SQL NULL.
  assertEq(many.params[2], '{"null","{\\"a\\":1}"}', 'batch');
  assertThrowsMessage(
    () =>
      compileCreate(ctx(), model('user'), {
        data: { email: 'a@x.com', name: JsonNull },
      }),
    'cosmo: `data.name`: JsonNull writes the JSON document null, and this is a text column — write null for SQL NULL (docs/postgres-types/jsonb.md)',
    'a text column',
  );
  assertThrowsMessage(
    () =>
      compileCreate(ctx(), model('user'), {
        data: { email: 'a@x.com', name: 'Ada', profile: { a: [JsonNull] } },
      }),
    'cosmo: `data.profile.a[0]`: JsonNull is a whole document — inside one, the JSON null is a plain null',
    'inside a document',
  );
});

test('mutate: createManyChunks splits a batch column by its text (B402)', () => {
  const sizes = (data: Record<string, unknown>[]) =>
    createManyChunks(model('user'), data).map((chunk) => chunk.length);
  // Three values of a third of the budget and more: two to a slice.
  const big = { email: 'b@x.com', name: 'x'.repeat(BATCH_TEXT_BUDGET / 3) };
  assertEq(sizes([big, big, big, big, big]), [2, 2, 1], 'by one column');
  // Spread over two columns, each stays under: one slice.
  const half = { email: 'x'.repeat(BATCH_TEXT_BUDGET / 3), name: 'n' };
  assertEq(sizes([big, half, big, half]), [4], 'per column, not per row');
  // A value past the budget alone still runs, in a slice of its own.
  const huge = { email: 'h@x.com', name: 'x'.repeat(BATCH_TEXT_BUDGET) };
  assertEq(sizes([huge, huge]), [1, 1], 'one alone');
  // The estimate: quoted text, hex bytes, a document by its leaves.
  assertEq(textWeight('abc'), 6, 'a string');
  assertEq(textWeight(new Uint8Array(10)), 25, 'bytes as hex');
  assertEq(textWeight(null), 40, 'a scalar');
  assertEq(textWeight(new Date(0)), 40, 'a date');
  // [1] walks as { 0: 1 }: 3 + (1 + 4 + 40).
  assertEq(
    textWeight({ k: 'ab', l: [1] }),
    3 + (1 + 4 + 5) + (1 + 4 + 48),
    'a document',
  );
});
