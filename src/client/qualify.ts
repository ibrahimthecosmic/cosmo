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

/** The type a value for `column` is cast to. `pgType` comes from
 * `format_type()` via the artifact — generated text, not user input (the
 * where.ts#anyList stance), and so is `cast`. */
export function castOf(column: ColumnMeta): string {
  return column.cast ?? column.pgType;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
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
