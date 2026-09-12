// Read-compiler unit suite: pins the exact single-statement SELECT each
// query shape produces (src/client/compile.ts) — projection, relation
// laterals, soft-delete visibility, i18n fallback, distinct, pagination and
// cursor keysets.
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
import type { Footprint } from '../../src/client/footprint.ts';
import {
  compileCount,
  compileFindMany,
  compileFindOne,
  compileRaw,
} from '../../src/client/compile.ts';

test('read: bare findMany projects every non-internal column', () => {
  assertSql(
    compileFindMany(ctx(), model('tag'), {}).statement,
    'select "t0"."id" as "id", "t0"."label" as "label" from "public"."tags" as "t0"',
    [],
    'bare findMany',
  );
});

test('read: a hidden column is out of the default projection, in on select', () => {
  // specs/hidden-columns.md: the column is physically there (the update
  // pin above lists it) but no default projection reads it — at the root,
  // through `omit`, or inside a relation lateral.
  const bare = compileFindMany(ctx(), model('user'), {}).statement;
  assertEq(
    (bare as unknown as { strings: string[] }).strings.join('?').includes(
      '"secret"',
    ),
    false,
    'bare findMany never reads the hidden column',
  );
  assertSql(
    compileFindOne(ctx(), model('user'), {
      where: { id: 1 },
      select: { id: true, secret: true },
    }).statement,
    'select "t0"."id" as "id", "t0"."secret" as "secret" ' +
      'from "public"."users" as "t0" where "t0"."id" = $1 limit 1',
    [1],
    'select reaches it',
  );
  // It filters and sorts like any column.
  assertSql(
    compileFindMany(ctx(), model('user'), {
      where: { secret: { startsWith: 'sk_' } },
      orderBy: { secret: 'desc' },
      select: { id: true },
    }).statement,
    'select "t0"."id" as "id" from "public"."users" as "t0" ' +
      'where "t0"."secret" like $1 order by "t0"."secret" desc',
    ['sk\\_%'],
    'where + orderBy',
  );
});

test('read: a hidden column stays out of the footprint until selected', () => {
  // specs/hidden-columns.md "Live queries": the statement never reads the
  // column, so it is not in the read set a mark is matched against — a
  // transaction touching only it leaves a default subscription alone.
  const bare: Footprint = new Map();
  compileFindMany(ctx({ footprint: bare }), model('user'), {});
  const users = bare.get('public.users')!;
  assert(users.columns !== 'all', 'the read set is knowable');
  assertEq(
    (users.columns as Set<string>).has('secret'),
    false,
    'a default projection never footprints the hidden column',
  );
  const selected: Footprint = new Map();
  compileFindMany(ctx({ footprint: selected }), model('user'), {
    select: { id: true, secret: true },
  });
  assertEq(
    ((selected.get('public.users')!).columns as Set<string>).has('secret'),
    true,
    'selecting it puts it in the read set',
  );
});

test('read: select + where + orderBy + page/pageSize compose', () => {
  const compiled = compileFindMany(ctx(), model('user'), {
    select: { id: true, email: true },
    where: { active: true },
    orderBy: { createdAt: 'desc', id: 'asc' },
    page: 2,
    pageSize: 10,
  });
  assertSql(
    compiled.statement,
    'select "t0"."id" as "id", "t0"."email" as "email" from "public"."users" as "t0" ' +
      'where "t0"."active" = $1 order by "t0"."created_at" desc, "t0"."id" asc limit $2 offset $3',
    [true, 10, 10],
    'paged findMany',
  );
  assertEq(compiled.reversed, false, 'not reversed');
});

test('read: omit drops columns from the default projection', () => {
  assertSql(
    compileFindMany(ctx(), model('tag'), { omit: { label: true } }).statement,
    'select "t0"."id" as "id" from "public"."tags" as "t0"',
    [],
    'omit',
  );
});

test('read: nulls ordering renders the suffix', () => {
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true },
      orderBy: { age: { dir: 'desc', nulls: 'last' } },
    }).statement,
    'select "t0"."id" as "id" from "public"."users" as "t0" order by "t0"."age" desc nulls last',
    [],
    'nulls last',
  );
});

test('read: to-one relation ordering becomes a correlated subquery', () => {
  assertSql(
    compileFindMany(ctx(), model('post'), {
      select: { id: true },
      orderBy: { author: { email: 'asc' } },
    }).statement,
    'select "t0"."id" as "id" from "public"."posts" as "t0" where "t0"."deleted_at" is null ' +
      'order by (select "t1"."email" from "public"."users" as "t1" where "t0"."author_id" = "t1"."id" limit 1) asc',
    [],
    'relation order',
  );
});

test('read: include embeds the relation as an ordered jsonb lateral', () => {
  assertSql(
    compileFindOne(ctx(), model('user'), {
      where: { id: 1 },
      select: {
        id: true,
        posts: {
          select: { title: true },
          where: { published: true },
          orderBy: { id: 'asc' },
        },
      },
    }).statement,
    'select "t0"."id" as "id", "r2".v as "posts" from "public"."users" as "t0" ' +
      'left join lateral (select coalesce(jsonb_agg(sub.j order by sub."__o0" asc), \'[]\'::jsonb) as v ' +
      'from (select jsonb_build_object($1::text, "t1"."title") as j, "t1"."id" as "__o0" ' +
      'from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null ' +
      'and "t1"."published" = $2 order by "t1"."id" asc) as sub) as "r2" on true ' +
      'where "t0"."id" = $3 limit 1',
    ['title', true, 1],
    'include',
  );
});

test('read: soft-delete visibility — default, onlyDeleted, withDeleted', () => {
  const projection = 'select "t0"."id" as "id" from "public"."posts" as "t0"';
  assertSql(
    compileFindMany(ctx(), model('post'), { select: { id: true } }).statement,
    `${projection} where "t0"."deleted_at" is null`,
    [],
    'default hides deleted',
  );
  assertSql(
    compileFindMany(ctx(), model('post'), {
      select: { id: true },
      onlyDeleted: true,
    })
      .statement,
    `${projection} where "t0"."deleted_at" is not null`,
    [],
    'onlyDeleted',
  );
  assertSql(
    compileFindMany(ctx(), model('post'), {
      select: { id: true },
      withDeleted: true,
    })
      .statement,
    projection,
    [],
    'withDeleted lifts the filter',
  );
});

test('read: translated columns route through the i18n fallback lateral', () => {
  assertSql(
    compileFindMany(ctx({ lang: 'de', defaultLang: 'en' }), model('article'), {
      select: { id: true, title: true },
    }).statement,
    'select "t0"."id" as "id", "t0_i18n"."title" as "title" from "public"."articles" as "t0" ' +
      'left join lateral (select s.* from "public"."article_i18n" as s where s."article_id" = "t0"."id" ' +
      'order by case when s."lang" = $1 then 0 when s."lang" = $2 then 1 else 2 end, s."lang" limit 1) ' +
      'as "t0_i18n" on true',
    ['de', 'en'],
    'i18n lateral',
  );
});

test('read: untouched shadow columns leave the lateral out', () => {
  assertSql(
    compileFindMany(ctx({ lang: 'de' }), model('article'), {
      select: { id: true, slug: true },
    }).statement,
    'select "t0"."id" as "id", "t0"."slug" as "slug" from "public"."articles" as "t0"',
    [],
    'no shadow read, no lateral',
  );
});

test('read: distinct wraps in DISTINCT ON with restored outer order', () => {
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true, name: true },
      distinct: ['name'],
      orderBy: { id: 'desc' },
      pageSize: 3,
    }).statement,
    'select * from (select distinct on ("t0"."name") "t0"."id" as "id", "t0"."name" as "name", ' +
      '"t0"."id" as "__o0" from "public"."users" as "t0" order by "t0"."name", "t0"."id" desc) as d ' +
      'order by d."__o0" desc limit $1',
    [3],
    'distinct',
  );
});

test('read: _count projects a count lateral per list relation', () => {
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true, _count: true },
    }).statement,
    'select "t0"."id" as "id", "c2".n as "__cnt_posts" from "public"."users" as "t0" ' +
      'left join lateral (select count(*) as n from "public"."posts" as "t1" ' +
      'where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null) as "c2" on true',
    [],
    '_count',
  );
});

test('read: pageSize 0 embed is a constant empty array, no lateral', () => {
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true, posts: { pageSize: 0 } },
    }).statement,
    'select "t0"."id" as "id", \'[]\'::jsonb as "posts" from "public"."users" as "t0"',
    [],
    'pageSize 0',
  );
});

test('read: count compiles to a single COUNT(*) with the same predicates', () => {
  assertSql(
    compileCount(ctx(), model('user'), { where: { age: { gte: 18 } } }),
    'select count(*) as n from "public"."users" as "t0" where "t0"."age" >= $1',
    [18],
    'count',
  );
});

test('read: cursor pagination builds the inclusive keyset anchor', () => {
  const compiled = compileFindMany(ctx(), model('user'), {
    cursor: { id: 5 },
    take: 2,
    orderBy: { id: 'asc' },
  });
  const anchor =
    '(select "t1"."id" from "public"."users" as "t1" where "t1"."id" = $';
  assertSql(
    compiled.statement,
    'select "t0"."id" as "id", "t0"."email" as "email", "t0"."name" as "name", "t0"."age" as "age", ' +
      '"t0"."active" as "active", "t0"."role" as "role", "t0"."tags" as "tags", ' +
      '"t0"."profile" as "profile", "t0"."created_at" as "createdAt" from "public"."users" as "t0" ' +
      `where ((("t0"."id" > ${anchor}1 limit 1) or ` +
      `("t0"."id" is null and ${anchor}2 limit 1) is not null))) or ` +
      `("t0"."id" is not distinct from ${anchor}3 limit 1))) ` +
      'order by "t0"."id" asc limit $4',
    [5, 5, 5, 2],
    'forward cursor',
  );
  assertEq(compiled.reversed, false, 'forward is not reversed');
});

test('read: negative take flips the walk and reports reversed', () => {
  const compiled = compileFindMany(ctx(), model('user'), {
    cursor: { id: 5 },
    take: -2,
    orderBy: { id: 'asc' },
  });
  const anchor =
    '(select "t1"."id" from "public"."users" as "t1" where "t1"."id" = $';
  assertSql(
    compiled.statement,
    'select "t0"."id" as "id", "t0"."email" as "email", "t0"."name" as "name", "t0"."age" as "age", ' +
      '"t0"."active" as "active", "t0"."role" as "role", "t0"."tags" as "tags", ' +
      '"t0"."profile" as "profile", "t0"."created_at" as "createdAt" from "public"."users" as "t0" ' +
      `where ((("t0"."id" < ${anchor}1 limit 1) or ` +
      `(${anchor}2 limit 1) is null and "t0"."id" is not null))) or ` +
      `("t0"."id" is not distinct from ${anchor}3 limit 1))) ` +
      'order by "t0"."id" desc limit $4',
    [5, 5, 5, 2],
    'reversed cursor',
  );
  assertEq(compiled.reversed, true, 'reversed flag');
});

// ---------------------- rejection paths ----------------------

test('read: page without pageSize is rejected', () => {
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('user'), { page: 2 }),
    '`page` requires `pageSize`',
    'page without pageSize',
  );
});

test('read: cursor take must be a non-zero integer', () => {
  for (const take of [0, 1.5, undefined]) {
    assertThrowsMessage(
      () =>
        compileFindMany(ctx(), model('user'), {
          cursor: { id: 1 },
          take,
          orderBy: { id: 'asc' },
        }),
      'cursor `take` must be a non-zero integer',
      `take ${take}`,
    );
  }
});

test('read: cursor pagination rejects PK-less models', () => {
  const schema = schemaFor({
    ...METADATA,
    models: {
      ...METADATA.models,
      log: {
        table: 'logs',
        schema: 'public',
        kind: 'table',
        columns: {
          at: {
            column: 'at',
            pgType: 'timestamp with time zone',
            decode: 'date',
            nullable: false,
            auto: false,
            generated: false,
          },
        },
        primaryKey: [],
        uniques: {},
        relations: {},
        replicaIdentity: 'nothing',
      },
    },
  });
  assertThrowsMessage(
    () =>
      compileFindMany(ctx({ schema }), schema.models.log, {
        cursor: { at: new Date(0) },
        take: 1,
        orderBy: { at: 'asc' },
      }),
    "model 'log' has no primary key — cursor pagination needs row identity",
    'cursor without PK',
  );
});

test('read: _count rejects non-list relations', () => {
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('post'), {
        select: { id: true, _count: { select: { author: true } } },
      }),
    "_count needs a list relation, got 'post.author'",
    '_count on belongsTo',
  );
});

test('read: invalid sort direction is rejected', () => {
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        select: { id: true },
        orderBy: { id: 'sideways' },
      }),
    'invalid sort direction',
    'bad direction',
  );
});

// ---------------------- row locking (specs/row-locking.md) ----------------

test('lock: a read appends the locking clause after its limits, naming the root only', () => {
  assertSql(
    compileFindMany(ctx(), model('tag'), { where: { id: 1 }, lock: 'update' })
      .statement,
    'select "t0"."id" as "id", "t0"."label" as "label" from "public"."tags" as "t0" ' +
      'where "t0"."id" = $1 for update of "t0"',
    [1],
    'bare mode',
  );
  assertSql(
    compileFindMany(ctx(), model('tag'), {
      orderBy: { id: 'asc' },
      page: 2,
      pageSize: 5,
      lock: { mode: 'no key update', skipLocked: true },
    }).statement,
    'select "t0"."id" as "id", "t0"."label" as "label" from "public"."tags" as "t0" ' +
      'order by "t0"."id" asc limit $1 offset $2 for no key update of "t0" skip locked',
    [5, 5],
    'skip locked after the page limits',
  );
  assertSql(
    compileFindOne(ctx(), model('tag'), {
      where: { id: 1 },
      lock: { mode: 'share', nowait: true },
    }).statement,
    'select "t0"."id" as "id", "t0"."label" as "label" from "public"."tags" as "t0" ' +
      'where "t0"."id" = $1 limit 1 for share of "t0" nowait',
    [1],
    'findOne nowait',
  );
  // Includes are the nullable side of a LEFT JOIN LATERAL, which Postgres
  // refuses to lock — the clause names the root alone.
  const included = render(
    compileFindMany(ctx(), model('user'), {
      include: { posts: { select: { id: true } } },
      lock: 'key share',
    }).statement,
  ).text;
  assert(
    included.includes('left join lateral') &&
      included.endsWith('for key share of "t0"'),
    `root-only lock: ${included}`,
  );
  const cursor = render(
    compileFindMany(ctx(), model('tag'), {
      cursor: { id: 3 },
      take: 2,
      orderBy: { id: 'asc' },
      lock: 'update',
    }).statement,
  ).text;
  assert(
    cursor.endsWith('order by "t0"."id" asc limit $4 for update of "t0"'),
    `cursor form: ${cursor}`,
  );
});

test('lock: the guards the type layer never-blocks are runtime errors', () => {
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('tag'), { lock: 'exclusive' }),
    'mode must be one of',
    'unknown mode',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('tag'), {
        lock: 'update',
        distinct: ['label'],
      }),
    'cannot be combined with `distinct`',
    'distinct',
  );
  assertThrowsMessage(
    () =>
      compileFindOne(ctx(), model('tag'), {
        lock: { mode: 'update', skipLocked: true, nowait: true },
      }),
    'not both',
    'both wait policies',
  );
  assertThrowsMessage(
    () =>
      compileRaw(ctx(), model('tag'), ctx().sql`select 1`, { lock: 'update' }),
    'not available on $raw',
    '$raw',
  );
});
