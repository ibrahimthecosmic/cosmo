// Live-statement pins (src/client/compile.ts, agg.ts): every live surface
// is one row carrying `__snap`, the statement's own MVCC snapshot
// (specs/subscriptions.md "Redundant marks"); the paginated surfaces have a
// count-less variant for count-neutral refreshes (specs/pagination.md
// "Count reuse").
import { test } from '../runtime.ts';
import { assert, assertEq, assertSql, ctx, model, render } from './util.ts';
import {
  compileLiveCount,
  compileLiveList,
  compileLiveOne,
} from '../../src/client/compile.ts';
import {
  compileGroupByLive,
  compileLiveAggregate,
} from '../../src/client/agg.ts';

const LIST_QUERY = {
  select: { id: true, name: true },
  where: { email: 'a@x.com' },
  orderBy: { age: 'asc' },
  page: 2,
  pageSize: 10,
};

// The window is chosen over the bare rows, JSON is built for it alone, and
// the total reads the bare `where` (B233).
const LIST_PAGE =
  'select coalesce((select jsonb_agg(p.j order by p."__o0" asc) from (select ' +
  'jsonb_build_object($1::text, "t0"."id", $2::text, "t0"."name") as j, "t0"."__o0" as "__o0" ' +
  'from (select "t0".*, "t0"."age" as "__o0" from "public"."users" as "t0" where "t0"."email" = $3 ' +
  'order by "t0"."age" asc limit $4 offset $5) as "t0") as p), \'[]\'::jsonb) as data';

test('live list: page slice, count and snapshot ride one statement', () => {
  const compiled = compileLiveList(ctx(), model('user'), LIST_QUERY);
  assertSql(
    compiled.statement,
    `${LIST_PAGE}, (select count(*) from "public"."users" as "t0" where "t0"."email" = $6) as n, ` +
      'pg_current_snapshot()::text as __snap',
    ['id', 'name', 'a@x.com', 10, 10, 'a@x.com'],
    'full list',
  );
  assertEq(Object.keys(compiled.plan.props), ['data', 'count'], 'plan props');
});

test('live list: the count-less variant drops the total and its plan prop', () => {
  const compiled = compileLiveList(ctx(), model('user'), LIST_QUERY, false);
  assertSql(
    compiled.statement,
    `${LIST_PAGE}, pg_current_snapshot()::text as __snap`,
    ['id', 'name', 'a@x.com', 10, 10],
    'slim list',
  );
  assertEq(Object.keys(compiled.plan.props), ['data'], 'no count prop');
});

test('live list: the uncounted surface peeks one row past the page (B233)', () => {
  const compiled = compileLiveList(
    ctx(),
    model('user'),
    LIST_QUERY,
    false,
    true,
  );
  assertSql(
    compiled.statement,
    `${LIST_PAGE}, pg_current_snapshot()::text as __snap`,
    ['id', 'name', 'a@x.com', 11, 10],
    'pageSize + 1, the offset unchanged',
  );
});

test('live list: distinct keeps a row per group, then windows, and counts the groups', () => {
  assertSql(
    compileLiveList(ctx(), model('user'), {
      ...LIST_QUERY,
      distinct: ['role'],
    }).statement,
    'select coalesce((select jsonb_agg(p.j order by p."__o0" asc) from (select ' +
      'jsonb_build_object($1::text, "t0"."id", $2::text, "t0"."name") as j, "t0"."__o0" as "__o0" ' +
      'from (select * from (select distinct on ("t0"."role") "t0".*, "t0"."age" as "__o0" ' +
      'from "public"."users" as "t0" where "t0"."email" = $3 order by "t0"."role", "t0"."age" asc) as d ' +
      'order by d."__o0" asc limit $4 offset $5) as "t0") as p), \'[]\'::jsonb) as data, ' +
      '(select count(*) from (select distinct on ("t0"."role") 1 from "public"."users" as "t0" ' +
      'where "t0"."email" = $6) as c) as n, pg_current_snapshot()::text as __snap',
    ['id', 'name', 'a@x.com', 10, 10, 'a@x.com'],
    'distinct',
  );
});

test('live list: an include lateral runs over the window, not the table', () => {
  const text = render(
    compileLiveList(ctx(), model('post'), {
      select: { id: true, author: { select: { email: true } } },
      orderBy: { views: 'desc' },
      pageSize: 3,
    }).statement,
  ).text;
  assert(
    text.includes(
      'from (select "t0".*, "t0"."views" as "__o0" from "public"."posts" as "t0" ' +
        'where "t0"."deleted_at" is null order by "t0"."views" desc limit $',
    ) && text.includes(') as "t0" left join lateral ('),
    `window first, lateral after: ${text}`,
  );
});

test('live list: the primary key rides the projection that left it out', () => {
  // A delta names a departed row by its key (specs/subscriptions.md "Delta
  // emissions"), so the key cannot depend on the caller's select; the
  // injected prop is an internal, stripped after resolvers ran.
  const compiled = compileLiveList(ctx(), model('user'), {
    select: { name: true },
    pageSize: 5,
  });
  assertSql(
    compiled.statement,
    'select coalesce((select jsonb_agg(p.j) from (select jsonb_build_object($1::text, "t0"."name", ' +
      '$2::text, "t0"."id") as j from (select "t0".* from "public"."users" as "t0" limit $3) as "t0") as p), ' +
      '\'[]\'::jsonb) as data, (select count(*) from "public"."users" as "t0") as n, ' +
      'pg_current_snapshot()::text as __snap',
    ['name', 'id', 5],
    'injected key',
  );
  assertEq(compiled.level.internals, ['id'], 'stripped as an internal');
  // Already selected ⇒ nothing injected, nothing stripped.
  assertEq(
    compileLiveList(ctx(), model('user'), LIST_QUERY).level.internals,
    [],
    'no injection when the key is selected',
  );
  // omit-mode: the key is put back and stripped again.
  const omitted = compileLiveList(ctx(), model('user'), {
    omit: { id: true },
    pageSize: 5,
  });
  assertEq(omitted.level.internals, ['id'], 'omit-mode injection');
});

test('live findOne: the one-row wrapper reports a snapshot even on a miss', () => {
  assertSql(
    compileLiveOne(ctx(), model('user'), {
      select: { id: true },
      where: { id: 1 },
    })
      .statement,
    'select coalesce((select jsonb_agg(p.j) from (select jsonb_build_object($1::text, "t0"."id") as j ' +
      'from (select "t0".* from "public"."users" as "t0" where "t0"."id" = $2 limit 1) as "t0") as p), ' +
      "'[]'::jsonb) as data, pg_current_snapshot()::text as __snap",
    ['id', 1],
    'live findOne',
  );
});

test('live count and aggregate: the plain statement plus the snapshot column', () => {
  assertSql(
    compileLiveCount(ctx(), model('user'), { where: { active: true } }),
    'with q as (select count(*) as n from "public"."users" as "t0" where "t0"."active" = $1) ' +
      'select q.n, pg_current_snapshot()::text as __snap from q',
    [true],
    'live count',
  );
  assertSql(
    compileLiveAggregate(ctx(), model('post'), {
      _sum: { views: true },
      where: { published: true },
    }).statement,
    'with q as (select sum("t0"."views") as "__a0" from "public"."posts" as "t0" ' +
      'where "t0"."deleted_at" is null and "t0"."published" = $1) ' +
      'select q.*, pg_current_snapshot()::text as __snap from q',
    [true],
    'live aggregate',
  );
});

test('live groupBy: group count rides along unless the refresh reuses it', () => {
  const query = { by: ['authorId'], _count: true, pageSize: 5 };
  const cte =
    'with q as (select jsonb_build_object($1::text, "t0"."author_id", $2::text, count(*)) as j ' +
    'from "public"."posts" as "t0" where "t0"."deleted_at" is null group by "t0"."author_id") ' +
    "select coalesce((select jsonb_agg(p.j) from (select * from q limit $3) as p), '[]'::jsonb) as data";
  assertSql(
    compileGroupByLive(ctx(), model('post'), query).statement,
    `${cte}, (select count(*) from q) as n, pg_current_snapshot()::text as __snap`,
    ['authorId', '__a0', 5],
    'full groupBy',
  );
  assertSql(
    compileGroupByLive(ctx(), model('post'), query, false).statement,
    `${cte}, pg_current_snapshot()::text as __snap`,
    ['authorId', '__a0', 5],
    'slim groupBy',
  );
  // A later page offsets the slice of groups.
  const paged = render(
    compileGroupByLive(ctx(), model('post'), { ...query, page: 3 }).statement,
  );
  assert(
    paged.text.includes('(select * from q limit $3 offset $4)'),
    paged.text,
  );
  assertEq(paged.params.slice(2), [5, 10], 'pageSize, then the offset');
});
