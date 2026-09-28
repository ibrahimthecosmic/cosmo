// Extensible-scalars unit suite (specs/extensible-scalars.md): the SQL an
// Opaque column's identity filters and writes produce (codec text, cast to
// the column's type), the vector distance shapes under each metric, the
// dimension check, the text projection on both transports, and the
// `scalars` intake's typo defense.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx,
  LTREE_CODEC,
  METADATA,
  model,
  render,
  schemaFor,
} from './util.ts';
import { compileWhere } from '../../src/client/where.ts';
import { compileFindMany } from '../../src/client/compile.ts';
import { compileCreate, compileUpdate } from '../../src/client/mutate.ts';
import { decoderFor } from '../../src/client/decode.ts';
import { newScope } from '../../src/client/context.ts';
import type { Fragment } from 'postgres';

type Rec = Record<string, unknown>;

function whereSql(where: Rec): Fragment {
  const c = ctx();
  const scope = newScope(c, model('document'));
  const compiled = compileWhere(c, scope, where, ['where']);
  if (compiled === undefined) throw new Error('expected a predicate');
  return compiled;
}

const PROJECTION =
  'select "t0"."id" as "id", "t0"."handle"::text as "handle", "t0"."path"::text as "path", ' +
  '"t0"."embedding"::text as "embedding", "t0"."any_vec"::text as "anyVec" ' +
  'from "public"."documents" as "t0"';

test('scalars: opaque identity filters bind the codec text, cast to the type', () => {
  // citext has no codec: the value's own string form.
  assertSql(
    whereSql({ handle: 'Readme' }),
    '"t0"."handle" = $1::citext',
    ['Readme'],
    'shorthand eq',
  );
  assertSql(
    whereSql({ handle: { neq: 'a', in: ['b', 'c'] } }),
    '"t0"."handle" <> $1::citext and "t0"."handle" = any($2::citext[])',
    ['a', '{"b","c"}'],
    'neq + in',
  );
  // ltree goes through the registered codec — carrier in, text out. An
  // object carrier has no shorthand (the literal would read as operators).
  assertSql(
    whereSql({ path: { eq: ['docs', 'api'] } }),
    '"t0"."path" = $1::ltree',
    ['docs.api'],
    'codec eq',
  );
  assertThrowsMessage(
    () => whereSql({ path: ['docs', 'api'] }),
    '`where.path` is an array — a condition is a value or an operator object; `{ in: [...] }` matches any of several values',
    'no shorthand for an array carrier',
  );
  assertSql(
    whereSql({ path: { notIn: [['a'], ['b', 'c']] } }),
    'not ("t0"."path" = any($1::ltree[]))',
    ['{"a","b.c"}'],
    'codec notIn',
  );
  assertSql(
    whereSql({ path: { in: [] }, handle: { isNull: false } }),
    'false',
    [],
    'empty in',
  );
});

test('scalars: vector dWithin compiles per metric with the literal cast', () => {
  assertSql(
    whereSql({ embedding: { dWithin: { from: [1, 2, 3], distance: 0.5 } } }),
    '"t0"."embedding" <-> $1::vector(3) <= $2',
    ['[1,2,3]', 0.5],
    'l2 default',
  );
  assertSql(
    whereSql({
      anyVec: { dWithin: { from: [1, 2], distance: 1, metric: 'cosine' } },
    }),
    '"t0"."any_vec" <=> $1::vector <= $2',
    ['[1,2]', 1],
    'cosine on a bare vector',
  );
  assertSql(
    whereSql({
      embedding: {
        AND: [
          { dWithin: { from: [0, 0, 0], distance: 2, metric: 'innerProduct' } },
          { dWithin: { from: [1, 1, 1], distance: 3, metric: 'l1' } },
        ],
      },
    }),
    '("t0"."embedding" <#> $1::vector(3) <= $2 and "t0"."embedding" <+> $3::vector(3) <= $4)',
    ['[0,0,0]', 2, '[1,1,1]', 3],
    'inner product + l1',
  );
  assertThrowsMessage(
    () =>
      whereSql({
        embedding: { dWithin: { from: [1, 2, 3], distance: 1, metric: 'dot' } },
      }),
    "unknown vector metric 'dot'",
    'bad metric',
  );
});

test('scalars: the dimension check runs in the parameter transform', () => {
  assertThrowsMessage(
    () => whereSql({ embedding: { dWithin: { from: [1, 2], distance: 1 } } }),
    "column 'embedding' expects 3 dimensions, got 2",
    'filter argument',
  );
  assertThrowsMessage(
    () =>
      compileCreate(ctx(), model('document'), {
        data: {
          handle: 'x',
          path: ['a'],
          embedding: [1, 2, 3, 4],
          anyVec: [1],
        },
      }),
    "column 'embedding' expects 3 dimensions, got 4",
    'write value',
  );
  // A bare vector column has no recorded dims: any length passes.
  const compiled = compileCreate(ctx(), model('document'), {
    data: { handle: 'x', path: ['a'], anyVec: [1, 2, 3, 4, 5] },
  });
  assert(compiled !== undefined, 'dimensionless write compiles');
});

test('scalars: a vector value is a list of numbers before it is measured — B69', () => {
  // The dimension check read `.length`, so anything else reached it first:
  // a string measured its characters and a number was `undefined`. The
  // literal it builds is `[1,2,3]`, so the element type is part of the
  // contract, not a formality.
  for (
    const [label, value] of [
      ['a string', 'x'],
      ['a number', 1],
      ['a list with a non-number in it', [1, 'two', 3]],
    ] as [string, unknown][]
  ) {
    assertThrowsMessage(
      () => whereSql({ embedding: { dWithin: { from: value, distance: 1 } } }),
      "column 'embedding' expects an array of numbers",
      label,
    );
  }
});

test('scalars: writes bind codec text and vector literals cast to the type', () => {
  const created = compileCreate(ctx(), model('document'), {
    data: {
      handle: 'Readme',
      path: ['docs', 'api'],
      embedding: [1, 2, 3],
      anyVec: [4],
    },
  });
  const insert =
    'insert into "public"."documents" ("handle", "path", "embedding", "any_vec") ' +
    'select $1::citext, $2::ltree, $3::vector(3), $4::vector';
  assertSql(
    created.statement,
    `with "w0" as (${insert} returning *) select exists (select 1 from (select * from "w0") as f) as __found, q.* from (select 1) as __one left join (select "t1"."id" as "id", "t1"."handle"::text as "handle", "t1"."path"::text as "path", "t1"."embedding"::text as "embedding", "t1"."any_vec"::text as "anyVec" from (select * from "w0") as "t1") as q on true`,
    ['Readme', 'docs.api', '[1,2,3]', '[4]'],
    'create',
  );
  const updated = compileUpdate(ctx(), model('document'), {
    where: { id: 1 },
    data: { path: ['x'], embedding: null },
  });
  assert(
    updated.statement !== undefined &&
      /set "path" = \$\d::ltree, "embedding" = \$\d::vector\(3\)/.test(
        render(updated.statement).text,
      ),
    'update SET casts both',
  );
  assertEq(
    render(updated.statement).params,
    [1, 'x', null, 1],
    'update params (the addressing re-applied, B120)',
  );
});

test('scalars: both families project as text; vectors decode, opaque only through a codec', () => {
  const compiled = compileFindMany(ctx(), model('document'), {});
  assertSql(compiled.statement, PROJECTION, [], 'projection');
  const props = compiled.plan.props;
  assert(
    props.handle.kind === 'value' && props.handle.decode === undefined,
    'citext: text as is',
  );
  assert(
    props.path.kind === 'value' && props.path.decode !== undefined &&
      JSON.stringify(props.path.decode('a.b')) === '["a","b"]' &&
      props.path.decode(null) === null,
    'ltree: through the codec, null-safe',
  );
  assert(
    props.embedding.kind === 'value' && props.embedding.decode !== undefined &&
      JSON.stringify(props.embedding.decode('[1,2.5,3]')) === '[1,2.5,3]' &&
      props.embedding.decode(null) === null,
    'vector: parsed, null-safe',
  );
  // The json transport decodes the same text form.
  const json = decoderFor('vector', 'json', 'edgeCase.embedding');
  assertEq(json?.('[0.5]'), [0.5], 'json transport vector');
});

test('scalars: distance ordering under each metric, plain sorts on opaque', () => {
  const compiled = compileFindMany(ctx(), model('document'), {
    orderBy: {
      embedding: { distanceFrom: [1, 2, 3], dir: 'asc', metric: 'cosine' },
      handle: 'desc',
    },
  });
  assertSql(
    compiled.statement,
    `${PROJECTION} order by "t0"."embedding" <=> $1::vector(3) asc, "t0"."handle" desc`,
    ['[1,2,3]'],
    'ordering',
  );
  assertSql(
    compileFindMany(ctx(), model('document'), {
      orderBy: { anyVec: { distanceFrom: [9], dir: 'desc' } },
    }).statement,
    `${PROJECTION} order by "t0"."any_vec" <-> $1::vector desc`,
    ['[9]'],
    'default metric',
  );
});

test('scalars: the intake rejects a codec for a type no Opaque column carries', () => {
  assertThrowsMessage(
    () => schemaFor(METADATA, {}, { hstore: LTREE_CODEC }),
    "scalars['hstore'] matches no Opaque column",
    'typo defense',
  );
  // A codec for a vector column's type is a typo too — vectors have no codec.
  assertThrowsMessage(
    () => schemaFor(METADATA, {}, { 'vector(3)': LTREE_CODEC }),
    "scalars['vector(3)']",
    'not opaque',
  );
  assertEq(
    [
      ...schemaFor(METADATA, {}, { ltree: LTREE_CODEC, citext: LTREE_CODEC })
        .scalars.keys(),
    ],
    ['ltree', 'citext'],
    'indexed by pgType',
  );
});
