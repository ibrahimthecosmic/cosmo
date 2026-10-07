// Search-path-independent spellings (backlog B142). Tables were always
// schema-qualified; types, extension functions and extension operators were
// not, so they resolved through the runtime session's `search_path`: a role
// whose path reached a same-named type first cast to that type, and one
// without `public` found no `payment_status`, no `citext` and no
// `ST_AsGeoJSON`. `pull` records the qualified spellings (introspect.ts
// #introspectCasts, #introspectExtensions); an artifact from before it has
// none, and every helper here then spells what the compiler always spelled.
import type { ColumnMeta } from '../types/metadata.ts';
import type { Fragment } from 'postgres';
import type { Ctx } from './context.ts';
import { typesOf } from './footprint.ts';
import { quoteIdent } from './names.ts';
import type { RuntimeSchema } from './schema.ts';
import { lookup } from './lookup.ts';

/** The type a value for `column` is cast to. `pgType` comes from
 * `format_type()` via the artifact — generated text, not user input (the
 * where.ts#anyList stance), and so is `cast`. */
function castOf(column: ColumnMeta): string {
  return column.cast ?? column.pgType;
}

/** The built-in types whose typmod rounds or truncates under an explicit
 * cast, each with its typmod-free spelling. Bare `character` is `char(1)`
 * and bare `bit` is `bit(1)`, so those two go to `bpchar` / `varbit`,
 * which compare with the column's own type. */
const TYPMOD_FREE: [RegExp, string][] = [
  [/^character varying(\(\d+\))?$/, 'character varying'],
  [/^character(\(\d+\))?$/, 'bpchar'],
  [/^numeric\([^()]*\)$/, 'numeric'],
  [/^timestamp\(\d+\) (with|without) time zone$/, 'timestamp $1 time zone'],
  [/^time\(\d+\) (with|without) time zone$/, 'time $1 time zone'],
  [/^interval .+$/, 'interval'],
  [/^bit(\(\d+\))?$/, 'varbit'],
  [/^bit varying(\(\d+\))?$/, 'varbit'],
];

/** The type every parameter meeting `column` is cast to (backlog B145):
 * `castOf` with the typmod dropped from the built-in types that take one.
 * An explicit cast to `varchar(3)` truncates `'abcX'` to `'abc'`, so an
 * `in` list matched a row the value does not equal, and a write stored the
 * cut value where the assignment cast raises `22001`. Every other typmod
 * (`vector(3)`, PostGIS's) constrains rather than rounds, and is kept. */
export function paramCast(column: ColumnMeta): string {
  const type = castOf(column);
  const [, base, lists] = /^(.*?)((?:\[\])*)$/.exec(type)!;
  for (const [pattern, free] of TYPMOD_FREE) {
    if (pattern.test(base)) return base.replace(pattern, free) + lists;
  }
  return type;
}

/** What a CustomSql expression's operand is cast to (B341): the carrier's
 * type, since the expression has no column type of its own — its `pgType`
 * is empty, and `$1::` / `= any($1::[])` were what Postgres got. A `Date`
 * carrier takes no cast at all: its operand binds as `unknown`
 * (intake.ts#dateParam), so Postgres reads the text as the expression's
 * own type — a naive timestamp, a `timestamptz` or a `date` alike. */
const CARRIER_CASTS: Record<string, string> = lookup({
  string: 'text',
  number: 'float8',
  bigint: 'int8',
  boolean: 'bool',
});

/** Whether `column` is a CustomSql expression carrying a `Date`, whose
 * operands bind uncast as `unknown` (above). */
export function isCustomDate(column: ColumnMeta): boolean {
  return column.custom === 'sql' && column.decode === 'date';
}

/** The type a filter value on `column` is cast to (B248): the column's own
 * (`paramCast`), except on a domain, whose base type it is — a cast to the
 * domain (or its array) runs its `CHECK` on the value, so one malformed
 * value in a request's `in` list failed the whole lookup as a constraint
 * violation, where an uncast `eq` with it matches nothing. Writes keep the
 * domain's cast. A domain over an enum takes the enum, qualified, which
 * the column is compared as (`comparable`). */
export function filterCast(ctx: Ctx, column: ColumnMeta): string {
  // Every carrier but `Date`, which no site casts (isCustomDate).
  if (column.custom === 'sql') return CARRIER_CASTS[column.decode]!;
  const base = typesOf(ctx.schema)(column);
  if (base === column.pgType) return paramCast(column);
  return enumBehind(ctx.schema, base) ??
    paramCast({ ...column, pgType: base, cast: undefined });
}

const enumSpellings = new WeakMap<RuntimeSchema, Map<string, string>>();

/** The qualified spelling of the enum `type` (a domain's base, as
 * format_type printed it) names, if it names one. */
function enumBehind(schema: RuntimeSchema, type: string): string | undefined {
  let spellings = enumSpellings.get(schema);
  if (spellings === undefined) {
    spellings = new Map();
    for (const meta of Object.values(schema.metadata.enums)) {
      if (meta.kind !== 'enum') continue;
      const qualified = `${quoteIdent(meta.schema)}.${quoteIdent(meta.pgName)}`;
      // Bare and as format_type quotes it, as footprint.ts#typesOf reads.
      const quoted = `"${meta.pgName.replaceAll('"', '""')}"`;
      for (const name of [meta.pgName, quoted]) {
        spellings.set(name, qualified);
        spellings.set(`${meta.schema}.${name}`, qualified);
      }
    }
    enumSpellings.set(schema, spellings);
  }
  return spellings.get(type);
}

/** `expr`, a value of `column`, as Postgres can compare it (B262). An
 * enum's `=`, `<`, `min` and `max` are polymorphic over `anyenum`, which a
 * domain over an enum does not resolve to: every filter on one, a cursor
 * over it and its `_min` failed with `operator does not exist`. Cast to the
 * enum it compares; the cast is a relabel, so an index on the column still
 * serves the comparison. Every other column is compared as it is. */
export function comparable(
  ctx: Ctx,
  column: ColumnMeta,
  expr: Fragment,
): Fragment {
  const base = typesOf(ctx.schema)(column);
  const type = base === column.pgType
    ? undefined
    : enumBehind(ctx.schema, base);
  return type === undefined
    ? expr
    : ctx.sql`(${expr})::${ctx.sql.unsafe(type)}`;
}

/** The schema an extension cosmo calls into is installed in, if recorded. */
function extensionSchema(ctx: Ctx, extension: string): string | undefined {
  return ctx.schema.metadata.extensions?.[extension];
}

/** A PostGIS function or type, qualified by the extension's schema. */
export function postgis(ctx: Ctx, name: string): string {
  const schema = extensionSchema(ctx, 'postgis');
  return schema === undefined ? name : `${quoteIdent(schema)}.${name}`;
}

/** An extension's operator, as `OPERATOR(<schema>.<op>)`. */
export function extensionOperator(
  ctx: Ctx,
  extension: 'postgis' | 'vector',
  operator: string,
): string {
  const schema = extensionSchema(ctx, extension);
  return schema === undefined
    ? operator
    : `operator(${quoteIdent(schema)}.${operator})`;
}

/** `=` or `<>` between two values of `column`'s type — the type's own
 * operator when it is not `pg_catalog`'s (citext, ltree). Unqualified, a
 * path without the extension's schema fell back to `text = text` through
 * citext's implicit cast: case-sensitive, and silent. */
export function equalityOperator(
  column: ColumnMeta,
  operator: '=' | '<>',
): string {
  return column.eqSchema === undefined
    ? operator
    : `operator(${quoteIdent(column.eqSchema)}.${operator})`;
}
