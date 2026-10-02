// Search-path-independent spellings (backlog B142). Tables were always
// schema-qualified; types, extension functions and extension operators were
// not, so they resolved through the runtime session's `search_path`: a role
// whose path reached a same-named type first cast to that type, and one
// without `public` found no `payment_status`, no `citext` and no
// `ST_AsGeoJSON`. `pull` records the qualified spellings (introspect.ts
// #introspectCasts, #introspectExtensions); an artifact from before it has
// none, and every helper here then spells what the compiler always spelled.
import type { ColumnMeta } from '../types/metadata.ts';
import type { Ctx } from './context.ts';
import { typesOf } from './footprint.ts';
import { quoteIdent } from './names.ts';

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

/** The type a filter value on `column` is cast to (B248): the column's own
 * (`paramCast`), except on a domain, whose base type it is — a cast to the
 * domain (or its array) runs its `CHECK` on the value, so one malformed
 * value in a request's `in` list failed the whole lookup as a constraint
 * violation, where an uncast `eq` with it matches nothing. A base that is
 * one of the artifact's enums takes its qualified spelling. Writes keep the
 * domain's cast. */
export function filterCast(ctx: Ctx, column: ColumnMeta): string {
  const base = typesOf(ctx.schema)(column);
  if (base === column.pgType) return paramCast(column);
  const named = Object.values(ctx.schema.metadata.enums).find((meta) =>
    meta.kind === 'enum' &&
    (meta.pgName === base || `${meta.schema}.${meta.pgName}` === base)
  );
  return paramCast({
    ...column,
    pgType: base,
    cast: named === undefined
      ? undefined
      : `${quoteIdent(named.schema)}.${quoteIdent(named.pgName)}`,
  });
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
