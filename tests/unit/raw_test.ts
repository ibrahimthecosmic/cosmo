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
  counters,
  ctx,
  METADATA,
  model,
  render,
  schemaFor,
  sql,
} from './util.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';
import type { RuntimeCustomConfig } from '../../src/client/schema.ts';
import { compileWhere } from '../../src/client/where.ts';
import { compileFindMany, compileRaw } from '../../src/client/compile.ts';
import { compileUpdateMany } from '../../src/client/mutate.ts';
import { compileGroupBy, compileGroupByLive } from '../../src/client/agg.ts';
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
    "`orderBy.$sql.dir` must be 'asc' or 'desc' — a raw order is { expr, dir, nulls? }, got \"sideways\"",
    'direction validated, the message naming the raw form (B252)',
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

test('raw: groupBy takes $sql in having and orderBy (B94)', () => {
  const compiled = compileGroupBy(ctx(), model('post'), {
    by: ['authorId'],
    _count: true,
    having: {
      _count: { _all: { gt: 1 } },
      $sql: [
        (col: Col, sql_: Sql) => sql_`sum(${col('views')}) > ${100}`,
        {
          expr: (col: Col, sql_: Sql) =>
            sql_`max(${col('views')}) > (select count(*) from users)`,
          reads: ['user'],
        },
      ],
      NOT: { $sql: (_col: Col, sql_: Sql) => sql_`false` },
    },
    orderBy: {
      $sql: {
        expr: (col: Col, sql_: Sql) => sql_`avg(${col('views')})`,
        dir: 'desc',
        nulls: 'last',
      },
      authorId: 'asc',
    },
  });
  assertSql(
    compiled.statement,
    'select "t0"."author_id" as "authorId", count(*) as "__a0" from "public"."posts" as "t0" ' +
      'where "t0"."deleted_at" is null group by "t0"."author_id" ' +
      'having count(*) > $1 and (sum("t0"."views") > $2) and (max("t0"."views") > (select count(*) from users)) and not ((false)) ' +
      'order by (avg("t0"."views")) desc nulls last, "t0"."author_id" asc',
    [1, 100],
    'raw group predicate and order',
  );
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('post'), {
        by: ['authorId'],
        having: { $sql: 'count(*) > 1' },
      }),
    '`$sql` takes a fragment builder',
    'a string where the builder belongs',
  );
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('post'), {
        by: ['authorId'],
        orderBy: {
          $sql: { expr: (_c: Col, sql_: Sql) => sql_`count(*)`, dir: 'up' },
        },
      }),
    "`orderBy.$sql.dir` must be 'asc' or 'desc'",
    'direction validated like findMany',
  );

  // Live: a raw having decides which groups exist (counted, every column);
  // a raw order only places them; reads join the footprint.
  const fp: Footprint = new Map();
  compileGroupByLive(ctx({ footprint: fp }), model('post'), {
    by: ['authorId'],
    having: {
      $sql: {
        expr: (col: Col, sql_: Sql) => sql_`count(${col('views')}) > 1`,
        reads: ['user'],
      },
    },
  });
  assertEq(
    fp.get('public.posts')!.columns,
    'all',
    'having widens the read set',
  );
  assertEq(
    fp.get('public.posts')!.count,
    'all',
    'having moves the group count',
  );
  assert(fp.has('public.users'), 'reads joins the footprint');

  const orderFp: Footprint = new Map();
  compileGroupByLive(ctx({ footprint: orderFp }), model('post'), {
    by: ['authorId'],
    orderBy: {
      $sql: {
        expr: (col: Col, sql_: Sql) => sql_`sum(${col('views')})`,
        dir: 'asc',
      },
    },
  });
  assertEq(
    orderFp.get('public.posts')!.columns,
    'all',
    'order text may read anything',
  );
});

test('raw: a $sql query is uncanonical for the statement cache — bypassed', () => {
  // One builder, and an array of them (B277: the array collapsed to a leaf
  // list, got a bucket key and no shape key, and the compile threw).
  const builder = (col: Col, sql_: Sql) => sql_`${col('age')} > 1`;
  for (const $sql of [builder, [builder, builder]]) {
    const cache = new StatementCache({ statements: 512, shadow: false });
    const query = { select: { id: true }, where: { $sql } };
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
      counters(cache.stats),
      { hits: 0, compiles: 2, bypasses: 2, size: 0 },
      `never stored, never hit (${Array.isArray($sql) ? 'array' : 'one'})`,
    );
  }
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

test('raw: a relation aggregate from a raw source reads the real target table (B102)', () => {
  const text = render(
    compileRaw(ctx(), model('user'), sql`select * from users`, {
      where: { posts: { _max: { views: { gt: 3 } } } },
    }).statement,
  ).text;
  assert(
    text.includes(
      'from (select * from users) as "t0" where (select max("t1"."views") > $1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null)',
    ),
    `the aggregate reads posts: ${text}`,
  );
});

// ---------------------- reading other tables (B90) ----------------------

const postsExist = (col: Col, sql_: Sql) =>
  sql_`exists (select 1 from posts where posts.author_id = ${col('id')})`;

test('raw: a $sql predicate that names its reads puts their tables in the footprint', () => {
  const fp: Footprint = new Map();
  const compiled = compileFindMany(ctx({ footprint: fp }), model('user'), {
    select: { id: true },
    where: {
      $sql: [
        (col: Col, sql_: Sql) => sql_`${col('age')} > ${18}`,
        { expr: postsExist, reads: ['post'] },
      ],
    },
  });
  const text = render(compiled.statement).text;
  assert(
    text.includes(
      '(exists (select 1 from posts where posts.author_id = "t0"."id"))',
    ),
    `the entry compiles like a bare builder (${text})`,
  );
  const posts = fp.get('public.posts');
  assert(posts !== undefined, 'the read table joined the footprint');
  assertEq(posts.columns, 'all', 'every column of it');
  assertEq(posts.scopes, 1, 'as one more scope');
  assert(posts.counted, 'and, in a predicate, one that decides rows');

  const without: Footprint = new Map();
  compileFindMany(ctx({ footprint: without }), model('user'), {
    select: { id: true },
    where: { $sql: postsExist },
  });
  assert(
    !without.has('public.posts'),
    'a bare builder names nothing — the contract the reads key exists for',
  );
  // A compile with no footprint (a plain read) still checks the keys.
  assertSql(
    whereSql('user', { $sql: { expr: postsExist, reads: ['post'] } })!,
    '(exists (select 1 from posts where posts.author_id = "t0"."id"))',
    [],
    'no footprint, same statement',
  );
});

test('raw: a malformed $sql entry or an unknown read is refused before any builder runs', () => {
  let ran = false;
  const spy = (_col: Col, sql_: Sql) => {
    ran = true;
    return sql_`true`;
  };
  assertThrowsMessage(
    () => whereSql('user', { $sql: [spy, { expr: postsExist }] }),
    'or { expr, reads }',
    'an object entry without reads',
  );
  assert(!ran, 'the good entry never ran');
  assertThrowsMessage(
    () => whereSql('user', { $sql: { expr: postsExist, reads: ['posts'] } }),
    'user.$sql: `reads` names "posts", which is not a model',
    'a table name is not a model key',
  );
  assertThrowsMessage(
    () => whereSql('user', { $sql: { expr: postsExist, reads: [7] } }),
    '`reads` names 7, which is not a model',
    'a non-string entry',
  );
});

test('raw: $sql order expressions take reads too, and stay count-neutral', () => {
  const orderBy = (reads: unknown) => ({
    $sql: {
      expr: (col: Col, sql_: Sql) =>
        sql_`(select count(*) from posts where posts.author_id = ${col('id')})`,
      dir: 'desc',
      reads,
    },
  });
  for (const reads of ['post', ['post']]) {
    const fp: Footprint = new Map();
    compileFindMany(ctx({ footprint: fp }), model('user'), {
      select: { id: true },
      orderBy: orderBy(reads),
    });
    const posts = fp.get('public.posts');
    assert(posts !== undefined, `reads ${JSON.stringify(reads)} registered`);
    assertEq(posts.columns, 'all', 'every column');
    assert(!posts.counted, 'an order expression never moves the root count');
    assert(posts.placed, 'but it does decide where rows sit');
  }
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        select: { id: true },
        orderBy: orderBy(['nope']),
      }),
    'user.orderBy.$sql: `reads` names "nope", which is not a model',
    'an unknown model',
  );
});

/** The unit fixture with a CustomSql `postCount` on users, configured by
 * `expression`. */
function withPostCount(
  expression: Record<string, unknown>,
): ReturnType<typeof schemaFor> {
  const metadata: CosmoMetadata = structuredClone(METADATA);
  (metadata.models.user.columns as Record<string, unknown>).postCount = {
    column: '',
    pgType: 'int4',
    decode: 'number',
    nullable: false,
    auto: false,
    generated: false,
    custom: 'sql',
  };
  return schemaFor(metadata, {
    user: { expressions: { postCount: expression } },
  } as unknown as RuntimeCustomConfig);
}

test('raw: a CustomSql expression that names its reads puts their tables in the footprint', () => {
  const schema = withPostCount({
    sql: (sql_: Sql) =>
      sql_`(select count(*)::int from posts where posts.author_id = "t0"."id")`,
    reads: ['post'],
  });
  const projected: Footprint = new Map();
  compileFindMany(
    ctx({ schema, footprint: projected }),
    schema.models.user,
    { select: { id: true, postCount: true } },
  );
  const posts = projected.get('public.posts');
  assert(posts !== undefined, 'selecting the column registers what it reads');
  assertEq(posts.columns, 'all', 'every column');
  assert(!posts.counted, 'in the projection it cannot move the root count');

  const filtered: Footprint = new Map();
  compileFindMany(
    ctx({ schema, footprint: filtered }),
    schema.models.user,
    { select: { id: true }, where: { postCount: { gt: 1 } } },
  );
  assert(
    filtered.get('public.posts')?.counted === true,
    'in a predicate it decides rows',
  );

  const bare = withPostCount({
    sql: (sql_: Sql) => sql_`(select count(*)::int from posts)`,
  });
  const unnamed: Footprint = new Map();
  compileFindMany(ctx({ schema: bare, footprint: unnamed }), bare.models.user, {
    select: { id: true, postCount: true },
  });
  assert(!unnamed.has('public.posts'), 'without reads, nothing past the model');
});

test('raw: a CustomSql expression names its own row through col(), qualified to the scope', () => {
  // B93: the inner table shares `id`, so only a qualified reference
  // correlates — and the alias is the use site's, not a fixed one.
  const schema = withPostCount({
    sql: (sql_: Sql, _args: unknown, col: Col) =>
      sql_`(select count(*)::int from posts p where p.author_id = ${
        col('id')
      })`,
    reads: ['post'],
  });
  const root = render(
    compileFindMany(ctx({ schema }), schema.models.user, {
      select: { id: true, postCount: true },
      where: { postCount: { gt: 1 } },
    }).statement,
  );
  const correlated = /p\.author_id = "(t\d)"\."id"/g;
  const rootAliases = [...root.text.matchAll(correlated)].map((m) => m[1]);
  assertEq(rootAliases, ['t0', 't0'], `projection and predicate: ${root.text}`);

  const nested = render(
    compileFindMany(ctx({ schema }), schema.models.post, {
      select: { id: true, author: { select: { postCount: true } } },
    }).statement,
  );
  const nestedAliases = [...nested.text.matchAll(correlated)].map((m) => m[1]);
  assertEq(nestedAliases.length, 1, `one reference: ${nested.text}`);
  assert(
    nestedAliases[0] !== 't0',
    `an included model's own alias, not the root's: ${nested.text}`,
  );
});

test('raw: a CustomSql `reads` naming no model is refused at createClient', () => {
  const sqlOf = (sql_: Sql) => sql_`0`;
  assertThrowsMessage(
    () => withPostCount({ sql: sqlOf, reads: 'post' }),
    'CustomSql column user.postCount: `reads` takes a list of model keys',
    'a bare string',
  );
  assertThrowsMessage(
    () => withPostCount({ sql: sqlOf, reads: ['posts'] }),
    'CustomSql column user.postCount reads posts, which is not a model',
    'a table name',
  );
  assertThrowsMessage(
    () => withPostCount({ sql: sqlOf, reads: [null] }),
    'CustomSql column user.postCount reads null, which is not a model',
    'a non-string',
  );
  // `pure` (B96) is a promise the compiler acts on: it must be a boolean.
  assertThrowsMessage(
    () => withPostCount({ sql: sqlOf, pure: 'yes' }),
    'CustomSql column user.postCount: `pure` takes true or false',
    'a non-boolean pure',
  );
  withPostCount({ sql: sqlOf, pure: false });
});

test('raw: a builder that returns anything but a fragment is refused (B161)', () => {
  // A forgotten tag returned a string, bound as one parameter: `where ($1)`
  // read it as `false`, and every row under NOT.
  const plain = (col: Col) => `${col('name')} = alpha`;
  assertThrowsMessage(
    () => whereSql('user', { NOT: { $sql: plain } }),
    'cosmo: user.$sql returned "[object Promise] = alpha", not a fragment — build it with the `sql` tag it is handed',
    'a where builder',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        orderBy: { $sql: { expr: () => 'name', dir: 'asc' } },
      }),
    'cosmo: user.orderBy.$sql returned "name", not a fragment',
    'an order builder',
  );
  for (const entry of [{ expr: 'name', dir: 'asc' }, null]) {
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('user'), { orderBy: { $sql: entry } }),
      'cosmo: user.orderBy.$sql takes { expr: (col, sql) => sql`…`, dir }, got',
      `an order entry without a builder: ${JSON.stringify(entry)}`,
    );
  }
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('user'), {
        by: ['name'],
        orderBy: { $sql: { expr: 'count(*)', dir: 'asc' } },
      }),
    'cosmo: user.orderBy.$sql takes { expr',
    'a groupBy order entry',
  );
  const schema = withPostCount({ sql: () => '(select 1)' });
  assertThrowsMessage(
    () =>
      compileFindMany(ctx({ schema }), schema.models.user, {
        select: { id: true, postCount: true },
      }),
    'cosmo: CustomSql column user.postCount returned "(select 1)", not a fragment',
    'a CustomSql expression',
  );
});
