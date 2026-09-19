// Raw-SQL unit suite (specs/raw-sql.md): `$sql` predicates and order
// expressions compile through qualified column refs into the single
// statement, widen the table's footprint to every column, bypass the
// statement cache (a function inside the query is uncanonical), are rejected
// under cursor pagination, and `compileRaw` puts the caller's source in the
// root FROM with no soft-delete predicate.
import { test } from '../runtime.ts';
import type { Fragment, Sql } from 'postgres';
import {
  assert,
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx,
  model,
  render,
  sql,
} from './util.ts';
import { compileWhere } from '../../src/client/where.ts';
import { compileFindMany, compileRaw } from '../../src/client/compile.ts';
import { compileUpdateMany } from '../../src/client/mutate.ts';
import { newScope } from '../../src/client/context.ts';
import type { Footprint } from '../../src/client/footprint.ts';
import { compileThrough, StatementCache } from '../../src/client/cache.ts';

type Rec = Record<string, unknown>;
type Col = (prop: string) => Fragment;

function whereSql(modelKey: string, where: Rec): Fragment | undefined {
  const c = ctx();
  return compileWhere(c, newScope(c, model(modelKey)), where, ['where']);
}

test('raw: a $sql predicate is parenthesized and ANDed, columns qualified', () => {
  assertSql(
    whereSql('user', {
      active: true,
      $sql: (col: Col, sql_: Sql) => sql_`${col('name')} % ${'ada'}`,
    })!,
    '"t0"."active" = $1 and ("t0"."name" % $2)',
    [true, 'ada'],
    'single builder',
  );
  assertSql(
    whereSql('user', {
      $sql: [
        (col: Col, sql_: Sql) => sql_`${col('age')} > ${18}`,
        (col: Col, sql_: Sql) => sql_`char_length(${col('email')}) < ${64}`,
      ],
    })!,
    '("t0"."age" > $1) and (char_length("t0"."email") < $2)',
    [18, 64],
    'array of builders',
  );
  assertEq(whereSql('user', { $sql: [] }), undefined, 'empty array: no-op');
});

test('raw: $sql works inside logical blocks and relation filters', () => {
  const rendered = render(
    whereSql('user', {
      OR: [
        { name: 'ada' },
        { $sql: (col: Col, sql_: Sql) => sql_`${col('email')} ~* ${'^a'}` },
      ],
      posts: {
        some: { $sql: (col: Col, sql_: Sql) => sql_`${col('views')} > ${10}` },
      },
    })!,
  );
  assert(
    rendered.text.includes('("t0"."name" = $1 or ("t0"."email" ~* $2))'),
    `OR block: ${rendered.text}`,
  );
  assert(
    /\("t\d"\."views" > \$3\)/.test(rendered.text),
    `relation scope alias: ${rendered.text}`,
  );
  assertEq(rendered.params, ['ada', '^a', 10], 'params in order');
});

test('raw: col() routes a translated prop to the i18n lateral', () => {
  const rendered = render(
    compileFindMany(ctx({ lang: 'de' }), model('article'), {
      select: { id: true },
      where: {
        $sql: (col: Col, sql_: Sql) => sql_`${col('title')} ilike ${'%x%'}`,
      },
    }).statement,
  );
  assert(
    rendered.text.includes('_i18n"."title" ilike $'),
    `shadow reference: ${rendered.text}`,
  );
  assert(rendered.text.includes('left join lateral'), 'lateral joined');
});

test('raw: $sql order expressions with direction and nulls', () => {
  const compiled = compileFindMany(ctx(), model('user'), {
    select: { id: true },
    orderBy: {
      $sql: [
        {
          expr: (col: Col, sql_: Sql) => sql_`char_length(${col('name')})`,
          dir: 'desc',
          nulls: 'last',
        },
        { expr: (_col: Col, sql_: Sql) => sql_`random()`, dir: 'asc' },
      ],
      id: 'asc',
    },
  });
  assertSql(
    compiled.statement,
    'select "t0"."id" as "id" from "public"."users" as "t0" order by (char_length("t0"."name")) desc nulls last, (random()) asc, "t0"."id" asc',
    [],
    'order items',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        orderBy: {
          $sql: { expr: (_c: Col, sql_: Sql) => sql_`1`, dir: 'sideways' },
        },
      }),
    "`orderBy.$sql` must be 'asc', 'desc' or { dir, nulls }",
    'direction validated like any key',
  );
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true },
      orderBy: { $sql: [], id: 'desc' },
    }).statement,
    'select "t0"."id" as "id" from "public"."users" as "t0" order by "t0"."id" desc',
    [],
    'an empty array orders by nothing',
  );
});

test('raw: cursor pagination rejects $sql order keys, nested too', () => {
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        cursor: { id: 1 },
        take: 5,
        orderBy: {
          $sql: { expr: (_c: Col, sql_: Sql) => sql_`1`, dir: 'asc' },
        },
      }),
    'cursor pagination cannot order by a $sql expression',
    'top level',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('post'), {
        cursor: { id: 1 },
        take: 5,
        orderBy: {
          author: {
            $sql: { expr: (_c: Col, sql_: Sql) => sql_`1`, dir: 'asc' },
          },
          id: 'asc',
        },
      }),
    'cursor pagination cannot order by a $sql expression',
    'nested under a to-one relation',
  );
});

test('raw: $sql widens the footprint to every column; orderBy stays count-neutral', () => {
  const whereFp: Footprint = new Map();
  compileFindMany(ctx({ footprint: whereFp }), model('user'), {
    select: { id: true },
    where: { $sql: (col: Col, sql_: Sql) => sql_`${col('name')} is not null` },
  });
  const users = whereFp.get('public.users')!;
  assertEq(users.columns, 'all', 'read set widened');
  assertEq(users.count, 'all', 'a raw predicate may move the count');

  const orderFp: Footprint = new Map();
  compileFindMany(ctx({ footprint: orderFp }), model('user'), {
    select: { id: true },
    orderBy: {
      $sql: { expr: (col: Col, sql_: Sql) => sql_`${col('age')}`, dir: 'asc' },
    },
  });
  const ordered = orderFp.get('public.users')!;
  assertEq(ordered.columns, 'all', 'order text may read anything');
  assert(ordered.count !== 'all', 'ordering never moves the root count');
});

test('raw: a $sql query is uncanonical for the statement cache — bypassed', () => {
  const cache = new StatementCache({ statements: 512, shadow: false });
  const query = {
    select: { id: true },
    where: { $sql: (col: Col, sql_: Sql) => sql_`${col('age')} > 1` },
  };
  const run = () =>
    compileThrough(
      cache,
      'user.findMany',
      query,
      sql,
      () => ctx(),
      (c) => compileFindMany(c, model('user'), query),
    );
  run();
  run();
  assertEq(
    cache.stats,
    { hits: 0, compiles: 2, bypasses: 2, size: 0 },
    'never stored, never hit',
  );
});

test('raw: $sql reaches bulk mutations through the same where compiler', () => {
  const compiled = compileUpdateMany(ctx(), model('post'), {
    where: { $sql: (col: Col, sql_: Sql) => sql_`${col('views')} < ${1}` },
    data: { published: false },
  });
  const rendered = render(compiled.statement);
  assert(
    rendered.text.includes('("t0"."views" < $1)'),
    `snapshot predicate: ${rendered.text}`,
  );
});

test('raw: compileRaw puts the source in the root FROM, skips soft delete, composes', () => {
  const compiled = compileRaw(
    ctx(),
    model('post'),
    sql`select * from posts where views > ${3}`,
    {
      select: { id: true, title: true },
      where: { published: true },
      orderBy: {
        $sql: {
          expr: (col: Col, sql_: Sql) => sql_`${col('views')}`,
          dir: 'desc',
        },
        id: 'asc',
      },
      pageSize: 5,
    },
  );
  assertSql(
    compiled.statement,
    'select "t0"."id" as "id", "t0"."title" as "title" from (select * from posts where views > $1) as "t0" where "t0"."published" = $2 order by ("t0"."views") desc, "t0"."id" asc limit $3',
    [3, true, 5],
    'raw source root',
  );
  assert(
    !render(compiled.statement).text.includes('deleted_at'),
    'no soft-delete predicate on a raw source',
  );
  // Includes still read their own tables.
  const included = render(
    compileRaw(ctx(), model('user'), sql`select * from users`, {
      include: { posts: true },
    }).statement,
  );
  assert(
    included.text.includes('from (select * from users) as "t0"') &&
      included.text.includes('"public"."posts"'),
    `include reads the real table: ${included.text}`,
  );
});
