// PG type → tag spelling + decode family (specs/scalars.md families,
// specs/cli.md mapping obligations). Input is `format_type()` output —
// possibly schema-qualified, possibly parameterized, possibly an array.
import type { DecodeFamily } from '../types/metadata.ts';
import type { IntrospectedType } from './introspect.ts';
import { stringLiteral } from './naming.ts';
import { lookup } from '../client/lookup.ts';

/** A mapped column type: the TS source spelling, the cosmo type-layer names
 * it needs imported, and the runtime decode family. Every type maps: one
 * without a family of its own becomes the `Opaque` pass-through
 * (specs/extensible-scalars.md). */
export interface MappedType {
  /** TS source for the carrier, before tag wrapping (e.g. `Numeric<number>`). */
  source: string;
  /** Names to import from the cosmo type layer. */
  imports: string[];
  decode: DecodeFamily;
  srid?: number;
  /** `vector(n)` dimensions, or a multi-dimensional list's (B376). */
  dims?: number;
}

/** The pass-through spelling for a type with no family: text-carried,
 * keyed by the exact format_type spelling (the `scalars` registry key). */
function opaque(pgType: string): MappedType {
  return {
    source: `Opaque<${stringLiteral(pgType)}>`,
    imports: ['Opaque'],
    decode: 'opaque',
  };
}

/** Enum/domain lookup, keyed by `schema.typname` and bare `typname` (for
 * types on the search path format_type emits unqualified). */
export interface TypeRegistry {
  /** typname key → emitted TS type name + metadata key. */
  byQualified: Map<
    string,
    { tsName: string; key: string; meta: IntrospectedType }
  >;
}

export function buildTypeRegistry(
  types: IntrospectedType[],
  nameOf: (t: IntrospectedType) => string,
  keyOf: (t: IntrospectedType) => string,
): TypeRegistry {
  const byQualified = new Map<
    string,
    { tsName: string; key: string; meta: IntrospectedType }
  >();
  // `format_type` only leaves a name unqualified when the type is on the
  // search path — i.e. `public` for the introspection connection — so bare
  // keys prefer the public type; other schemas claim a bare name only when
  // no public homonym exists.
  for (const t of types) {
    const entry = { tsName: nameOf(t), key: keyOf(t), meta: t };
    // `format_type` quotes a name that needs it — mixed case, a reserved
    // word, a space: Prisma's `"Role"` — and the column's type arrives
    // spelled that way (B211; before, the lookup missed and every Prisma
    // enum column was Opaque). A name is registered both ways, quoted and
    // bare: a bare name format_type would have quoted never reaches the
    // lookup, so the extra keys cannot misfire.
    for (const schema of spellings(t.schema)) {
      for (const name of spellings(t.name)) {
        byQualified.set(`${schema}.${name}`, entry);
      }
    }
    for (const name of spellings(t.name)) {
      if (t.schema === 'public' || !byQualified.has(name)) {
        const existing = byQualified.get(name);
        if (existing === undefined || existing.meta.schema !== 'public') {
          byQualified.set(name, entry);
        }
      }
    }
  }
  return { byQualified };
}

/** An identifier as written bare and as `quote_ident` quotes it. */
function spellings(name: string): string[] {
  return [name, `"${name.replaceAll('"', '""')}"`];
}

const NUMBER = { source: 'Numeric<number>', imports: ['Numeric'] };
const BIGINT = { source: 'Numeric<bigint>', imports: ['Numeric'] };

/** The element carriers a `ScalarList` takes, per element decode family
 * (B368): the scalar's own carrier where it is a primitive or a `Date` /
 * `Uint8Array`, the tagged family where a reference class depends on the tag
 * (`Decimal`, `Interval`, `Time`, `Enum`). The driver hands uuids back as
 * strings; the `UUID` brand has no list form (B57). */
const LIST_ELEMENTS: Record<string, { source: string; imports: string[] }> =
  lookup({
    string: { source: 'string', imports: [] },
    uuid: { source: 'string', imports: [] },
    number: { source: 'number', imports: [] },
    bigint: { source: 'bigint', imports: [] },
    boolean: { source: 'boolean', imports: [] },
    date: { source: 'Date', imports: [] },
    decimal: { source: 'Decimal', imports: ['Decimal'] },
    bytes: { source: 'Bytes', imports: ['Bytes'] },
    json: { source: 'JsonPure', imports: ['JsonPure'] },
    interval: { source: 'Interval', imports: ['Interval'] },
    time: { source: 'Time', imports: ['Time'] },
  });

/** Element types with no family of their own that a list still carries as
 * their text (B368): what the driver hands back for each element. */
const TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'inet',
  'cidr',
  'macaddr',
  'macaddr8',
  'citext',
]);

const RANGES: Record<string, { source: string; flavor: string }> = lookup({
  int4range: { source: 'Int4Range', flavor: 'int4' },
  int8range: { source: 'Int8Range', flavor: 'int8' },
  numrange: { source: 'NumRange', flavor: 'num' },
  tsrange: { source: 'TsRange', flavor: 'ts' },
  tstzrange: { source: 'TstzRange', flavor: 'tstz' },
  daterange: { source: 'DateRange', flavor: 'date' },
});

/** Strip a `(typmod)` suffix and an interval's field qualifier:
 * `numeric(12,2)` → `numeric`, `character varying(255)` →
 * `character varying`, `interval year to month` → `interval` (a typmod
 * spelled as words — the shape ported Oracle schemas carry, B57). */
function baseName(pgType: string): string {
  const stripped = pgType.replace(/\((?:[^()]*)\)/, '').trim();
  return /^interval\s/.test(stripped) ? 'interval' : stripped;
}

export function mapPgType(
  pgType: string,
  registry: TypeRegistry,
  arrayDims = 1,
): MappedType {
  // Arrays: `elem[]` (format_type spells every dimensionality as one `[]`).
  if (pgType.endsWith('[]')) {
    const inner = pgType.slice(0, -2);
    const element = listElement(inner, registry);
    if (element !== undefined) {
      // A multi-dimensional column (B376) is a list of arrays: `int[][]` is
      // `ScalarList<number[]>`, read nested.
      return {
        source: `ScalarList<${element.source}${'[]'.repeat(arrayDims - 1)}>`,
        imports: ['ScalarList', ...element.imports],
        decode: `scalarList:${element.decode}` as DecodeFamily,
        ...(arrayDims > 1 ? { dims: arrayDims } : {}),
      };
    }
    // An array of an element type no list carries (a composite, a range, a
    // geometry, an opaque type): the whole array passes through as its
    // literal text.
    return opaque(pgType);
  }

  const base = baseName(pgType);

  // A user type may shadow a built-in name (`CREATE TYPE json AS ENUM …`):
  // `public` precedes `pg_catalog` on the search path, so an unqualified
  // `json` column *is* that enum and `format_type` prints it bare. Only a
  // public type can shadow this way — anywhere else `format_type` qualifies
  // the name, which the registry lookup after the switch catches exactly —
  // so nothing else may win against a built-in here.
  const shadowing = registry.byQualified.get(base);
  if (shadowing !== undefined && shadowing.meta.schema === 'public') {
    return namedType(shadowing, pgType, registry);
  }

  switch (base) {
    case 'smallint':
    case 'integer':
    case 'real':
    case 'double precision':
      return { ...NUMBER, decode: 'number' };
    case 'bigint':
      return { ...BIGINT, decode: 'bigint' };
    case 'numeric':
      return { source: 'Decimal', imports: ['Decimal'], decode: 'decimal' };
    case 'text':
    case 'character varying':
    case 'character':
      return { source: 'string', imports: [], decode: 'string' };
    case 'boolean':
      return { source: 'boolean', imports: [], decode: 'boolean' };
    case 'timestamp with time zone':
    case 'timestamp without time zone':
    case 'date':
      return { source: 'Date', imports: [], decode: 'date' };
    case 'time without time zone':
    case 'time with time zone':
      return { source: 'Time', imports: ['Time'], decode: 'time' };
    case 'interval':
      return { source: 'Interval', imports: ['Interval'], decode: 'interval' };
    case 'uuid':
      return { source: 'UUID', imports: ['UUID'], decode: 'uuid' };
    case 'bytea':
      return { source: 'Bytes', imports: ['Bytes'], decode: 'bytes' };
    case 'json':
    case 'jsonb':
      return {
        source: 'Json<JsonPure>',
        imports: ['Json', 'JsonPure'],
        decode: 'json',
      };
    case 'tsvector':
      // The TsVector spelling needs the model's own name and the parsed
      // sources — composed by the emitter, not here.
      return { source: 'tsvector', imports: [], decode: 'tsvector' };
  }

  const range = RANGES[base];
  if (range !== undefined) {
    return {
      source: range.source,
      imports: [range.source],
      decode: `range:${range.flavor}` as DecodeFamily,
    };
  }

  // PostGIS: format_type spells `geometry(Point,4326)` / `geography(...)`.
  const geo =
    /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?(geometry|geography)(?:\(([A-Za-z]+)(?:,(\d+))?\))?$/
      .exec(pgType);
  if (geo !== null) {
    const tsName = geo[1] === 'geometry' ? 'Geometry' : 'Geography';
    const subtype = geo[2];
    const srid = geo[3] !== undefined ? Number(geo[3]) : undefined;
    let source = tsName;
    if (subtype !== undefined) {
      source = srid !== undefined
        ? `${tsName}<'${subtype}', ${srid}>`
        : `${tsName}<'${subtype}'>`;
    }
    return {
      source,
      imports: [tsName],
      decode: geo[1] as DecodeFamily,
      ...(srid !== undefined ? { srid } : {}),
    };
  }

  // pgvector (specs/extensible-scalars.md): `vector(3)` / bare `vector`.
  const vector = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?vector(?:\((\d+)\))?$/.exec(
    pgType,
  );
  if (vector !== null) {
    const dims = vector[1] !== undefined ? Number(vector[1]) : undefined;
    return {
      source: dims !== undefined ? `Vector<${dims}>` : 'Vector',
      imports: ['Vector'],
      decode: 'vector',
      ...(dims !== undefined ? { dims } : {}),
    };
  }

  // User-defined enums and domains (schema-qualified or bare).
  const named = registry.byQualified.get(pgType) ??
    registry.byQualified.get(base);
  if (named !== undefined) return namedType(named, pgType, registry);

  return opaque(pgType);
}

/** A list's element, mapped as the scalar it is — an enum by name, a
 * domain through its base (`posint[]` is a list of numbers) — or undefined
 * when no list carries it. */
function listElement(
  inner: string,
  registry: TypeRegistry,
): { source: string; imports: string[]; decode: string } | undefined {
  const base = baseName(inner);
  if (TEXT_ELEMENTS.has(base.replace(/^.*\./, ''))) {
    return { source: 'string', imports: [], decode: 'string' };
  }
  const scalar = mapPgType(inner, registry);
  if (scalar.decode.startsWith('enum:')) {
    return {
      source: scalar.source,
      imports: scalar.imports,
      decode: scalar.decode,
    };
  }
  const element = LIST_ELEMENTS[scalar.decode];
  if (element === undefined) return undefined;
  // A uuid element is a string to the runtime too (its class is `uuid` by
  // the column's pgType, refs.ts#classOf).
  const decode = scalar.decode === 'uuid' ? 'string' : scalar.decode;
  return { ...element, decode };
}

/** One registry entry as a mapped type: an enum by name, a domain through
 * its base type (the domain rides along in the artifact's enums record for
 * reference; one over an unmapped base is opaque under its own name, which
 * is what the column casts to). `introspectTypes` only nulls `base_type`
 * for enums. */
function namedType(
  named: { tsName: string; key: string; meta: IntrospectedType },
  pgType: string,
  registry: TypeRegistry,
): MappedType {
  if (named.meta.type === 'enum') {
    return {
      source: `Enum<${named.tsName}>`,
      imports: ['Enum'],
      decode: `enum:${named.key}` as DecodeFamily,
    };
  }
  const through = mapPgType(named.meta.base_type as string, registry);
  return through.decode === 'opaque' ? opaque(pgType) : through;
}

/** Best-effort parse of a stored generated tsvector expression into
 * per-source weights: each `setweight(to_tsvector(…), 'A')` segment maps
 * every column identifier in its source expression to that weight;
 * unweighted `to_tsvector(…)` sources get Postgres's default 'D'. The
 * caller filters the identifiers against the table's real columns. */
export function parseTsVectorSources(
  expression: string,
): Record<string, 'A' | 'B' | 'C' | 'D'> {
  const weights: Record<string, 'A' | 'B' | 'C' | 'D'> = Object.create(null);
  const segments = splitSegments(expression);
  for (const segment of segments) {
    for (const match of segment.text.matchAll(/[a-z_][a-z0-9_]*/g)) {
      if (weights[match[0]] === undefined) weights[match[0]] = segment.weight;
    }
  }
  return weights;
}

/** Split on `setweight(to_tsvector(config, <text>), '<W>')` calls with a
 * balanced-paren scan; a bare expression is one unweighted segment. */
function splitSegments(
  expression: string,
): { text: string; weight: 'A' | 'B' | 'C' | 'D' }[] {
  const segments: { text: string; weight: 'A' | 'B' | 'C' | 'D' }[] = [];
  const open = /setweight\(/g;
  let match = open.exec(expression);
  while (match !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    while (i < expression.length && depth > 0) {
      if (expression[i] === '(') depth++;
      if (expression[i] === ')') depth--;
      i++;
    }
    const call = expression.slice(match.index + match[0].length, i - 1);
    const weight = /,\s*'([ABCD])'[^,]*$/.exec(call);
    const body = weight === null ? call : call.slice(0, weight.index);
    segments.push({
      // Drop the to_tsvector config argument (regconfig) before the comma.
      text: body.replace(/^to_tsvector\([^,]*,/, ''),
      weight: weight === null ? 'D' : (weight[1] as 'A' | 'B' | 'C' | 'D'),
    });
    match = open.exec(expression);
  }
  if (segments.length === 0) {
    return [{
      text: expression.replace(/to_tsvector\([^,]*,/g, ' '),
      weight: 'D',
    }];
  }
  return segments;
}

/** The regconfig facts recoverable from a generated tsvector expression
 * (specs/full-text-search.md runtime notes): a single literal config, or a
 * per-lang `CASE` map with its ELSE default. */
export interface TsVectorConfig {
  config?: string;
  configs?: Record<string, string>;
}

/** Best-effort parse of the `to_tsvector` config argument(s): every call
 * must agree on one recognized shape — `'name'::regconfig`, or
 * `CASE <col> WHEN '<lang>' THEN '<name>'::regconfig … ELSE
 * '<name>'::regconfig END` (assumed to switch on the shadow table's lang
 * column). Anything else yields `{}` and query building leaves the server's
 * `default_text_search_config` in charge. */
export function parseTsVectorConfig(expression: string): TsVectorConfig {
  // Recognized config args contain no commas or parens, so a lazy scan up
  // to the argument comma is exact; an arg the class excludes (nested call,
  // single-argument to_tsvector) simply never matches.
  const keys = new Set(
    [...expression.matchAll(/to_tsvector\(([^,()]*),/g)]
      .map((match) => classifyConfigArg(match[1])),
  );
  if (keys.size !== 1) return {};
  const only = [...keys][0];
  return only === undefined ? {} : JSON.parse(only) as TsVectorConfig;
}

/** One config arg → a canonical JSON key (so agreement across segments is
 * string equality), or undefined when the shape is not recognized. */
function classifyConfigArg(arg: string): string | undefined {
  const trimmed = arg.trim();
  const literal = /^'([^']+)'::regconfig$/.exec(trimmed);
  if (literal !== null) return JSON.stringify({ config: literal[1] });
  const branched =
    /^CASE\s+\S+\s+((?:WHEN\s+'[^']*'(?:::text)?\s+THEN\s+'[^']*'::regconfig\s+)+)ELSE\s+'([^']*)'::regconfig\s+END$/
      .exec(trimmed);
  if (branched === null) return undefined;
  const configs: Record<string, string> = {};
  for (
    const pair of branched[1].matchAll(
      /WHEN\s+'([^']*)'(?:::text)?\s+THEN\s+'([^']*)'::regconfig/g,
    )
  ) {
    configs[pair[1]] = pair[2];
  }
  return JSON.stringify({ config: branched[2], configs });
}
