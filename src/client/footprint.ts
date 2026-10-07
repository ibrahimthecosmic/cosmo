// Query footprints (specs/subscriptions.md "Registration"): while a
// subscription's statement compiles, the context records every table it
// reads (level 1) and every column per table (level 2); afterwards the
// top-level `where` yields the equality predicates (level 3) where — and
// only where — they are provably extractable. Doubt at any point degrades
// to the broader level: the invalidation invariant is "never
// under-invalidate", so extraction has the proof obligation, not the floor.
import type { ColumnMeta } from '../types/metadata.ts';
import type { Arm, RuntimeRelation } from './arms.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';
import { columnOf } from './schema.ts';
import type { KeySource, RowPlan } from './decode.ts';
import { refColumnOf, refKeyOf } from './ref-shape.ts';

type Rec = Record<string, unknown>;

/** Level-2 read set for one table: DB column names, or 'all' when a
 * CustomSql expression made the read set unknowable (the expression sees
 * raw SQL — specs/custom-columns.md). */
export type ColumnSet = Set<string> | 'all';

/** Where in a compile a read happened, as far as the root row set is
 * concerned (`Ctx.neutral`). `undefined` — the predicates — decides which
 * rows exist and therefore also where they sit; `'order'` — the ORDER BY —
 * cannot change how many rows there are but does decide which of them land
 * on a page; `true` — the projection, the include laterals, the aggregate
 * arguments — shapes rows without touching either. */
export type Region = undefined | 'order' | true;

export interface FootprintEntry {
  columns: ColumnSet;
  /** How many query scopes read this table. Equality narrowing on the root
   * table is sound only while the table plays exactly one role — a second
   * scope (self-relation embed, cursor anchor, polymorphic self-arm) reads
   * rows the root predicates never filtered. */
  scopes: number;
  /** The table takes part in deciding which rows the root level yields: it
   * is the root source, or a where/having/distinct predicate reads it. A
   * table read only by the projection, the ordering or an include lateral
   * cannot move the root count however it changes (specs/subscriptions.md
   * "Count reuse"). */
  counted: boolean;
  /** The subset of `columns` read outside the count-neutral regions
   * (projection, ordering, includes): a change touching none of them leaves
   * the root row set — and its count — where it was. */
  count: ColumnSet;
  /** The table takes part in deciding which rows the root level yields *or
   * where they sit*: `counted`, or the ordering reads it
   * (specs/subscriptions.md "Keyed refresh"). */
  placed: boolean;
  /** `count`'s columns plus the ordering's: a change touching none of them
   * leaves both the root row set and its order alone, so the rows a page
   * holds — and their positions — are unmoved. */
  place: ColumnSet;
}

/** table key (`schema.table`) → what the query reads there. Attached to Ctx
 * during a subscription compile; ordinary queries never allocate one. */
export type Footprint = Map<string, FootprintEntry>;

export function tableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

function entryFor(
  footprint: Footprint,
  schema: string,
  table: string,
): FootprintEntry {
  const key = tableKey(schema, table);
  const existing = footprint.get(key);
  if (existing !== undefined) return existing;
  const created: FootprintEntry = {
    columns: new Set(),
    scopes: 0,
    counted: false,
    count: new Set(),
    placed: false,
    place: new Set(),
  };
  footprint.set(key, created);
  return created;
}

/** Every recorder takes the compile's current `Region` (Ctx.neutral): a read
 * inside the projection joins `columns` alone, one inside the ORDER BY joins
 * `place` too, and one outside both joins `count` as well. The default is the
 * conservative side — an unmarked read decides rows. */
function mark(entry: FootprintEntry, region: Region): void {
  if (region === true) return;
  entry.placed = true;
  if (region === undefined) entry.counted = true;
}

export function recordTable(
  footprint: Footprint,
  schema: string,
  table: string,
  region?: Region,
): void {
  mark(entryFor(footprint, schema, table), region);
}

export function recordScope(
  footprint: Footprint,
  schema: string,
  table: string,
  region?: Region,
): void {
  const entry = entryFor(footprint, schema, table);
  entry.scopes++;
  mark(entry, region);
}

export function recordColumn(
  footprint: Footprint,
  schema: string,
  table: string,
  column: string,
  region?: Region,
): void {
  const entry = entryFor(footprint, schema, table);
  if (entry.columns !== 'all') entry.columns.add(column);
  if (region === true) return;
  entry.placed = true;
  if (entry.place !== 'all') entry.place.add(column);
  if (region !== undefined) return;
  entry.counted = true;
  if (entry.count !== 'all') entry.count.add(column);
}

export function recordAllColumns(
  footprint: Footprint,
  schema: string,
  table: string,
  region?: Region,
): void {
  const entry = entryFor(footprint, schema, table);
  entry.columns = 'all';
  if (region === true) return;
  entry.placed = true;
  entry.place = 'all';
  if (region !== undefined) return;
  entry.counted = true;
  entry.count = 'all';
}

// ---------------------- equality predicates (level 3) ----------------------

/** One indexable equality conjunct: the row survives narrowing only if the
 * column's normalized value is in `keys`. */
export interface EqPredicate {
  /** DB column name (matched against replication rows). */
  column: string;
  keys: Set<string>;
}

const NULL_KEY = '\0null';

/** Normalize one value to the equality-index key for its column family, or
 * undefined when the family (or this value) has no reliable canonical form
 * — parser parity between query parameters and replication-decoded values
 * (specs/subscriptions.md "Parser parity") holds only for families where
 * both sides reduce to the same primitive. */
export function normalizeEq(
  column: ColumnMeta,
  value: unknown,
): string | undefined {
  if (value === null) return NULL_KEY;
  if (value === undefined) return undefined;
  // A codec column's operand is a carrier and its replicated value the
  // stored form (B358): only the codec relates them, so no key is sound.
  if (column.codec !== undefined) return undefined;
  const family = column.decode;
  switch (family) {
    case 'number':
    case 'decimal': {
      const parsed = Number(value);
      return Number.isNaN(parsed) ? undefined : `n:${parsed}`;
    }
    case 'bigint':
      try {
        return `n:${BigInt(value as string | number | bigint)}`;
      } catch {
        return undefined;
      }
    case 'string':
    case 'time':
      return typeof value === 'object' ? undefined : `s:${value}`;
    case 'uuid':
      // Postgres compares uuids case-insensitively; text forms may differ.
      return `s:${String(value).toLowerCase()}`;
    case 'boolean':
      return typeof value === 'boolean' ? `b:${value}` : undefined;
    case 'date': {
      // A string on a `date` column binds verbatim, and Postgres reads its
      // leading date, time and offset ignored (B138) — a JS parse would
      // read an offset-less one in the host's zone.
      if (column.pgType === 'date' && typeof value === 'string') {
        const day = /^(\d{4}-\d{2}-\d{2})(?![\d-])/.exec(value);
        return day === null ? undefined : `d:${day[1]}`;
      }
      const date = value instanceof Date ? value : new Date(value as string);
      if (Number.isNaN(date.getTime())) return undefined;
      // A `date` column truncates: two values Postgres deems equal must get
      // one key (equal keys for unequal values only over-invalidate).
      return column.pgType === 'date'
        ? `d:${date.toISOString().slice(0, 10)}`
        : `d:${date.getTime()}`;
    }
    default:
      return family.startsWith('enum:') && typeof value !== 'object'
        ? `s:${value}`
        : undefined;
  }
}

// ---------------------- canonical query keys (B106) ----------------------

/** `time [(p)]`: `H[H]:MM[:SS[.fraction]]`. */
const TIME_TEXT = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/;
/** A time zone offset as Postgres accepts it on `timetz`. */
const OFFSET_TEXT = /^(?:(Z)|([+-])(\d{2})(?::?(\d{2})(?::?(\d{2}))?)?)$/;

/** A time of day as Postgres prints it (`HH:MM:SS`, a fraction with its
 * trailing zeros trimmed), in every `DateStyle`. Undefined for anything
 * else Postgres also accepts (`'1200'`, `'12:00 PM'`, `allballs`, seven or
 * more fraction digits, which it rounds). */
function timeText(raw: string): string | undefined {
  const match = TIME_TEXT.exec(raw);
  if (match === null) return undefined;
  const [, h, m, sec = '00', fraction = ''] = match;
  const hour = Number(h);
  const trimmed = fraction.replace(/0+$/, '');
  if (Number(m) > 59 || Number(sec) > 59) return undefined;
  if (hour > 24 || (hour === 24 && (m !== '00' || sec !== '00' || trimmed))) {
    return undefined;
  }
  return `${h.padStart(2, '0')}:${m}:${sec}${trimmed ? `.${trimmed}` : ''}`;
}

/** A `timetz` value as Postgres prints it: the time, then the offset as
 * `+HH`, `+HH:MM` or `+HH:MM:SS` (probed). Equality needs the same zone, so
 * the offset is part of the key. */
function timeTzText(raw: string): string | undefined {
  const split = /^(.*?)(Z|[+-][\d:]+)$/.exec(raw);
  if (split === null) return undefined;
  const time = timeText(split[1]);
  const offset = OFFSET_TEXT.exec(split[2]);
  if (time === undefined || offset === null) return undefined;
  const [, zulu, sign, hh = '00', mm = '00', ss = '00'] = offset;
  if (zulu !== undefined || (hh === '00' && mm === '00' && ss === '00')) {
    return `${time}+00`;
  }
  const tail = ss !== '00' ? `:${mm}:${ss}` : mm !== '00' ? `:${mm}` : '';
  return `${time}${sign}${hh}${tail}`;
}

/** A uuid as Postgres prints it: 32 hex digits, lowercase, 8-4-4-4-12. It
 * accepts braces and a hyphen after any group of four. */
function uuidText(raw: string): string | undefined {
  const bare = raw.replace(/^\{(.*)\}$/, '$1').replaceAll('-', '');
  if (!/^[0-9a-fA-F]{32}$/.test(bare)) return undefined;
  const hex = bare.toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${
    hex.slice(16, 20)
  }-${hex.slice(20)}`;
}

/** A query value's equality key (specs/subscription-index.md "Canonical
 * keys"): the key of the text Postgres prints for the stored value it
 * equals, so it meets the wire value's `normalizeEq` key. Undefined where no
 * rendering is sound, and the column is not pinned. `pgType` is the
 * column's type with a domain resolved to its base. */
export function queryEqKey(
  column: ColumnMeta,
  value: unknown,
  pgType: string = column.pgType,
): string | undefined {
  if (value === null) return NULL_KEY;
  // `=` under the collation is not an equality of any text form.
  if (column.nondeterministic === true) return undefined;
  // A float4 query value rounds on the server; a naive timestamp streams
  // through parsers that may be host-local (specs/scalars.md "Naive
  // timestamps"); bare bpchar compares without the trailing spaces it
  // streams.
  if (pgType === 'real' || pgType === 'bpchar' || isNaive(pgType)) {
    return undefined;
  }
  const padded = /^character\((\d+)\)$/.exec(pgType);
  if (padded !== null) {
    if (typeof value !== 'string') return undefined;
    const stripped = value.replace(/ +$/, '');
    const width = Number(padded[1]);
    const length = [...stripped].length;
    // Longer than the column after stripping: no stored value equals it.
    return `s:${
      length >= width ? stripped : stripped + ' '.repeat(width - length)
    }`;
  }
  if (/^time(?:\(\d\))? without time zone$/.test(pgType)) {
    const text = typeof value === 'string' ? timeText(value) : undefined;
    return text === undefined ? undefined : `s:${text}`;
  }
  if (/^time(?:\(\d\))? with time zone$/.test(pgType)) {
    const text = typeof value === 'string' ? timeTzText(value) : undefined;
    return text === undefined ? undefined : `s:${text}`;
  }
  if (pgType === 'uuid') {
    const text = typeof value === 'string' ? uuidText(value) : undefined;
    return text === undefined ? undefined : `s:${text}`;
  }
  return normalizeEq(column, value);
}

function isNaive(pgType: string): boolean {
  return pgType.startsWith('timestamp') &&
    pgType.includes('without time zone');
}

/** A column's type for key rendering: a domain resolves to its base, so a
 * domain over `character(4)` pads like one. Resolved against the artifact's
 * `enums` record, where `generate` carries every domain. */
export type TypeOf = (column: ColumnMeta) => string;

const plainType: TypeOf = (column) => column.pgType;

const domainTypes = new WeakMap<RuntimeSchema, TypeOf>();

export function typesOf(schema: RuntimeSchema | undefined): TypeOf {
  if (schema === undefined) return plainType;
  let types = domainTypes.get(schema);
  if (types === undefined) {
    const bases = new Map<string, string>();
    for (const meta of Object.values(schema.metadata.enums)) {
      if (meta.kind !== 'domain') continue;
      // Bare and as format_type quotes it (`"Email"`, B211).
      const quoted = `"${meta.pgName.replaceAll('"', '""')}"`;
      for (const name of [meta.pgName, quoted]) {
        bases.set(name, meta.baseType);
        bases.set(`${meta.schema}.${name}`, meta.baseType);
      }
    }
    types = (column) => {
      let type = column.pgType;
      // A domain over a domain: follow the chain, bounded.
      for (let hop = 0; hop < 8 && bases.has(type); hop++) {
        type = bases.get(type)!;
      }
      return type;
    };
    domainTypes.set(schema, types);
  }
  return types;
}

/** Query-side keys for one pinned column. */
function keysOf(
  column: ColumnMeta,
  values: unknown[],
  types: TypeOf,
): Set<string> | undefined {
  const keys = new Set<string>();
  const pgType = types(column);
  for (const value of values) {
    const key = queryEqKey(column, value, pgType);
    if (key === undefined) return undefined;
    keys.add(key);
  }
  return keys;
}

/** The equality value(s) one where-entry pins its column to, or undefined
 * when the entry is not a plain equality/IN conjunct. A column reference
 * (specs/column-refs.md) is a correlation, never a pin: `normalizeEq` cannot
 * be trusted to refuse one — the `uuid` family stringifies whatever it is
 * handed, and would pin the column to "[object object]". */
function equalityValues(value: unknown): unknown[] | undefined {
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return [value];
  }
  if (refKeyOf(value) !== undefined) return undefined;
  const condition = value as Rec;
  // Extra operator keys only make the real predicate stricter — indexing on
  // the equality conjunct alone stays sound (a superset match set can only
  // over-invalidate).
  if (condition.eq !== undefined && refKeyOf(condition.eq) === undefined) {
    return [condition.eq];
  }
  if (condition.isNull === true) return [null];
  if (Array.isArray(condition.in)) return [...condition.in];
  return undefined;
}

/** One pinned column of a `where`: the conjunct's raw values, kept for
 * re-normalization against a *different* column (join-key propagation). */
interface Pin {
  column: ColumnMeta;
  values: unknown[];
}

/** The indexable equality conjuncts of one `where`, by prop. Non-equality
 * conjuncts (other operators, relation predicates, OR/NOT blocks, full-text
 * search) are simply ignored — predicates are ANDed, so narrowing on any
 * subset of conjuncts never under-invalidates. */
function pinnedValues(
  model: RuntimeModel,
  where: Rec | undefined,
  types: TypeOf,
): Map<string, Pin> {
  const pins = new Map<string, Pin>();
  if (where === undefined) return pins;
  // No `undefined` member reaches here: the compiler, which runs first,
  // refuses one anywhere in a filter (B132).
  for (const [prop, value] of Object.entries(where)) {
    if (model.meta.columns[prop] === undefined) continue; // relation / logical
    if (model.shadowProps.has(prop)) continue; // lives on the i18n shadow table
    const column = columnOf(model, prop);
    if (column.custom !== undefined || column.decode === 'tsvector') continue;
    const values = equalityValues(value);
    if (values === undefined) continue;
    if (keysOf(column, values, types) === undefined) continue;
    pins.set(prop, { column, values });
  }
  return pins;
}

function predicatesOf(
  pins: Map<string, Pin>,
  types: TypeOf,
): EqPredicate[] | null {
  const predicates: EqPredicate[] = [];
  for (const { column, values } of pins.values()) {
    predicates.push({
      column: column.column,
      keys: keysOf(column, values, types)!,
    });
  }
  return predicates.length === 0 ? null : predicates;
}

/** Extract one table's indexable equality conjuncts from its `where`.
 * Returns null when nothing is extractable: the subscription stays a
 * level-1/2 candidate for every change on the table. */
export function extractEquality(
  model: RuntimeModel,
  where: Rec | undefined,
  schema?: RuntimeSchema,
): EqPredicate[] | null {
  const types = typesOf(schema);
  return predicatesOf(pinnedValues(model, where, types), types);
}

// ---------------------- include precision (M6) ----------------------

/** Join-key propagation (specs/subscription-index.md "Include precision"):
 * every relation pair whose local side the root `where` pins yields an
 * equality conjunct on the far column, re-normalized against the far
 * column's metadata. A decode-family mismatch (an int8 FK onto an int4 key)
 * would make the two canonical forms disagree ⇒ no propagation. */
function propagate(
  pins: Map<string, Pin>,
  far: RuntimeModel,
  pairs: readonly (readonly [string, string])[],
  types: TypeOf,
): EqPredicate[] | null {
  const predicates: EqPredicate[] = [];
  for (const [localProp, farProp] of pairs) {
    const pin = pins.get(localProp);
    if (pin === undefined) continue;
    const column = columnOf(far, farProp);
    if (column.decode !== pin.column.decode) continue;
    // Same family, but the far column's type renders its own keys (a
    // `character(6)` pads wider than a `character(4)`), and may have none.
    const keys = keysOf(column, pin.values, types);
    if (keys === undefined) continue;
    predicates.push({ column: column.column, keys });
  }
  return predicates.length === 0 ? null : predicates;
}

/** A polymorphic relation's arm as a static conjunct on the table its column
 * sits on (B105, specs/polymorphic-relations.md "Live queries"): a write to
 * another arm's rows never marks this reference. Null when there is no arm,
 * or its column has no reliable key form. */
function armConjunct(
  model: RuntimeModel,
  arm: Arm | undefined,
  types: TypeOf,
): EqPredicate[] | null {
  if (arm === undefined) return null;
  const column = columnOf(model, arm.column);
  const keys = keysOf(column, [...arm.values], types);
  return keys === undefined ? null : [{ column: column.column, keys }];
}

const AGGREGATE_BLOCKS: ReadonlySet<string> = new Set([
  '_avg',
  '_sum',
  '_min',
  '_max',
]);

/** A projected relation aggregate's references, one per lateral as
 * compile.ts#buildAggregates groups them: per relation, the columns picked
 * with `true` share one (`plain` tracks which relations have it across the
 * four blocks); a column with its own rows clause has its own. */
function aggregateEntries(
  value: { select: Rec },
  plain: Set<string>,
  entries: [string, Rec, 'embed' | 'count'][],
): void {
  for (const [prop, columns] of Object.entries(value.select)) {
    if (columns === undefined) continue;
    for (const pick of Object.values(columns as Rec)) {
      if (pick === undefined) continue;
      const rows = pick === true ? undefined : pick as Rec;
      if (
        rows !== undefined && Object.values(rows).some((v) => v !== undefined)
      ) {
        entries.push([prop, rows, 'count']);
      } else if (!plain.has(prop)) {
        plain.add(prop);
        entries.push([prop, {}, 'count']);
      }
    }
  }
}

/** The relation references one query level makes: `select`'s relation props
 * (a `select` ignores `include`, as selectionOf does), else `include`'s;
 * `_count` entries count as references too — a count lateral reads the
 * target with the same join and its own `where` (`_count: true` reads every
 * list relation) — and so do the relation aggregates' laterals. */
function relationEntries(
  model: RuntimeModel,
  level: Rec,
): [string, Rec, 'embed' | 'count'][] {
  const entries: [string, Rec, 'embed' | 'count'][] = [];
  const plain = new Set<string>();
  const source = (level.select ?? level.include) as Rec | undefined;
  for (const [prop, value] of Object.entries(source ?? {})) {
    if (value === undefined) continue;
    if (prop === '_count') {
      if (value === true) {
        // `_count: true` counts every list relation (compile.ts#buildCount).
        for (const [rel, meta] of Object.entries(model.meta.relations)) {
          if (meta.kind === 'hasMany' || meta.kind === 'hasManyThrough') {
            entries.push([rel, {}, 'count']);
          }
        }
        continue;
      }
      const counted = (value as { select: Rec }).select;
      for (const [countProp, arg] of Object.entries(counted)) {
        if (arg === undefined) continue;
        entries.push([countProp, arg === true ? {} : arg as Rec, 'count']);
      }
    } else if (AGGREGATE_BLOCKS.has(prop)) {
      aggregateEntries(value as { select: Rec }, plain, entries);
    } else if (model.meta.relations[prop] !== undefined) {
      entries.push([prop, value === true ? {} : value as Rec, 'embed']);
    }
  }
  return entries;
}

/** Whether a projected `_count` of this relation shares the embed's scope
 * when the same level also embeds it (B92, specs/subscription-membership.md
 * "Include plus its `_count`"). Both read the target through the same join
 * from the same parent rows, so the hop's join-key conjuncts — root-pin
 * propagation and the membership parent keys — bound the rows of both;
 * neither side's own `where` bounds the other's, so those drop. Direct
 * `hasMany` only: a through relation's count and embed reach the far table
 * through join rows the membership proof has not been extended to, and a
 * polymorphic relation's arms are data-dependent. A `_count` in `where` or
 * `orderBy` reads every candidate row's children, not the result's, and is
 * never shared — it is not a projection. */
export function sharesEmbedScope(relation: RuntimeRelation): boolean {
  return relation.kind === 'hasMany' && relation.through === undefined &&
    relation.discriminator === undefined;
}

/** Equality conjuncts per table key for a live query: the root `where`, each
 * include level's own `where` on its target, and first-hop join-key
 * propagation from a pinned root. A table referenced by more than one
 * relation path (two includes, a self-relation, an include plus its
 * `_count`) maps to null — one reference's conjuncts do not bound the other
 * reference's rows. Polymorphic includes contribute nothing: their arms'
 * membership is data-dependent. The inverse of one does: its arm is a
 * static conjunct on the table the discriminator sits on (armConjunct). */
export function extractLiveEquality(
  schema: RuntimeSchema,
  model: RuntimeModel,
  query: Rec,
): Map<string, EqPredicate[] | null> {
  const types = typesOf(schema);
  const conjuncts = new Map<string, EqPredicate[]>();
  const references = new Map<string, number>();
  const keyOf = (target: RuntimeModel) =>
    tableKey(target.meta.schema, target.meta.table);
  const refer = (key: string) =>
    references.set(key, (references.get(key) ?? 0) + 1);
  const add = (key: string, predicates: EqPredicate[] | null) => {
    if (predicates === null) return;
    conjuncts.set(key, [...(conjuncts.get(key) ?? []), ...predicates]);
  };
  // A tenant scope's equality on every tagged table the statement reads
  // (specs/tenant-scopes.md "Caches, live queries"): a level-3 key, so a
  // write in another tenant never routes here.
  const scope = query.$scope;
  const tenant = (target: RuntimeModel): EqPredicate[] | null => {
    const prop = target.meta.tenant;
    if (prop === undefined || typeof scope !== 'object' || scope === null) {
      return null;
    }
    const column = columnOf(target, prop);
    const keys = keysOf(column, Object.values(scope as Rec), types);
    return keys === undefined ? null : [{ column: column.column, keys }];
  };

  const walk = (
    level: RuntimeModel,
    query: Rec,
    rootPins: Map<string, Pin> | undefined,
  ): void => {
    const entries = relationEntries(level, query);
    // A relation this level both embeds and counts (projection only), on a
    // hop whose scope the count shares: one reference, join-key conjuncts
    // only (B92).
    const embedded = new Set(
      entries.filter(([, , kind]) => kind === 'embed').map(([prop]) => prop),
    );
    const shared = new Set(
      entries
        .filter(([prop, , kind]) =>
          kind === 'count' && embedded.has(prop) &&
          sharesEmbedScope(level.meta.relations[prop])
        )
        .map(([prop]) => prop),
    );
    for (const [prop, sub, kind] of entries) {
      const relation = level.meta.relations[prop];
      if (shared.has(prop)) {
        // The embed carries the reference and the propagation; the count
        // adds nothing, and neither side's own where is kept.
        if (kind === 'count') continue;
        const target = schema.models[relation.target];
        if (rootPins !== undefined) {
          add(
            keyOf(target),
            propagate(rootPins, target, relation.pairs, types),
          );
        }
        add(keyOf(target), armConjunct(target, relation.arm, types));
        add(keyOf(target), tenant(target));
        refer(keyOf(target));
        walk(target, sub, undefined);
        continue;
      }
      if (relation.discriminator !== undefined) {
        for (const arm of Object.values(relation.discriminator.map)) {
          refer(keyOf(schema.models[arm]));
        }
        continue;
      }
      const target = schema.models[relation.target];
      if (relation.through !== undefined) {
        const through = schema.models[relation.through];
        refer(keyOf(through));
        if (rootPins !== undefined) {
          add(
            keyOf(through),
            propagate(rootPins, through, relation.pairs, types),
          );
        }
        const arms = relation.throughArms;
        add(keyOf(through), armConjunct(through, arms?.near, types));
        add(keyOf(through), armConjunct(through, arms?.far, types));
        add(keyOf(through), tenant(through));
      } else {
        if (rootPins !== undefined) {
          add(
            keyOf(target),
            propagate(rootPins, target, relation.pairs, types),
          );
        }
        add(keyOf(target), armConjunct(target, relation.arm, types));
      }
      refer(keyOf(target));
      add(
        keyOf(target),
        extractEquality(target, sub.where as Rec | undefined, schema),
      );
      add(keyOf(target), tenant(target));
      walk(target, sub, undefined);
    }
  };

  const rootKey = keyOf(model);
  const rootPins = pinnedValues(model, query.where as Rec | undefined, types);
  refer(rootKey);
  add(rootKey, predicatesOf(rootPins, types));
  add(rootKey, tenant(model));
  walk(model, query, rootPins);

  const result = new Map<string, EqPredicate[] | null>();
  for (const [key, count] of references) {
    result.set(key, count === 1 ? conjuncts.get(key) ?? null : null);
  }
  return result;
}

// ---------------------- dynamic membership (M7) ----------------------

/** One membership conjunct extracted from a result
 * (specs/subscription-membership.md): the parent keys of one hop, or
 * `keys: null` when a value had no canonical form — that hop stays at the
 * floor (doubt). */
export interface MembershipConjunct {
  /** Include path, for the cap diagnostic. */
  path: string;
  /** DB column on the registered table. */
  column: string;
  keys: Set<string> | null;
}

function collectKeys(
  source: KeySource,
  rows: Rec[],
): Set<string> | null {
  // A join under a nondeterministic collation pairs rows whose texts
  // differ, and a naive timestamp's key depends on the parsing host (the
  // relay's may not be this one): neither has a sound key
  // (specs/subscription-index.md "Canonical keys").
  if (
    source.column.nondeterministic === true || isNaive(source.column.pgType)
  ) {
    return null;
  }
  const keys = new Set<string>();
  for (const row of rows) {
    if (
      source.arm !== undefined &&
      !source.arm.values.includes(String(row[source.arm.alias]))
    ) continue;
    const raw = row[source.alias];
    const values = source.list ? (raw as unknown[] | null) ?? [] : [raw];
    for (const value of values) {
      // A NULL join key never satisfies an equality join — no child row can
      // hang off it, so it contributes no key (adding one would only
      // over-route).
      if (value === null) continue;
      const key = normalizeEq(source.column, value);
      if (key === undefined) return null;
      keys.add(key);
    }
  }
  return keys;
}

/** Walk one result level by level and extract every hop's parent-key set
 * from the raw rows (pre-decode: JSON-transported values normalize like
 * wire values do). Nested hops use the nested rows as their parent level;
 * polymorphic children recurse per arm plan. Returns the conjuncts per
 * table key — a table reached by one hop only, so each list holds one
 * conjunct per join column. */
export function extractMembership(
  plan: RowPlan,
  rows: Rec[],
): Map<string, MembershipConjunct[]> {
  const out = new Map<string, MembershipConjunct[]>();
  const walk = (level: RowPlan, levelRows: Rec[]): void => {
    for (const source of level.membership ?? []) {
      const list = out.get(source.table) ?? [];
      list.push({
        path: source.path,
        column: source.column.column,
        keys: collectKeys(source, levelRows),
      });
      out.set(source.table, list);
    }
    for (const [prop, propPlan] of Object.entries(level.props)) {
      if (propPlan.kind !== 'row') continue;
      const children: Rec[] = [];
      for (const row of levelRows) {
        const value = row[prop];
        if (value === null || value === undefined) continue;
        if (propPlan.many) children.push(...(value as Rec[]));
        else children.push(value as Rec);
      }
      const arms = propPlan.row.arms;
      if (arms === undefined) {
        walk(propPlan.row, children);
        continue;
      }
      const byArm = new Map<string, Rec[]>();
      for (const child of children) {
        const arm = child['__arm'] as string;
        const group = byArm.get(arm) ?? [];
        group.push(child);
        byArm.set(arm, group);
      }
      for (const [arm, group] of byArm) walk(arms[arm], group);
    }
  };
  walk(plan, rows);
  return out;
}

/** Canonical text of a membership registration on one table — equal text ⇔
 * equal key sets, so an unchanged result costs no trie work. */
export function membershipSignature(conjuncts: EqPredicate[]): string {
  return conjuncts
    .map((pred) => `${pred.column}=${[...pred.keys].sort().join(',')}`)
    .join(';');
}

function whereReadsShadow(model: RuntimeModel, where: unknown): boolean {
  if (where === null || typeof where !== 'object') return false;
  for (const [key, value] of Object.entries(where as Rec)) {
    if (value === undefined) continue;
    if (key === 'AND' || key === 'OR' || key === 'NOT') {
      const parts = Array.isArray(value) ? value : [value];
      if (parts.some((part) => whereReadsShadow(model, part))) return true;
    } else if (model.shadowProps.has(key) || refersToShadow(model, value)) {
      return true;
    }
  }
  return false;
}

/** Whether a condition holds a column reference (specs/column-refs.md) that
 * ends on one of `model`'s translated props, at any depth — operator values,
 * nested operands, relation filters. Only the last segment is read: a
 * reference through a hop, or one inside a relation filter naming another
 * row, then counts too, which is the sound side — the shadow table's
 * membership merely stays at the floor. */
function refersToShadow(model: RuntimeModel, value: unknown): boolean {
  if (
    value === null || typeof value !== 'object' || value instanceof Date ||
    value instanceof Uint8Array
  ) return false;
  const column = refColumnOf(value);
  if (column !== undefined) return model.shadowProps.has(column);
  const entries = Array.isArray(value) ? value : Object.values(value);
  return entries.some((entry) => refersToShadow(model, entry));
}

/** Whether one query level's row set or window depends on its i18n shadow
 * table: a `where` (any nesting), `orderBy` or `distinct` over a translated
 * prop — or an order operand naming one (`rank: { $ref }`). When it does, a
 * shadow row of a parent outside the result can move a row into it, so
 * membership on the shadow table is unsound for that level; when it does
 * not, shadow rows only project and the level's own PKs bound exactly the
 * shadow rows that matter. */
export function levelReadsShadow(model: RuntimeModel, level: Rec): boolean {
  if (model.meta.i18n === undefined) return false;
  if (whereReadsShadow(model, level.where)) return true;
  const orderBy = (level.orderBy as Rec | undefined) ?? {};
  for (const [prop, value] of Object.entries(orderBy)) {
    if (model.shadowProps.has(prop) || refersToShadow(model, value)) {
      return true;
    }
  }
  for (const prop of (level.distinct as string[] | undefined) ?? []) {
    if (model.shadowProps.has(prop)) return true;
  }
  return false;
}
