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
  compileLiveCursor,
  compileRaw,
} from '../../src/client/compile.ts';

type Rec = Record<string, unknown>;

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

test('read: a NULLS clause on a NOT NULL column is dropped (B240)', () => {
  // `desc nulls last` over a column with no NULLs orders the same as
  // `desc`, and only `desc` matches an index on it.
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true },
      orderBy: { createdAt: { dir: 'desc', nulls: 'last' } },
    }).statement,
    'select "t0"."id" as "id" from "public"."users" as "t0" order by "t0"."created_at" desc',
    [],
    'not null: no clause',
  );
  // Through a to-one hop the subquery is NULL when the row is missing,
  // whatever the column: the clause stays.
  const hop = compileFindMany(ctx(), model('post'), {
    select: { id: true },
    orderBy: { author: { createdAt: { dir: 'asc', nulls: 'first' } } },
  }).statement;
  assertEq(
    render(hop).text.endsWith('asc nulls first'),
    true,
    'to-one hop keeps it',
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
    // Window first (B282): the row is chosen, then the lateral runs for it.
    'select "t0"."id" as "id", "r2".v as "posts" from (select "t0".* from "public"."users" as "t0" ' +
      'where "t0"."id" = $1 limit 1) as "t0" ' +
      'left join lateral (select coalesce(jsonb_agg(sub.j order by sub."__o0" asc), \'[]\'::jsonb) as v ' +
      'from (select jsonb_build_object($2::text, "t1"."title") as j, "t1"."id" as "__o0" ' +
      'from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null ' +
      'and "t1"."published" = $3 order by "t1"."id" asc) as sub) as "r2" on true',
    [1, 'title', true],
    'include',
  );
});

test('read: a bounded page with laterals is chosen before they run (B282)', () => {
  const include = {
    select: { id: true, _count: { select: { posts: true } } },
    orderBy: { name: 'desc' },
    pageSize: 20,
  };
  assertSql(
    compileFindMany(ctx(), model('user'), include).statement,
    'select "t0"."id" as "id", "c2".n as "__cnt_posts" ' +
      'from (select "t0".*, "t0"."name" as "__o0" from "public"."users" as "t0" ' +
      'order by "t0"."name" desc limit $1) as "t0" ' +
      'left join lateral (select count(*) as n from "public"."posts" as "t1" ' +
      'where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null) as "c2" on true ' +
      'order by "t0"."__o0" desc',
    [20],
    'page',
  );
  // No bound, or no lateral: today's single-level text.
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true },
      orderBy: { name: 'desc' },
      pageSize: 20,
    }).statement,
    'select "t0"."id" as "id" from "public"."users" as "t0" order by "t0"."name" desc limit $1',
    [20],
    'no lateral',
  );
  // `lock` names the table: the single level keeps it.
  const locked = render(
    compileFindMany(ctx(), model('user'), { ...include, lock: 'update' })
      .statement,
  ).text;
  assert(
    locked.includes('from "public"."users" as "t0" left join lateral') &&
      locked.endsWith('for update of "t0"'),
    `lock: ${locked}`,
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

test('read: a cursor skip reads the anchor through the i18n lateral (B112)', () => {
  const text = render(
    compileFindMany(ctx({ lang: 'de' }), model('article'), {
      select: { id: true },
      cursor: { id: 1 },
      take: 2,
      skip: 1,
      where: { title: 'Hallo' },
      orderBy: { id: 'asc' },
    }).statement,
  ).text;
  const offset = text.slice(text.indexOf(' offset '));
  assert(
    offset.includes('from "public"."articles" as "t3" left join lateral') &&
      offset.includes('"t3_i18n"."title" = '),
    offset,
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
  // A NOT NULL key compares with a bare operator, which the primary key's
  // index serves as an index condition (B234).
  assertSql(
    compiled.statement,
    'select "t0"."id" as "id", "t0"."email" as "email", "t0"."name" as "name", "t0"."age" as "age", ' +
      '"t0"."active" as "active", "t0"."role" as "role", "t0"."tags" as "tags", ' +
      '"t0"."profile" as "profile", "t0"."created_at"::text as "createdAt" from "public"."users" as "t0" ' +
      `where ("t0"."id" >= ${anchor}1 limit 1) ` +
      // A missing anchor is an empty page, whatever the order (B397).
      'and exists (select 1 from "public"."users" as "t2" where "t2"."id" = $2 limit 1)) ' +
      'order by "t0"."id" asc limit $3',
    [5, 5, 2],
    'forward cursor',
  );
  assertEq(compiled.reversed, false, 'forward is not reversed');
});

test('read: a cursor order ends in the primary key, and its keyset is sargable (B234)', () => {
  const where = (orderBy: Rec) => {
    const text = render(
      compileFindMany(ctx(), model('user'), {
        select: { id: true },
        cursor: { id: 5 },
        take: 2,
        orderBy,
      }).statement,
    ).text;
    return text.slice(text.indexOf(' where ') + 7);
  };
  // Each key's anchor is one subquery (alias `t<k>`), bound once per use.
  const at = (column: string, n: number, k = n) =>
    `(select "t${k}"."${column}" from "public"."users" as "t${k}" where "t${k}"."id" = $${n} limit 1)`;
  // Every row keyset is gated on its anchor existing (B397).
  const gated = (keyset: string, k: number, n: number) =>
    `(${keyset} and exists (select 1 from "public"."users" as "t${k}" where "t${k}"."id" = $${n} limit 1))`;
  // One direction over NOT NULL keys: a row comparison, the tiebreaker
  // taking the last key's direction so one index scan serves it.
  assertEq(
    where({ createdAt: 'desc' }),
    `${
      gated(
        `("t0"."created_at", "t0"."id") <= (${at('created_at', 1)}, ${
          at('id', 2)
        })`,
        3,
        3,
      )
    } order by "t0"."created_at" desc, "t0"."id" desc limit $4`,
    'row comparison',
  );
  // Mixed directions: the expanded form, led by a sargable bound on the
  // first key.
  assertEq(
    where({ active: 'asc', email: 'desc' }),
    `${
      gated(
        `("t0"."active" >= ${at('active', 1, 1)} and (("t0"."active" > ${
          at('active', 2, 1)
        }) or ("t0"."active" = ${at('active', 3, 1)} and "t0"."email" < ${
          at('email', 4, 2)
        }) or ("t0"."active" = ${at('active', 5, 1)} and "t0"."email" = ${
          at('email', 6, 2)
        } and "t0"."id" < ${at('id', 7, 3)}) or ("t0"."active" = ${
          at('active', 8, 1)
        } and "t0"."email" = ${at('email', 9, 2)} and "t0"."id" = ${
          at('id', 10, 3)
        })))`,
        4,
        11,
      )
    } order by "t0"."active" asc, "t0"."email" desc, "t0"."id" desc limit $12`,
    'mixed directions',
  );
  // A nullable lead keeps the null-aware disjunction, with no bound.
  const nullable = where({ age: 'asc' });
  assert(
    nullable.startsWith('(((("t0"."age" > ') &&
      nullable.includes('"t0"."age" is null and') &&
      nullable.includes('"t0"."age" is not distinct from') &&
      nullable.endsWith('order by "t0"."age" asc, "t0"."id" asc limit $8'),
    `nullable lead: ${nullable}`,
  );
  // An empty to-one order ends in nothing: the key goes on ascending.
  const empty = render(
    compileFindMany(ctx(), model('post'), {
      select: { id: true },
      cursor: { id: 5 },
      take: 2,
      orderBy: { author: {} },
    }).statement,
  ).text;
  assert(empty.endsWith('order by "t0"."id" asc limit $3'), empty);
  // The key already in the order is not appended again.
  assert(
    where({ id: 'desc', createdAt: 'asc' }).endsWith(
      'order by "t0"."id" desc, "t0"."created_at" asc limit $8',
    ),
    'no second id',
  );
});

// B275: a cursor anchored on values — the walk's keys, then the primary
// key — compares against them as typed parameters, and excludes them: a token
// an API handed out survives its row being deleted.
test('read: a value cursor anchors on its values, exclusive (B275)', () => {
  const where = (query: Rec) => {
    const { text, params } = render(
      compileFindMany(ctx(), model('user'), {
        select: { id: true },
        take: 2,
        ...query,
      }).statement,
    );
    return [text.slice(text.indexOf(' where ') + 7), params];
  };
  assertEq(
    where({
      orderBy: { createdAt: 'desc' },
      cursor: { after: { createdAt: new Date('2026-01-01T00:00:00Z'), id: 5 } },
    }),
    [
      '("t0"."created_at", "t0"."id") < ($1::timestamp with time zone, ($2)::integer) order by "t0"."created_at" desc, "t0"."id" desc limit $3',
      ['2026-01-01T00:00:00.000Z', 5, 2],
    ],
    'a row comparison, strict',
  );
  // A NULL anchor on a nullable key: the null-aware disjunction, without
  // the "equal on every key" branch an inclusive anchor has.
  assertEq(
    where({ orderBy: { age: 'asc' }, cursor: { after: { age: null, id: 5 } } }),
    [
      '((("t0"."age" > ($1)::integer or ("t0"."age" is null and ($2)::integer is not null))) or ("t0"."age" is not distinct from ($3)::integer and "t0"."id" > ($4)::integer)) order by "t0"."age" asc, "t0"."id" asc limit $5',
      [null, null, null, 5, 2],
    ],
    'nullable key',
  );
  for (
    const [query, message] of [
      [
        { orderBy: { age: 'asc' }, cursor: { after: { id: 5 } } },
        '`cursor.after` takes a value for every key of the order and the primary key (age, id), got id',
      ],
      [
        { orderBy: { age: 'asc' }, cursor: { after: {} } },
        'the primary key (age, id), got nothing',
      ],
      [
        {
          orderBy: { age: 'asc' },
          cursor: { after: { age: 1, id: 5 } },
          skip: 1,
        },
        '`cursor.after` takes no `skip`',
      ],
      [
        { orderBy: { id: 'asc' }, cursor: { after: { id: null } } },
        '`cursor.after.id` is null, which id never is',
      ],
      [
        { orderBy: { id: 'asc' }, cursor: { after: { id: undefined } } },
        '`cursor.after.id` is undefined',
      ],
    ] as [Rec, string][]
  ) {
    assertThrowsMessage(() => where(query), message, message);
  }
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('post'), {
        take: 2,
        orderBy: { author: { name: 'asc' } },
        cursor: { after: { id: 1 } },
      }),
    "`cursor.after` needs an order over the model's own columns — `orderBy.author` is not one",
    'a relation order',
  );
});

test('read: a cursor skip counts the anchor only when the query sees it (B112)', () => {
  const compiled = compileFindMany(ctx(), model('post'), {
    select: { id: true },
    cursor: { id: 10 },
    take: 3,
    skip: 1,
    where: { title: { startsWith: 'a' } },
    orderBy: { id: 'asc' },
  });
  const text = render(compiled.statement).text;
  const offset = text.slice(text.indexOf(' offset '));
  assertEq(
    offset,
    ' offset ($5 - (not exists(select 1 from "public"."posts" as "t3" where "t3"."id" = $6 and "t3"."deleted_at" is null and "t3"."title" like $7))::int)',
    'the anchor’s visibility: soft-delete and where',
  );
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
      '"t0"."profile" as "profile", "t0"."created_at"::text as "createdAt" from "public"."users" as "t0" ' +
      `where ("t0"."id" <= ${anchor}1 limit 1) ` +
      'and exists (select 1 from "public"."users" as "t2" where "t2"."id" = $2 limit 1)) ' +
      'order by "t0"."id" desc limit $3',
    [5, 5, 2],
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
    "`orderBy.id` must be 'asc', 'desc' or { dir, nulls }, got \"sideways\"",
    'bad direction',
  );
  // `null` and a direction object with no `dir` both used to reach a
  // property read and die as a TypeError.
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('user'), { orderBy: { id: null } }),
    "`orderBy.id` must be 'asc', 'desc' or { dir, nulls }, got null",
    'null direction',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        orderBy: { id: { nulls: 'first' } },
      }),
    "`orderBy.id` must be 'asc', 'desc' or { dir, nulls }, got an object",
    'a direction object still needs a direction',
  );
  // `nulls` reaches SQL as a bare word: a wrong one would be a syntax
  // error from the database, not a wrong sort.
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        orderBy: { id: { dir: 'asc', nulls: 'up' } },
      }),
    "`orderBy.id.nulls` must be 'first' or 'last', got \"up\"",
    'bad nulls',
  );
});

test('read: a relation in orderBy is ordered by the shape it has', () => {
  // A to-many has no single row to read a column from, and a to-one given
  // a direction used to recurse into the string's own indices and report
  // `unknown column user.0` (B69).
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('user'), { orderBy: { posts: 'asc' } }),
    "`orderBy.posts` is a to-many relation — order by its size or an aggregate of one column, `{ posts: { _count: 'asc' } }` / `{ posts: { _avg: { <column>: 'desc' } } }`, got \"asc\"",
    'to-many given a direction',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        orderBy: { posts: { title: 'asc' } },
      }),
    '`orderBy.posts` is a to-many relation — order by its size',
    'to-many given a column',
  );
  // An extra key beside `_count` was silently dropped.
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        orderBy: { posts: { _count: 'asc', title: 'asc' } },
      }),
    '`orderBy.posts` is a to-many relation — order by its size',
    'to-many with _count and more',
  );
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('post'), { orderBy: { author: 'asc' } }),
    '`orderBy.author` is a relation — order by one of its columns, `{ author: { <column>: \'asc\' } }`, got "asc"',
    'to-one given a direction',
  );
  // …and the shapes that do compile still do.
  assertEq(
    typeof compileFindMany(ctx(), model('user'), {
      orderBy: { posts: { _count: 'asc' } },
    }).statement,
    'object',
    'to-many by _count compiles',
  );
  assertEq(
    typeof compileFindMany(ctx(), model('post'), {
      orderBy: { author: { name: 'desc' } },
    }).statement,
    'object',
    'to-one by a column compiles',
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
    cursor.endsWith('order by "t0"."id" asc limit $3 for update of "t0"'),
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

test('read: an embed window is a whole number — B65', () => {
  // The top level is checked at intake (model + verb in the message); an
  // embed's window reaches the compiler unchecked, and a negative or
  // fractional one used to arrive at the driver as 2201W/2201X or a
  // silently wrong page.
  const rows: [label: string, query: Rec, expected: string][] = [
    [
      'negative embed pageSize',
      { include: { posts: { pageSize: -1 } } },
      'cosmo: `include.posts.pageSize` must be a non-negative integer, got -1',
    ],
    [
      'fractional embed pageSize',
      { include: { posts: { pageSize: 1.5 } } },
      'cosmo: `include.posts.pageSize` must be a non-negative integer, got 1.5',
    ],
    [
      'a string embed window',
      { include: { posts: { pageSize: '5' } } },
      'cosmo: `include.posts.pageSize` must be a non-negative integer, got "5"',
    ],
    [
      'embed page 0',
      { include: { posts: { page: 0, pageSize: 5 } } },
      'cosmo: `include.posts.page` must be a positive integer, got 0',
    ],
    [
      'the root window through the compiler',
      { page: -1, pageSize: 10 },
      'cosmo: `page` must be a positive integer, got -1',
    ],
    [
      'a NaN window',
      { pageSize: NaN },
      'cosmo: `pageSize` must be a non-negative integer, got NaN',
    ],
  ];
  for (const [label, query, expected] of rows) {
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('user'), query),
      expected,
      label,
    );
  }
  // pageSize 0 stays the empty window an embed spells to read no rows.
  assertSql(
    compileFindMany(ctx(), model('user'), {
      select: { id: true, posts: { pageSize: 0 } },
    }).statement,
    'select "t0"."id" as "id", \'[]\'::jsonb as "posts" from "public"."users" as "t0"',
    [],
    'pageSize 0 embed',
  );
});

test('read: the cursor is the primary key, and orderBy is not optional — B67', () => {
  // specs/pagination.md: `orderBy` is "required in cursor mode" ("without a
  // stable order a cursor silently skips/repeats rows") and the cursor is
  // "exactly the primary key", "plain (`{ id: 42 }`), not operator
  // objects". The runtime read all three without looking: a missing
  // orderBy died in Object.entries, an empty one in `Reduce of empty
  // array`, and a cursor naming a non-key column anchored on an arbitrary
  // row of that value and paged from it.
  const rows: [label: string, query: Rec, expected: string][] = [
    [
      'no orderBy at all',
      { cursor: { id: 1 }, take: 5 },
      'cosmo: user.findMany: cursor pagination needs a non-empty `orderBy`, got undefined',
    ],
    [
      'an empty orderBy',
      { cursor: { id: 1 }, take: 5, orderBy: {} },
      'cosmo: user.findMany: cursor pagination needs a non-empty `orderBy`, got an object',
    ],
    [
      'an orderBy whose only key is undefined',
      { cursor: { id: 1 }, take: 5, orderBy: { id: undefined } },
      'cosmo: user.findMany: cursor pagination needs a non-empty `orderBy`',
    ],
    [
      'orderBy: []',
      { cursor: { id: 1 }, take: 5, orderBy: [] },
      'cosmo: user.findMany: cursor pagination needs a non-empty `orderBy`',
    ],
    [
      'orderBy: null',
      { cursor: { id: 1 }, take: 5, orderBy: null },
      'cosmo: user.findMany: cursor pagination needs a non-empty `orderBy`, got null',
    ],
    [
      'an empty cursor',
      { cursor: {}, take: 5, orderBy: { id: 'asc' } },
      'cosmo: user.findMany: `cursor` must be exactly the primary key (id), got nothing',
    ],
    [
      'a non-key cursor — the silent one: it anchored on an arbitrary row',
      { cursor: { name: 'A' }, take: 5, orderBy: { id: 'asc' } },
      'cosmo: user.findMany: `cursor` must be exactly the primary key (id), got name',
    ],
    [
      'a unique-but-not-primary-key cursor',
      { cursor: { email: 'x' }, take: 5, orderBy: { id: 'asc' } },
      'cosmo: user.findMany: `cursor` must be exactly the primary key (id), got email',
    ],
    [
      'the primary key plus a filter',
      { cursor: { id: 1, name: 'A' }, take: 5, orderBy: { id: 'asc' } },
      'extra conditions belong in `where`',
    ],
    [
      'a string cursor — used to report `unknown column user.0`',
      { cursor: '1', take: 5, orderBy: { id: 'asc' } },
      'cosmo: user.findMany: `cursor` must be an object, got "1"',
    ],
    [
      'a null cursor',
      { cursor: null, take: 5, orderBy: { id: 'asc' } },
      'cosmo: user.findMany: `cursor` must be an object, got null',
    ],
    [
      'an operator object for a key value',
      { cursor: { id: { gt: 1 } }, take: 5, orderBy: { id: 'asc' } },
      'cosmo: user.findMany: `cursor.id` must be a plain primary-key value, got an object',
    ],
    [
      'a null key value',
      { cursor: { id: null }, take: 5, orderBy: { id: 'asc' } },
      'cosmo: user.findMany: `cursor.id` must be a plain primary-key value, got null',
    ],
    [
      'a negative skip',
      { cursor: { id: 1 }, take: 5, skip: -1, orderBy: { id: 'asc' } },
      'cosmo: `skip` must be a non-negative integer, got -1',
    ],
  ];
  for (const [label, query, expected] of rows) {
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('user'), query),
      expected,
      label,
    );
  }
  // A composite key names every column it is missing.
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('postTag'), {
        cursor: { postId: 1 },
        take: 5,
        orderBy: { postId: 'asc' },
      }),
    'cosmo: postTag.findMany: `cursor` must be exactly the primary key (postId, tagId), got postId',
    'partial composite cursor',
  );
  // The live walk reads the same inputs through the same check.
  assertThrowsMessage(
    () =>
      compileLiveCursor(ctx(), model('user'), {
        cursor: { name: 'A' },
        take: 5,
        orderBy: { id: 'asc' },
      }),
    'cosmo: user.findMany: `cursor` must be exactly the primary key (id), got name',
    'live cursor',
  );
  assertThrowsMessage(
    () =>
      compileLiveCursor(ctx(), model('user'), {
        cursor: { id: 1 },
        take: 5,
        orderBy: { $sql: { expr: () => 1, dir: 'asc' } },
      }),
    'cursor pagination cannot order by a $sql expression',
    'live cursor raw order',
  );
});

test('read: a selection value is true, false or an argument object — B66', () => {
  // `select: { id: false }` is Prisma's own idiom for "leave this out", and
  // the runtime selected the column: `selectionOf` looked at the key and
  // never at the value. So did `5`, `'yes'`, `{}` and `null`. `false` is
  // dropped at intake now (B342, unselected_test.ts); the rest are refused.
  const rows: [label: string, query: Rec, expected: string][] = [
    [
      'a truthy string',
      { select: { id: 'yes' } },
      'cosmo: user: `select.id` must be true, false or an argument object, got "yes"',
    ],
    [
      'a number',
      { select: { id: 5 } },
      'cosmo: user: `select.id` must be true, false or an argument object, got 5',
    ],
    [
      'null',
      { select: { id: null } },
      'cosmo: user: `select.id` must be true, false or an argument object, got null',
    ],
    [
      'a relation given a number',
      { include: { posts: 5 } },
      'cosmo: user: `include.posts` must be true, false or an argument object, got 5',
    ],
    [
      'a nested selection value',
      { include: { posts: { select: { title: 0 } } } },
      'cosmo: post: `include.posts.select.title` must be true, false or an argument object, got 0',
    ],
    [
      'select beside include — the include used to be dropped',
      { select: { id: true }, include: { posts: true } },
      'cosmo: user: `select` and `include` are mutually exclusive',
    ],
    [
      'select beside omit',
      { select: { id: true }, omit: { name: true } },
      'cosmo: user: `select` and `omit` are mutually exclusive',
    ],
    [
      'an omit flag that is not a flag',
      { omit: { name: 'yes' } },
      'cosmo: user: `omit.name` must be true or false, got "yes"',
    ],
    [
      'an omit naming no column still says so',
      { omit: { nope: 1 } },
      'cosmo: unknown column user.nope',
    ],
  ];
  for (const [label, query, expected] of rows) {
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('user'), query),
      expected,
      label,
    );
  }
  // `omit: { x: false }` keeps the column — a flag read as a flag.
  assert(
    render(
      compileFindMany(ctx(), model('user'), { omit: { name: false } })
        .statement,
    ).text.includes('"name"'),
    'omit: false keeps the column',
  );
});

test("read: a relation argument's keys are the ones its kind takes — B66", () => {
  const rows: [label: string, query: Rec, expected: string][] = [
    [
      'limit is not an embed knob — the window is page/pageSize',
      { include: { posts: { limit: 5 } } },
      "cosmo: user: `include.posts` has no option 'limit'",
    ],
    [
      'take is top-level cursor vocabulary',
      { include: { posts: { take: 5 } } },
      "cosmo: user: `include.posts` has no option 'take'",
    ],
    [
      'a typo in an embed option',
      { include: { posts: { wher: { id: 1 } } } },
      "cosmo: user: `include.posts` has no option 'wher' (did you mean 'where'?)",
    ],
    [
      'lang is inherited, never respelled nested',
      { include: { posts: { lang: 'bn' } } },
      "cosmo: user: `include.posts` has no option 'lang'",
    ],
    [
      'a to-one embed has no window at all',
      { include: { author: { pageSize: 5 } } },
      "cosmo: post: `include.author` has no option 'pageSize' — a to-one embed takes select, omit, include, withDeleted, onlyDeleted",
    ],
    [
      'a select-side relation argument is checked the same way',
      { select: { id: true, posts: { nope: true } } },
      "cosmo: user: `select.posts` has no option 'nope'",
    ],
  ];
  for (const [label, query, expected] of rows) {
    assertThrowsMessage(
      () =>
        compileFindMany(
          ctx(),
          model(label.includes('to-one') ? 'post' : 'user'),
          query,
        ),
      expected,
      label,
    );
  }
});

test('read: _count takes true or { select } — B66', () => {
  const rows: [label: string, query: Rec, expected: string][] = [
    [
      'an empty _count object used to die in Object.entries',
      { select: { _count: {} } },
      'cosmo: user: `select._count` must be true or { select: { <relation>: true } }, got an object',
    ],
    [
      'a _count string',
      { include: { _count: 'posts' } },
      'cosmo: user: `include._count` must be true or { select: { <relation>: true } }, got "posts"',
    ],
    [
      'a _count with a stray option',
      { include: { _count: { select: { posts: true }, where: {} } } },
      "cosmo: user: `include._count` has no option 'where' — `_count` takes true or { select }",
    ],
  ];
  for (const [label, query, expected] of rows) {
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('user'), query),
      expected,
      label,
    );
  }
});

test('read: a distinct cursor walks the deduplicated rows (B398)', () => {
  // `role` as a domain over the enum: its key compares cast to the enum
  // (qualify.ts#comparable), so the outer layer reads a `__k` projection.
  const metadata = {
    ...METADATA,
    models: {
      ...METADATA.models,
      user: {
        ...METADATA.models.user,
        columns: {
          ...METADATA.models.user.columns,
          role: { ...METADATA.models.user.columns.role, pgType: 'role_d' },
        },
      },
    },
    enums: {
      ...METADATA.enums,
      role_d: {
        kind: 'domain',
        pgName: 'role_d',
        schema: 'public',
        baseType: 'role',
      },
    },
  } as unknown as typeof METADATA;
  const schema = schemaFor(metadata);
  const query = {
    select: { id: true },
    distinct: ['name'],
    orderBy: { role: 'asc' },
    cursor: { id: 5 },
    take: -2,
  };
  const text = render(
    compileFindMany(ctx({ schema }), schema.models.user, query).statement,
  ).text;
  // The groups are picked in the caller's order, over every row...
  assert(
    text.includes(
      'select distinct on ("t0"."name") "t0"."id" as "id", "t0"."role" as "__o0", "t0"."id" as "__o1", ("t0"."role")::"public"."role" as "__k0" from "public"."users" as "t0" order by "t0"."name", "t0"."role" asc, "t0"."id" asc',
    ),
    `inner: ${text}`,
  );
  // ...and the keyset and the backward walk apply to them.
  assert(
    text.includes(') as d where (("d"."__k0", "d"."__o1") <= (') &&
      text.endsWith(
        'order by d."__o0" desc, d."__o1" desc limit $4',
      ),
    `outer: ${text}`,
  );
  // Live: the window, the non-empty check and the probe all read the
  // deduplicated rows.
  const live = render(
    compileLiveCursor(ctx({ schema }), schema.models.user, query).statement,
  ).text;
  assert(
    live.match(/select distinct on \("t\d+"\."name"\)/g)?.length === 3 &&
      live.includes('exists(select * from (select distinct on') &&
      live.includes(') as d where (not ("d"."__k0", "d"."__o1") <= ('),
    `live: ${live}`,
  );
  // A probe with nothing to filter on, but the keyset over its own rows.
  const bare = render(
    compileLiveCursor(ctx(), model('user'), {
      ...query,
      orderBy: { id: 'asc' },
      take: 2,
    }).statement,
  ).text;
  assert(
    bare.includes('from "public"."users" as "t') &&
      bare.includes(' order by "t'),
    `bare probe: ${bare}`,
  );
  // A filtered one: the probe's dedup reads the filtered rows.
  const filtered = render(
    compileLiveCursor(ctx(), model('user'), {
      ...query,
      where: { active: true },
      orderBy: { id: 'asc' },
      take: 2,
    }).statement,
  ).text;
  assert(
    /from "public"\."users" as "t\d+" where "t\d+"\."active" = \$\d+ order by "t\d+"\."name"/
      .test(filtered),
    `filtered probe: ${filtered}`,
  );
});
