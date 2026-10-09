// Keys that are `Object.prototype` members (backlog B50). The lookup
// records a caller's keys reach — `meta.columns`, `meta.relations`, the
// `models` map and a discriminator's `map` — are rebuilt prototype-less at
// intake (src/client/schema.ts), so `toString` is an unknown column and not
// an inherited method masquerading as a relation. Every surface a key can
// enter by is pinned here; the reads reproduce with no database at all.
import { test } from '../runtime.ts';
import {
  assertEq,
  assertThrowsMessage,
  ctx,
  METADATA,
  model,
  render,
  schemaFor,
} from './util.ts';
import type { ColumnMeta, CosmoMetadata } from '../../src/types/metadata.ts';
import {
  compileCount,
  compileFindMany,
  compileFindOne,
} from '../../src/client/compile.ts';
import { compileGroupBy } from '../../src/client/agg.ts';
import { compileCreate, compileUpdate } from '../../src/client/mutate.ts';
import { buildTypeRegistry, mapPgType } from '../../src/cli/pgtypes.ts';
import { singularize } from '../../src/cli/naming.ts';
import { INHERITED_MEMBERS } from '../../src/cli/emit.ts';

// Every member a plain `{}` inherits, so the guard is pinned against the
// whole prototype rather than the two names that found it.
const INHERITED = [
  'toString',
  'constructor',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
];

test('proto keys: every read surface reports an unknown column', () => {
  for (const key of INHERITED) {
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('post'), { select: { [key]: true } }),
      `unknown column post.${key}`,
      `select ${key}`,
    );
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('post'), { include: { [key]: true } }),
      `unknown relation post.${key}`,
      `include ${key}`,
    );
    assertThrowsMessage(
      () => compileFindMany(ctx(), model('post'), { where: { [key]: 'x' } }),
      `unknown column post.${key}`,
      `where ${key}`,
    );
    assertThrowsMessage(
      () =>
        compileFindMany(ctx(), model('post'), { orderBy: { [key]: 'asc' } }),
      `unknown column post.${key}`,
      `orderBy ${key}`,
    );
    assertThrowsMessage(
      () => compileFindOne(ctx(), model('post'), { where: { [key]: 'x' } }),
      `unknown column post.${key}`,
      `findOne where ${key}`,
    );
    assertThrowsMessage(
      () => compileCount(ctx(), model('post'), { where: { [key]: 'x' } }),
      `unknown column post.${key}`,
      `count where ${key}`,
    );
    assertThrowsMessage(
      () => compileGroupBy(ctx(), model('post'), { by: [key], _count: true }),
      `unknown column post.${key}`,
      `groupBy ${key}`,
    );
    // An operator roster is an object literal (B430): `toString` read
    // through it was Object.prototype's, bound as the condition.
    assertThrowsMessage(
      () =>
        compileFindMany(ctx(), model('post'), {
          where: { title: { [key]: 'x' } },
        }),
      `\`where.title.${key}\`: unknown operator '${key}'`,
      `operator ${key}`,
    );
  }
});

test('proto keys: a write payload reports it too, never drops it', () => {
  for (const key of INHERITED) {
    assertThrowsMessage(
      () =>
        compileCreate(ctx(), model('tag'), {
          data: { label: 'news', [key]: 'x' },
        }),
      `unknown column tag.${key}`,
      `create ${key}`,
    );
    assertThrowsMessage(
      () =>
        compileUpdate(ctx(), model('tag'), {
          where: { id: 1 },
          data: { [key]: 'x' },
        }),
      `unknown column tag.${key}`,
      `update ${key}`,
    );
  }
});

const ID_COLUMN: ColumnMeta = {
  column: 'id',
  pgType: 'integer',
  decode: 'number',
  nullable: false,
  auto: true,
  generated: false,
};
const TO_STRING_COLUMN: ColumnMeta = {
  column: 'toString',
  pgType: 'text',
  decode: 'string',
  nullable: true,
  auto: false,
  generated: false,
};

test('proto keys: a column really named `toString` is an ordinary column', () => {
  // The same bug from the other side: `create` wrote NULL for such a column
  // without a word, because the payload walker read it as a relation.
  const metadata: CosmoMetadata = {
    version: 2,
    generatedBy: 'test',
    sourceHash: 'proto-fixture',
    models: {
      odd: {
        table: 'odd_props',
        schema: 'public',
        kind: 'table',
        columns: { id: ID_COLUMN, toString: TO_STRING_COLUMN },
        primaryKey: ['id'],
        uniques: {},
        relations: {},
        replicaIdentity: 'default',
      },
    },
    enums: {},
  };
  const schema = schemaFor(metadata);
  const odd = schema.models.odd;
  const created = render(
    compileCreate(ctx({ schema }), odd, { data: { toString: 'written' } })
      .statement,
  );
  assertEq(
    created.text.includes('insert into "public"."odd_props" ("toString")'),
    true,
    `the column is in the insert: ${created.text}`,
  );
  assertEq(created.params, ['written'], 'and carries the value');
  assertEq(
    render(
      compileFindMany(ctx({ schema }), odd, { where: { toString: 'written' } })
        .statement,
    ).text.endsWith('where "t0"."toString" = $1'),
    true,
    'and is filterable',
  );
});

test('include: an unknown key names the relation instead of crashing', () => {
  // Not a prototype key at all — `include` pushed every key through as a
  // relation, so any typo (and any column named in `include`) reached the
  // relation builder as `undefined`.
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('post'), { include: { nope: true } }),
    'unknown relation post.nope',
    'unknown include key',
  );
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('post'), { include: { title: true } }),
    'unknown relation post.title',
    'a column named in include',
  );
});

test('proto keys: the artifact keeps its own shape', () => {
  // Normalization copies; it must not add or lose a key, or reorder the
  // columns (projection order is the artifact's order).
  for (const [key, meta] of Object.entries(METADATA.models)) {
    const normalized = schemaFor().models[key].meta;
    assertEq(
      Object.keys(normalized.columns),
      Object.keys(meta.columns),
      `${key} columns`,
    );
    assertEq(
      Object.keys(normalized.relations),
      Object.keys(meta.relations),
      `${key} relations`,
    );
  }
});

// ---------------------- B355: the CLI's own tables ----------------------

test('proto names: pull maps a table or type named after a member (B355)', () => {
  const registry = buildTypeRegistry([], (t) => t.name, (t) => t.name);
  for (const name of INHERITED) {
    // A table: its singular is a word like any other, not a crash on
    // `Object.prototype.constructor.toUpperCase`.
    assertEq(singularize(name), name, `singular of ${name}`);
    // An unknown type and an array of one pass through as Opaque, never
    // `ScalarList<undefined>`.
    for (const pgType of [name, `${name}[]`]) {
      const mapped = mapPgType(pgType, registry);
      assertEq(
        [mapped.source, mapped.decode],
        [`Opaque<'${pgType}'>`, 'opaque'],
        `${pgType} maps as Opaque`,
      );
    }
  }
  // `pull` keeps the property off the inherited member (B354).
  assertEq(
    [...INHERITED].sort(),
    [...INHERITED_MEMBERS].sort(),
    'emit treats every member TypeScript declares as taken',
  );
});
