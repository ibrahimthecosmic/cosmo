// The inverse side of a polymorphic belongsTo (specs/polymorphic-relations.md
// "The inverse side", backlog B105): the arm intake derives, the SQL every
// reader and nested write compiles to, the footprint's static conjunct, the
// validators, and the statement cache keeping a refused value out of a
// cached statement. No Postgres; the e2e half is tests/integration.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx as unitCtx,
  render,
  schemaFor,
  sql,
} from './util.ts';
import { POLY } from './poly_fixture.ts';
import type { Ctx } from '../../src/client/context.ts';
import { compileFindMany } from '../../src/client/compile.ts';
import { compileCreate, compileUpdate } from '../../src/client/mutate.ts';
import { extractLiveEquality } from '../../src/client/footprint.ts';
import { createValidators } from '../../src/client/validate.ts';
import { compileThrough, StatementCache } from '../../src/client/cache.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

type Rec = Record<string, unknown>;

const SCHEMA = schemaFor(POLY);
const ctx = (): Ctx => unitCtx({ schema: SCHEMA });
const model = (key: string) => SCHEMA.models[key];

test('arms: intake derives each inverse relation its arm', () => {
  const relations = (key: string) => model(key).meta.relations;
  assertEq(
    relations('article').revisions.arm,
    { column: 'entity', values: ['Article'] },
    'one value',
  );
  assertEq(
    relations('comment').revisions.arm,
    { column: 'entity', values: ['Comment', 'legacy-note'] },
    'every map key naming the model',
  );
  assertEq(
    relations('video').latest.arm,
    { column: 'entity', values: ['Video'] },
    'a hasOne the same way',
  );
  assertEq(
    relations('label').articles.throughArms,
    { far: { column: 'taggableType', values: ['Article'] } },
    'a through relation whose far end is polymorphic',
  );
  assertEq(
    relations('article').labels.throughArms,
    { near: { column: 'taggableType', values: ['Article'] } },
    'a through relation whose near end is polymorphic',
  );
  assertEq(
    [relations('revision').record.arm, relations('tagging').label.arm],
    [undefined, undefined],
    'the owning side and a monomorphic relation carry none',
  );
});

test('arms: a map naming no value for the owner is an inconsistent artifact', () => {
  const broken = structuredClone(POLY) as CosmoMetadata & {
    models: Record<string, { relations: Record<string, unknown> }>;
  };
  const record = broken.models.revision.relations.record as {
    discriminator: { map: Record<string, string> };
  };
  delete record.discriminator.map.Video;
  assertThrowsMessage(
    () => schemaFor(broken),
    `relation video.revisions is the inverse of revision.record, whose discriminator map {"Article":"article","Comment":"comment","legacy-note":"comment"} names no value for 'video'`,
    'intake',
  );
  assertThrowsMessage(
    () => createValidators(broken).video.create.safeParse({ title: 't' }),
    "names no value for 'video'",
    'the validators read the same artifact',
  );
});

test('arms: every reader of the relation reaches its arm', () => {
  assertSql(
    compileFindMany(ctx(), model('comment'), {
      select: { id: true, revisions: { select: { id: true } } },
    }).statement,
    'select "t0"."id" as "id", "r2".v as "revisions" from "public"."comments" as "t0" ' +
      "left join lateral (select coalesce(jsonb_agg(sub.j), '[]'::jsonb) as v from " +
      '(select jsonb_build_object($1::text, "t1"."id") as j from "public"."revisions" as "t1" ' +
      'where "t0"."id" = "t1"."record_id" and "t1"."entity" in ($2, $3)) as sub) as "r2" on true',
    ['id', 'Comment', 'legacy-note'],
    'include',
  );
  assertSql(
    compileFindMany(ctx(), model('article'), {
      select: { id: true, _count: { select: { revisions: true } } },
      where: { revisions: { some: { body: 'x' } } },
    }).statement,
    'select "t0"."id" as "id", "c2".n as "__cnt_revisions" from "public"."articles" as "t0" ' +
      'left join lateral (select count(*) as n from "public"."revisions" as "t1" ' +
      'where "t0"."id" = "t1"."record_id" and "t1"."entity" in ($1)) as "c2" on true ' +
      'where exists (select 1 from "public"."revisions" as "t3" ' +
      'where "t0"."id" = "t3"."record_id" and "t3"."entity" in ($2) and "t3"."body" = $3)',
    ['Article', 'Article', 'x'],
    '_count and some',
  );
  assertSql(
    compileFindMany(ctx(), model('label'), {
      select: { id: true, articles: { select: { id: true } } },
    }).statement,
    'select "t0"."id" as "id", "r3".v as "articles" from "public"."labels" as "t0" ' +
      "left join lateral (select coalesce(jsonb_agg(sub.j), '[]'::jsonb) as v from " +
      '(select jsonb_build_object($1::text, "t1"."id") as j from "public"."taggings" as "t2" ' +
      'join "public"."articles" as "t1" on "t2"."taggable_id" = "t1"."id" and "t2"."taggable_type" in ($2) ' +
      'where "t0"."id" = "t2"."label_id") as sub) as "r3" on true',
    ['id', 'Article'],
    'the far arm filters the join rows naming the target',
  );
  assertSql(
    compileFindMany(ctx(), model('article'), {
      select: { id: true, labels: { select: { id: true } } },
    }).statement,
    'select "t0"."id" as "id", "r3".v as "labels" from "public"."articles" as "t0" ' +
      "left join lateral (select coalesce(jsonb_agg(sub.j), '[]'::jsonb) as v from " +
      '(select jsonb_build_object($1::text, "t1"."id") as j from "public"."taggings" as "t2" ' +
      'join "public"."labels" as "t1" on "t2"."label_id" = "t1"."id" ' +
      'where "t0"."id" = "t2"."taggable_id" and "t2"."taggable_type" in ($2)) as sub) as "r3" on true',
    ['id', 'Article'],
    'the near arm filters the join rows naming the owner',
  );
});

test('arms: a live query pins the arm as a static conjunct', () => {
  const conjuncts = (key: string, query: Rec) =>
    [...extractLiveEquality(SCHEMA, model(key), query)].map((
      [table, predicates],
    ) => [table, predicates?.map((p) => [p.column, [...p.keys]]) ?? null]);
  assertEq(
    conjuncts('comment', { where: { id: 1 }, include: { revisions: true } }),
    [
      ['public.comments', [['id', ['n:1']]]],
      [
        'public.revisions',
        [['record_id', ['n:1']], ['entity', ['s:Comment', 's:legacy-note']]],
      ],
    ],
    'include',
  );
  assertEq(
    conjuncts('comment', {
      where: { id: 1 },
      include: { revisions: true, _count: { select: { revisions: true } } },
    }),
    [
      ['public.comments', [['id', ['n:1']]]],
      [
        'public.revisions',
        [['record_id', ['n:1']], ['entity', ['s:Comment', 's:legacy-note']]],
      ],
    ],
    'an include sharing its scope with its _count (B92)',
  );
  assertEq(
    conjuncts('label', { include: { articles: true } }),
    [
      ['public.labels', null],
      ['public.taggings', [['taggable_type', ['s:Article']]]],
      ['public.articles', null],
    ],
    'through: both arms sit on the join table',
  );
});

test('arms: a discriminator with no key form pins nothing', () => {
  // A bare `bpchar` is never pinned (B106): the arm then narrows the SQL, and
  // the live query re-checks every write to the table instead.
  const bare = structuredClone(POLY) as CosmoMetadata;
  (bare.models.tagging.columns.taggableType as { pgType: string }).pgType =
    'bpchar';
  const schema = schemaFor(bare);
  assertEq(
    extractLiveEquality(schema, schema.models.label, {
      include: { articles: true },
    }).get('public.taggings'),
    null,
    'no conjunct on the join table',
  );
});

test('arms: a nested create stamps one arm value, takes one of several, refuses the rest', () => {
  const created = (key: string, child: Rec) =>
    compileCreate(ctx(), model(key), {
      data: { title: 't', revisions: { create: { data: [child] } } },
    }).statement;
  const readBack =
    'select exists (select 1 from (select * from "w0") as f) as __found, q.* ' +
    'from (select 1) as __one left join (select "t2"."id" as "id", "t2"."title" as "title" ' +
    'from (select * from "w0") as "t2") as q on true';
  assertSql(
    created('article', { body: 'b' }),
    'with "w0" as (insert into "public"."articles" ("title") select $1::text returning *), ' +
      '"w1" as (insert into "public"."revisions" ("body", "entity", "record_id") ' +
      'select $2::text, $3::revision_table, p0."id" from "w0" as p0 returning *) ' +
      readBack,
    ['t', 'b', 'Article'],
    'one value: cosmo writes it',
  );
  assertSql(
    created('comment', { body: 'b', entity: 'legacy-note' }),
    'with "w0" as (insert into "public"."comments" ("title") select $1::text returning *), ' +
      '"w1" as (insert into "public"."revisions" ("body", "entity", "record_id") ' +
      'select $2::text, $3::revision_table, p0."id" from "w0" as p0 returning *) ' +
      readBack,
    ['t', 'b', 'legacy-note'],
    'several: the payload chooses',
  );
  assertThrowsMessage(
    () => created('comment', { body: 'b' }),
    "`data.revisions.create.data[0]` needs `entity` — comment.revisions reaches the revision rows whose entity is one of 'Comment', 'legacy-note', and cosmo cannot choose",
    'several, none chosen',
  );
  assertThrowsMessage(
    () => created('comment', { body: 'b', entity: 'Video' }),
    "`data.revisions.create.data[0].entity`: comment.revisions reaches the revision rows whose entity is 'Comment', 'legacy-note' — got \"Video\"",
    'outside the arm',
  );
  assertThrowsMessage(
    () => created('article', { body: 'b', entity: 'Video' }),
    'reaches the revision rows whose entity is \'Article\' — got "Video"',
    'outside a one-value arm too',
  );
});

test('arms: nested update ops select the arm; connect re-arms or keeps', () => {
  const root = (table: string) =>
    `with "w1" as (select "t0".* from "public"."${table}" as "t0" where "t0"."id" = $1), `;
  const readBack = (checked: string) =>
    'select exists (select 1 from (select "id", "title" from "w1") as f) as __found, ' +
    `(select count(*) from "w1") as __matched, ${checked}q.* from (select 1) as __one ` +
    'left join (select "t5"."id" as "id", "t5"."title" as "title" from (select "id", "title" from "w1") as "t5") as q on true';
  assertSql(
    compileUpdate(ctx(), model('video'), {
      where: { id: 1 },
      data: { revisions: { set: [] } },
    }).statement,
    root('videos') +
      '"w4" as (update "public"."revisions" as "t3" set "record_id" = null ' +
      'where ("t3"."record_id") in (select p."id" from "w1" as p) and "t3"."entity" in ($2) returning "t3".*) ' +
      readBack(''),
    [1, 'Video'],
    'set: [] detaches the arm only',
  );
  assertSql(
    compileUpdate(ctx(), model('article'), {
      where: { id: 1 },
      data: { revisions: { connect: { where: [{ id: 4 }] } } },
    }).statement,
    root('articles') +
      '"w4" as (update "public"."revisions" as "t3" set "record_id" = (select "id" from "w1"), ' +
      '"entity" = $2::revision_table where "t3"."id" = $3 and exists (select 1 from "w1") returning "t3".*) ' +
      readBack(
        '((exists (select 1 from "w1") and (select count(*) from "w4") <> 1)) as "__chk0", ',
      ),
    [1, 'Article', 4],
    'one value: connecting re-arms the row',
  );
  const several = compileUpdate(ctx(), model('comment'), {
    where: { id: 1 },
    data: { revisions: { connect: { where: [{ id: 4 }] } } },
  });
  assertSql(
    several.statement,
    root('comments') +
      '"w4" as (update "public"."revisions" as "t3" set "record_id" = (select "id" from "w1") ' +
      'where "t3"."id" = $2 and "t3"."entity" in ($3, $4) and exists (select 1 from "w1") returning "t3".*) ' +
      readBack(
        '((exists (select 1 from "w1") and (select count(*) from "w4") <> 1)) as "__chk0", ',
      ),
    [1, 4, 'Comment', 'legacy-note'],
    'several: the row keeps its value, and must already be in the arm',
  );
  assertEq(
    several.checks.map((check) => check.hint),
    ["its entity is not 'Comment', 'legacy-note'"],
    'the check says why a row may not match',
  );
});

test('arms: an overlap re-reads a connect inside the arm (B123)', () => {
  const text = render(
    compileUpdate(ctx(), model('comment'), {
      where: { id: 1 },
      data: {
        revisions: {
          connect: { where: [{ id: 4 }] },
          update: { where: { id: 4 }, data: { body: 'x' } },
        },
      },
    }).statement,
  ).text;
  assert(
    /select "t\d+"\.\* from "public"\."revisions" as "t\d+" where "t\d+"\."id" = \$\d+ and "t\d+"\."entity" in \(\$\d+, \$\d+\) and exists \(select 1 from "w\d+"\)\) select/
      .test(text) && text.includes('as __a join'),
    text,
  );
});

test('arms: a through relation stamps its join rows and deletes only its own', () => {
  const statement = compileUpdate(ctx(), model('label'), {
    where: { id: 1 },
    data: { articles: { set: [{ id: 2 }] } },
  }).statement;
  assertSql(
    statement,
    'with "w1" as (select "t0".* from "public"."labels" as "t0" where "t0"."id" = $1), ' +
      '"w5" as (select "t3".* from "public"."taggings" as "t3" ' +
      'where ("t3"."label_id") in (select p."id" from "w1" as p) and "t3"."taggable_type" in ($2) ' +
      'and not exists (select 1 from "public"."articles" as "t4" where "t3"."taggable_id" = "t4"."id" and ("t4"."id" = $3))), ' +
      '"w8" as (delete from "public"."taggings" as "u6" where ("u6"."id") in (select "id" from "w5") ' +
      'and ("u6"."label_id") in (select p."id" from "w1" as p) and "u6"."taggable_type" in ($4) ' +
      'and not exists (select 1 from "public"."articles" as "t7" where "u6"."taggable_id" = "t7"."id" and ("t7"."id" = $5)) returning "u6".*), ' +
      '"w10" as (select "t9".* from "public"."articles" as "t9" where "t9"."id" = $6), ' +
      '"w11" as (insert into "public"."taggings" ("taggable_type", "label_id", "taggable_id") ' +
      'select $7::text, p0."id", p1."id" from "w1" as p0, "w10" as p1 on conflict do nothing returning *) ' +
      'select exists (select 1 from (select "id", "title" from "w1") as f) as __found, ' +
      '(select count(*) from "w1") as __matched, ' +
      `case when (exists (select 1 from "w1") and (select count(*) from "w10") <> 1) then (select 'cosmo:check:0'::text)::int end as "__chk0", ` +
      `case when not exists (select 1 from (select "id", "title" from "w1") as f) then (select 'cosmo:check:root:'::text || (select count(*) from "w1") || ':' || '')::int end as __root, ` +
      'q.* from (select 1) as __one left join (select "t12"."id" as "id", "t12"."title" as "title" ' +
      'from (select "id", "title" from "w1") as "t12") as q on true',
    [1, 'Article', 2, 'Article', 2, 2, 'Article'],
    "set: a label's video taggings survive",
  );
});

test('arms: the validators hold a nested create to the arm', () => {
  const validators = createValidators(POLY);
  assertEq(
    validators.comment.create.safeParse({
      title: 't',
      revisions: {
        create: {
          data: [
            { body: 'b' },
            { body: 'c', entity: 'Video' },
            { body: 'd', entity: 'Comment' },
          ],
        },
      },
    }),
    {
      ok: false,
      issues: [
        {
          code: 'required',
          path: ['revisions', 'create', 'data', 0, 'entity'],
          message:
            "cosmo: revision.create at revisions.create.data.0: 'entity' is required — one of 'Comment', 'legacy-note'",
        },
        {
          code: 'enum',
          path: ['revisions', 'create', 'data', 1, 'entity'],
          message:
            "cosmo: revision.create at revisions.create.data.1: 'entity' must be 'Comment', 'legacy-note' here, got \"Video\"",
        },
      ],
    },
    'several values',
  );
  assertEq(
    validators.article.create.safeParse({
      title: 't',
      revisions: { create: { data: [{ body: 'b' }] } },
    }).ok,
    true,
    "one value is cosmo's to write, never required",
  );
  assertEq(
    validators.label.create.safeParse({
      title: 't',
      articles: {
        create: { data: [{ relation: { title: 'x' }, join: {} }] },
      },
    }).ok,
    true,
    "a join row's arm column is cosmo's too",
  );
});

test('arms: a value outside the arm never rides a cached statement', () => {
  const cache = new StatementCache({ statements: 64, shadow: true });
  const run = (entity: string) => {
    const query = {
      data: {
        title: 't',
        revisions: { create: { data: [{ body: 'b', entity }] } },
      },
    };
    return compileThrough(
      cache,
      'comment.create',
      query,
      sql,
      ctx,
      (c) => compileCreate(c, model('comment'), query),
    );
  };
  run('Comment');
  run('legacy-note');
  assertEq(cache.stats.hits, 1, 'another in-arm value is a hit');
  assertThrowsMessage(
    () => run('Video'),
    'got "Video"',
    'an out-of-arm value is a miss, and the compile refuses it',
  );
});
