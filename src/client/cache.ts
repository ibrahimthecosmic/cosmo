// The statement cache (specs/statement-cache.md): compile once per query
// shape. A miss compiles in recording mode — every `param` site yields a
// Placeholder — renders the fragment tree to text once, and keeps the text,
// the value-extraction list and the compile's byproducts (decode plan,
// footprint, images, …) under the shape key. Later queries of the same
// shape skip the compiler: values are read along the recorded paths and the
// statement dispatches through `sql.unsafe(text, values)` — the same path a
// miss takes after compiling, so hits and misses cannot diverge.
//
// A query's `signal` (specs/cancellation.md) is skipped at the top level of
// both keys: a per-call value, and a function-bearing object that would
// otherwise leave every signalled query without a canonical form.
//
// Keys are two-stage. The *structure key* (every leaf masked) picks a
// bucket; the *shape key* — computed per candidate entry from the value
// paths that entry's compile recorded — masks exactly those subtrees (with
// type/sign/zero markers) and keeps every other leaf literal. Whatever the
// compiler read without binding it is therefore literal in the key, so a
// site that steers SQL text from a raw leaf is automatically shape-correct
// (it merely fragments the cache); only values that are bound *and* steer
// text need a marker, and those are the numeric classes (`take` sign,
// `page` one, `pageSize`/`skip` zero) and the lang decisions.
import type { Fragment, Sql } from 'postgres';
import type { CompiledSql } from '../types/results.ts';
import { dateKey } from './decode.ts';
import { CosmoError } from './errors.ts';
import {
  type Ctx,
  MAX_FILTER_DEPTH,
  newRecording,
  type Path,
  Placeholder,
  showPath,
  type ValueNode,
} from './context.ts';
import { illFormedAt } from './intake.ts';

type Rec = Record<string, unknown>;

// ---------------------- keys ----------------------

/** The default shape marker of a bound value: its type class (JSON filter
 * modes follow the sample's type), and for numbers the sign/zero/one
 * classes the compiler's `offset`/reversal decisions read
 * (specs/statement-cache.md "Values and shape"). */
export function markerOf(value: unknown): string {
  if (value === null) return '∅';
  switch (typeof value) {
    case 'boolean':
      return 'b';
    case 'number':
      return value < 0 ? 'n-' : value === 0 ? 'n0' : value === 1 ? 'n1' : 'n';
    case 'string':
      return 's';
    case 'bigint':
      return 'big';
    case 'object':
      if (value instanceof Date) return 'd';
      if (value instanceof Uint8Array) return 'y';
      if (Array.isArray(value)) return value.length === 0 ? '[]' : '[·]';
      return '{·}';
    default:
      // undefined/functions/symbols never reach a value site (the compiler
      // skips undefined entries; the structure key rejects functions).
      return '?';
  }
}

function isLeaf(value: unknown): boolean {
  return value === null || typeof value !== 'object' ||
    value instanceof Date || value instanceof Uint8Array;
}

/** Literal canonical form of a shape leaf (share.ts#canonical's leaf
 * rules). */
function literal(value: unknown): string | undefined {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return `n:${value}`;
    case 'boolean':
      return `b:${value}`;
    case 'bigint':
      return `big:${value}`;
    case 'undefined':
      // An array element, or an object entry below the top level.
      return 'u';
    case 'object': {
      if (value instanceof Date) return dateKey(value);
      let hex = 'bytes:';
      for (const byte of value as Uint8Array) {
        hex += byte.toString(16).padStart(2, '0');
      }
      return hex;
    }
    default:
      // Functions/symbols have no canonical form: the query is uncacheable.
      return undefined;
  }
}

/** Deeper than every filter the compiler accepts (`MAX_FILTER_DEPTH` path
 * segments, each one level here), with room for the query's own levels. */
const WALK_DEPTH = MAX_FILTER_DEPTH + 16;

/** Quoted object keys, memoized: the keys of a query are overwhelmingly
 * the schema's prop names and operators, so a small cache beats quoting on
 * every walk. Bounded — JSON write values contribute arbitrary keys. */
const quotedKeys = new Map<string, string>();

function quoteKey(key: string): string {
  let quoted = quotedKeys.get(key);
  if (quoted === undefined) {
    quoted = JSON.stringify(key);
    if (quotedKeys.size < 4096) quotedKeys.set(key, quoted);
  }
  return quoted;
}

/** Walk a query in the order the compiler does (object keys in insertion
 * order — the compiler emits conjuncts in that order, so key order IS
 * shape; `undefined` top-level options skipped). Leaves render literally (shape
 * mode) or masked (structure mode); `values` (shape mode) masks the
 * recorded value subtrees; the structure mode collapses leaf-only arrays so
 * list length never splits a bucket. */
function walk(
  value: unknown,
  values: ValueNode | undefined,
  structure: boolean,
  seen: Set<object>,
  top = false,
  depth = 0,
): string | undefined {
  if (values?.markers !== undefined) {
    let marker = markerOf(value);
    for (const extra of values.markers.values()) marker += extra.of(value);
    return marker;
  }
  if (isLeaf(value)) {
    if (!structure) return literal(value);
    if (typeof value === 'function' || typeof value === 'symbol') {
      return undefined;
    }
    return value === null ? '∅' : value === undefined ? 'u' : '·';
  }
  const object = value as object;
  // A query nested past any filter's depth cap has no key: it compiles
  // fresh, and the compiler's refusal names it (context.ts#filterDepth)
  // instead of this walk overflowing the stack first (B136).
  if (depth > WALK_DEPTH) return undefined;
  // deno-coverage-ignore-start -- a reference cycle cannot come from the
  // typed surface (share.ts takes the same stance).
  if (seen.has(object)) return undefined;
  // deno-coverage-ignore-stop
  seen.add(object);
  let out: string | undefined;
  if (Array.isArray(object)) {
    // A function is no leaf value: `$sql: [a, b]` collapsed to `[·]` and was
    // cached, with no shape key to find it by — the compile threw (B277).
    if (
      structure &&
      object.every((entry) =>
        isLeaf(entry) && typeof entry !== 'function' &&
        typeof entry !== 'symbol'
      )
    ) {
      out = object.length === 0 ? '[]' : '[·]';
    } else {
      out = '[';
      for (let index = 0; index < object.length; index++) {
        const part = walk(
          object[index],
          values?.children.get(index),
          structure,
          seen,
          false,
          depth + 1,
        );
        if (part === undefined) {
          out = undefined;
          break;
        }
        out += index === 0 ? part : `,${part}`;
      }
      if (out !== undefined) out += ']';
    }
  } else {
    out = '{';
    let first = true;
    for (const key in object) {
      const entry = (object as Rec)[key];
      // A top-level option left `undefined` is absent (`findMany({ where:
      // undefined })` is no `where`). Anywhere deeper it is part of the
      // shape: the compiler refuses one in a filter (B132), and a key that
      // dropped it would let a warm `{ where: {} }` entry answer
      // `{ where: { id: undefined } }` — every row — without compiling.
      if (entry === undefined && top) continue;
      // `signal` is a per-call value, never part of a statement's shape
      // (specs/cancellation.md): skipped so signalled and unsignalled
      // queries of one shape share an entry — and because an AbortSignal's
      // interface members are enumerable on the prototype, so walking one
      // would find functions there and leave the query with no canonical
      // form at all.
      if (top && key === 'signal') continue;
      // `label` is the call site's, added at dispatch as a comment (B239):
      // labelled and unlabelled queries of one shape share the entry.
      if (top && key === 'label') continue;
      const part = walk(
        entry,
        values?.children.get(key),
        structure,
        seen,
        false,
        depth + 1,
      );
      if (part === undefined) {
        out = undefined;
        break;
      }
      out += `${first ? '' : ','}${quoteKey(key)}:${part}`;
      first = false;
    }
    if (out !== undefined) out += '}';
  }
  seen.delete(object);
  return out;
}

/** The bucket key: operation + the query with every leaf masked. Undefined
 * when the query has no canonical form (a function or symbol inside it) —
 * such queries compile fresh every time. */
export function structureKey(op: string, query: Rec): string | undefined {
  const body = walk(query, undefined, true, new Set(), true);
  return body === undefined ? undefined : `${op}|${body}`;
}

/** The entry key: the query with the recorded value subtrees masked by
 * their markers and every other leaf literal. */
export function shapeKey(query: Rec, values: ValueNode): string {
  return walk(query, values, false, new Set(), true)!;
}

/** The read cache's key body (specs/read-cache.md "The key"): the same walk
 * with nothing masked at all, so two reads differing only in a bound value
 * are two keys — which is what a cache of results, rather than of compiled
 * shapes, has to distinguish. Undefined when the query has no canonical
 * form, which is how a `$sql` fragment (a function in the query object)
 * takes itself out of the cache. */
export function literalKey(op: string, query: Rec): string | undefined {
  const body = walk(query, undefined, false, new Set(), true);
  return body === undefined ? undefined : `${op}|${body}`;
}

// ---------------------- rendering ----------------------

/** The driver's fragment classes, learnt from instances rather than
 * imported: the package's export map does not expose `src/types.js`. */
interface Kinds {
  query: object;
  identifier: object;
  parameter: object;
  builder: object;
}

let kinds: Kinds | undefined;

function kindsOf(sql: Sql): Kinds {
  if (kinds === undefined) {
    const probe = sql as unknown as (first: unknown) => object;
    kinds = {
      query: Object.getPrototypeOf(sql``),
      identifier: Object.getPrototypeOf(probe('x')),
      parameter: Object.getPrototypeOf(sql.json(null)),
      builder: Object.getPrototypeOf(probe({})),
    };
  }
  return kinds;
}

interface Q {
  strings: string[];
  args: unknown[];
}

export interface Rendered {
  text: string;
  /** Rendered parameters in `$n` order: Placeholders for bound values,
   * anything else a constant of the shape. */
  params: unknown[];
}

/** Render a fragment tree to statement text + `$n` parameters exactly as
 * the driver's `stringify` would (connection.js `build`): nested fragments
 * inline, identifiers escape, everything else becomes the next parameter.
 * Pinned equal to the driver's own serializer over the whole unit corpus
 * (tests/unit/util.ts#render). */
export function render(sql: Sql, fragment: Fragment): Rendered {
  const params: unknown[] = [];
  const text = renderFragment(fragment as unknown as Q, params, kindsOf(sql));
  return { text, params };
}

function renderFragment(q: Q, params: unknown[], kinds: Kinds): string {
  let text = q.strings[0];
  for (let i = 1; i < q.strings.length; i++) {
    text += renderValue(q.args[i - 1], params, kinds) + q.strings[i];
  }
  return text;
}

function renderValue(x: unknown, params: unknown[], kinds: Kinds): string {
  const proto = x === null || typeof x !== 'object'
    ? null
    : Object.getPrototypeOf(x);
  if (proto === kinds.builder) {
    // The compiler never builds with `sql(object)`/`sql(array)` helpers
    // (query-compilation.md runtime notes); a future misuse fails loudly
    // rather than miscompiling.
    throw new CosmoError({
      reason: 'internal',
      message:
        'cosmo: the statement cache cannot render a driver helper (sql(object)) — compile with identifiers and fragments',
    });
  }
  if (proto === kinds.query) return renderFragment(x as Q, params, kinds);
  if (proto === kinds.identifier) return (x as { value: string }).value;
  if (
    Array.isArray(x) && x.length > 0 &&
    Object.getPrototypeOf(x[0]) === kinds.query
  ) {
    // Fragment arrays: a driver feature the compiler does not use, mirrored
    // for serializer fidelity (the driver joins with a leading space).
    return x.reduce<string>(
      (acc, part) => `${acc} ${renderFragment(part as Q, params, kinds)}`,
      '',
    );
  }
  const value = proto === kinds.parameter ? (x as { value: unknown }).value : x;
  if (value === undefined) {
    throw new CosmoError({
      reason: 'internal',
      message:
        'cosmo: undefined value in a compiled statement (the driver rejects undefined parameters)',
    });
  }
  params.push(x);
  return `$${params.length}`;
}

/** The text and parameter values a dispatched query carries
 * (specs/observability.md): a cache dispatch is `unsafe(text, values)` — an
 * untagged query whose one string is the text — and a cache-off dispatch is
 * a tagged fragment, rendered. Typed-parameter wrappers (`sql.json`) are
 * unwrapped to their values. */
export function describe(sql: Sql, statement: Fragment): CompiledSql {
  const query = statement as unknown as Q & { tagged: boolean };
  const rendered: Rendered = query.tagged
    ? render(sql, statement)
    : { text: query.strings[0], params: query.args };
  const { parameter } = kindsOf(sql);
  return {
    text: rendered.text,
    params: rendered.params.map((entry) =>
      entry !== null && typeof entry === 'object' &&
        Object.getPrototypeOf(entry) === parameter
        ? (entry as { value: unknown }).value
        : entry
    ),
  };
}

// ---------------------- extraction ----------------------

type Extraction =
  | {
    kind: 'value';
    paths: readonly Path[];
    transform: ((value: unknown) => unknown) | undefined;
    many: boolean;
  }
  | { kind: 'constant'; value: unknown };

function extractionOf(params: unknown[]): Extraction[] {
  return params.map((entry) =>
    entry instanceof Placeholder
      ? {
        kind: 'value',
        paths: entry.paths,
        transform: entry.transform,
        many: entry.many,
      }
      : { kind: 'constant', value: entry }
  );
}

/** Every bound value, on a hit and a miss alike, is checked for a lone
 * surrogate before it binds (B308): the one place every query value passes
 * through, with its path. */
function refuseIllFormed(value: unknown, path: Path): void {
  const found = illFormedAt(value, path);
  if (found === undefined) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: \`${
      showPath(found.at)
    }\`: a string with a lone surrogate at offset ${found.offset} — it is not well-formed UTF-16, and Postgres would store U+FFFD in its place (check the input's decoding, or String.prototype.toWellFormed it)`,
  });
}

/** Read one recorded path off a query of the entry's shape. A missing step
 * or an undefined leaf cannot happen for a same-shape query; it means an
 * extraction path disagrees with the compiler's traversal — a contract
 * violation, thrown before anything reaches the database. */
export function readPath(query: Rec, path: Path): unknown {
  let current: unknown = query;
  for (const step of path) {
    if (current === null || typeof current !== 'object') {
      current = undefined;
      break;
    }
    current = (current as Rec)[step as string];
  }
  if (current === undefined) {
    throw new CosmoError({
      reason: 'internal',
      message: `cosmo: statement cache found no value at ${
        JSON.stringify(path)
      } in a query of a cached shape — extraction path disagrees with the compiler`,
    });
  }
  return current;
}

function extract(extraction: readonly Extraction[], query: Rec): unknown[] {
  return extraction.map((entry) => {
    if (entry.kind === 'constant') return entry.value;
    const values = entry.paths.map((path) => {
      const value = readPath(query, path);
      refuseIllFormed(value, path);
      return value;
    });
    if (entry.many) return entry.transform!(values);
    return entry.transform === undefined
      ? values[0]
      : entry.transform(values[0]);
  });
}

// ---------------------- structural comparison / freezing -----------------

/** Structural equality for shadow comparison: plain objects by own
 * enumerable keys, arrays in order, Map/Set by content, Dates by time,
 * bytes by value, functions by both-being-functions (decoders are fresh
 * closures per compile). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'function') return true;
  if (typeof a !== 'object' || a === null || b === null) {
    return typeof a === 'number' && Number.isNaN(a) &&
      Number.isNaN(b as number);
  }
  if (a instanceof Date) {
    return b instanceof Date && a.getTime() === b.getTime();
  }
  if (a instanceof Uint8Array) {
    return b instanceof Uint8Array && a.length === b.length &&
      a.every((byte, index) => byte === b[index]);
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length &&
      a.every((entry, index) => deepEqual(entry, b[index]));
  }
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !deepEqual(value, b.get(key))) return false;
    }
    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    for (const value of a) if (!b.has(value)) return false;
    return true;
  }
  if (Array.isArray(b) || b instanceof Map || b instanceof Set) return false;
  const keysA = Object.keys(a as Rec);
  const keysB = Object.keys(b as Rec);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b as Rec, key)) return false;
    if (!deepEqual((a as Rec)[key], (b as Rec)[key])) return false;
  }
  return true;
}

/** Freeze a compile's byproducts so a shared plan cannot be mutated by any
 * hit (specs/statement-cache.md proof obligation 3). Skips `args`: those
 * are the caller's own objects (Custom resolver arguments), and Maps/Sets
 * (footprints), which hold no plan state. */
export function deepFreeze(value: unknown): void {
  if (
    value === null || typeof value !== 'object' || Object.isFrozen(value) ||
    value instanceof Map || value instanceof Set || value instanceof Date ||
    value instanceof Uint8Array
  ) return;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
    return;
  }
  for (const [key, entry] of Object.entries(value as Rec)) {
    if (key !== 'args') deepFreeze(entry);
  }
}

// ---------------------- the cache ----------------------

/** What every compile function returns: the statement plus shape-derived
 * byproducts. */
export interface Compiled {
  statement: Fragment;
}

/** An op-specific environment signature: compile-time inputs that are
 * neither query values nor client constants (a mutation's watched tables).
 * Evaluated against a candidate entry's byproducts at lookup. */
export type EnvOf<B> = (ctx: Ctx, byproducts: Omit<B, 'statement'>) => string;

interface Entry {
  structure: string;
  shape: string;
  env: string;
  values: ValueNode;
  text: string;
  extraction: Extraction[];
  byproducts: Rec;
  /** What holding the entry is estimated to cost (`entryBytes`). */
  bytes: number;
  /** Nodes in `values`, counted as they were recorded. */
  nodes: number;
  /** Dispatches so far; the second one may prepare. */
  uses: number;
  /** Dispatched prepared, so counted against the prepared budget. */
  prepared: boolean;
}

export interface CacheOptions {
  /** Entry cap (LRU). */
  statements: number;
  /** Ceiling on the entries' estimated bytes (LRU), default 64 MiB. */
  maxBytes?: number;
  /** Most distinct shapes dispatched as prepared statements, default 512. */
  preparedShapes?: number;
  /** Compile fresh on every hit too and throw on any difference. */
  shadow: boolean;
}

export interface CacheStats {
  hits: number;
  compiles: number;
  /** Compiles whose result was not stored (CustomSql, uncanonical query, or
   * one estimated past `maxBytes` on its own). */
  bypasses: number;
  size: number;
  /** The held entries' estimated bytes — the gauge `maxBytes` bounds. */
  bytes: number;
  /** Distinct shapes dispatched prepared — the gauge `preparedShapes`
   * bounds. */
  prepared: number;
}

export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_PREPARED_SHAPES = 512;

/** A shape's first dispatch and every dispatch past the prepared budget:
 * an unnamed statement on the extended protocol, which the server forgets
 * when the next one arrives (B158). */
const UNPREPARED = { prepare: false, simple: false };
/** A shape seen before, within the budget: prepared, as a tagged fragment
 * is (`unsafe` alone would default to unprepared, and to the simple
 * protocol when there are no parameters). */
const PREPARED = { prepare: true, simple: false };

/** An entry's estimated footprint in bytes, calibrated on V8 against the
 * heap a full cache of heavy request-shaped entries held (B158): the value
 * tree's nodes (an object and a Map each) dominate, then the keys and the
 * text, the decode plan growing with the text, and the extraction paths.
 * An estimate, like the read cache's: a bound that holds within a small
 * factor, cheap to take once per compile. */
function entryBytes(entry: Omit<Entry, 'bytes'>): number {
  let steps = 0;
  for (const item of entry.extraction) {
    if (item.kind === 'value') {
      for (const path of item.paths) steps += path.length;
    }
  }
  return 320 * entry.nodes + entry.structure.length + entry.shape.length +
    4 * entry.text.length + 16 * steps + 64 * entry.extraction.length;
}

interface Fresh<B> {
  rendered: Rendered;
  byproducts: Omit<B, 'statement'>;
  values: ValueNode;
  nodes: number;
  bypass: boolean;
}

export class StatementCache {
  private readonly buckets = new Map<string, Entry[]>();
  /** LRU order: least recently used first (Map insertion order). */
  private readonly order = new Map<Entry, true>();
  private readonly capacity: number;
  private readonly maxBytes: number;
  private readonly preparedShapes: number;
  readonly shadow: boolean;
  readonly stats: CacheStats = {
    hits: 0,
    compiles: 0,
    bypasses: 0,
    size: 0,
    bytes: 0,
    prepared: 0,
  };

  constructor(options: CacheOptions) {
    this.capacity = options.statements;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.preparedShapes = options.preparedShapes ?? DEFAULT_PREPARED_SHAPES;
    this.shadow = options.shadow;
  }

  /** Compile-or-hit for one operation. `makeCtx` builds the compile
   * context (fresh per call: it carries the connection and per-call
   * selfWrite scope); `envOf` contributes the environment signature. */
  run<B extends Compiled>(
    op: string,
    query: Rec,
    connection: Sql,
    makeCtx: () => Ctx,
    compile: (ctx: Ctx) => B,
    envOf?: EnvOf<B>,
  ): B {
    const structure = structureKey(op, query);
    const ctx = makeCtx();
    if (structure !== undefined) {
      const bucket = this.buckets.get(structure);
      if (bucket !== undefined) {
        for (const entry of bucket) {
          if (entry.shape !== shapeKey(query, entry.values)) continue;
          if (
            entry.env !==
              (envOf?.(ctx, entry.byproducts as Omit<B, 'statement'>) ?? '')
          ) continue;
          this.touch(entry);
          this.stats.hits++;
          const values = extract(entry.extraction, query);
          if (this.shadow) {
            this.shadowCheck(op, query, entry, values, makeCtx, compile, envOf);
          }
          return this.dispatch(connection, entry, values, labelIn(query)) as B;
        }
      }
    }
    // Miss: record, render, extract (the same way a hit will), store.
    const fresh = this.compileFresh(ctx, compile);
    const held: Omit<Entry, 'bytes'> = {
      structure: structure ?? '',
      shape: shapeKey(query, fresh.values),
      env: envOf?.(ctx, fresh.byproducts) ?? '',
      values: fresh.values,
      text: fresh.rendered.text,
      extraction: extractionOf(fresh.rendered.params),
      byproducts: fresh.byproducts as Rec,
      uses: 0,
      prepared: false,
      nodes: fresh.nodes,
    };
    const entry: Entry = { ...held, bytes: 0 };
    deepFreeze(entry.byproducts);
    const values = extract(entry.extraction, query);
    // The extraction must reproduce what the compile bound: a disagreement
    // here is a wrong path, caught on the very first compile of the shape.
    fresh.rendered.params.forEach((bound, index) => {
      if (
        bound instanceof Placeholder && !deepEqual(bound.value, values[index])
      ) {
        throw new CosmoError({
          reason: 'internal',
          message:
            `cosmo: statement cache extraction for ${op} disagrees with the compiler at $${
              index + 1
            } (${JSON.stringify(bound.paths)})`,
        });
      }
    });
    this.stats.compiles++;
    if (
      fresh.bypass || structure === undefined ||
      (entry.bytes = entryBytes(held)) > this.maxBytes
    ) {
      this.stats.bypasses++;
      // Never stored, so never seen again as itself: as a tagged fragment
      // would run (the driver prepares by default).
      return this.dispatch(
        connection,
        entry,
        values,
        labelIn(query),
        true,
      ) as B;
    }
    this.store(entry);
    return this.dispatch(connection, entry, values, labelIn(query)) as B;
  }

  private compileFresh<B extends Compiled>(
    ctx: Ctx,
    compile: (ctx: Ctx) => B,
  ): Fresh<B> {
    const rec = newRecording();
    ctx.rec = rec;
    const { statement, ...byproducts } = compile(ctx);
    return {
      rendered: render(ctx.sql, statement),
      byproducts,
      values: rec.values,
      nodes: rec.nodes,
      bypass: rec.bypass,
    };
  }

  /** Prepared from a shape's second dispatch, while the budget lasts
   * (B158). The driver keeps every statement it prepares for the life of
   * the connection — its per-connection map never evicts, and the server
   * holds the plan too (~45 KB of client heap and ~33 KB of backend memory
   * each, measured) — so a request-shaped workload whose every call is a
   * new shape grew both without bound. A shape seen once never prepares;
   * past `preparedShapes` distinct shapes nothing new does. A shape's uses
   * are counted per client, not per connection: the pool's other
   * connections prepare it on their own first dispatch, as the driver
   * always did. */
  private dispatch(
    connection: Sql,
    entry: Entry,
    values: unknown[],
    label: string | undefined,
    bypassed = false,
  ): Compiled {
    let prepare = bypassed || entry.prepared;
    if (
      !prepare && entry.uses > 0 && this.stats.prepared < this.preparedShapes
    ) {
      entry.prepared = prepare = true;
      this.stats.prepared++;
    }
    entry.uses++;
    const statement = connection.unsafe(
      label === undefined ? entry.text : `/* ${label} */ ${entry.text}`,
      values as never[],
      prepare ? PREPARED : UNPREPARED,
    );
    if (label !== undefined) LABELS.set(statement, label);
    return { ...entry.byproducts, statement };
  }

  /** Differential mode (specs/statement-cache.md "Differential mode"): the
   * fresh compile must agree with the entry on text, shape key,
   * environment, parameters and byproducts. */
  private shadowCheck<B extends Compiled>(
    op: string,
    query: Rec,
    entry: Entry,
    values: unknown[],
    makeCtx: () => Ctx,
    compile: (ctx: Ctx) => B,
    envOf: EnvOf<B> | undefined,
  ): void {
    const ctx = makeCtx();
    const fresh = this.compileFresh(ctx, compile);
    const fail = (what: string): never => {
      throw new CosmoError({
        reason: 'internal',
        message: `cosmo: statement cache shadow mismatch for ${op}: ${what}`,
      });
    };
    if (fresh.rendered.text !== entry.text) {
      let at = 0;
      while (
        at < entry.text.length && entry.text[at] === fresh.rendered.text[at]
      ) at++;
      fail(
        `text differs at position ${at} (cached …${
          entry.text.slice(at, at + 40)
        }, fresh …${fresh.rendered.text.slice(at, at + 40)})`,
      );
    }
    const shape = shapeKey(query, fresh.values);
    if (shape !== entry.shape) fail(`shape key differs (${shape})`);
    const env = envOf?.(ctx, fresh.byproducts) ?? '';
    if (env !== entry.env) fail(`environment differs (${env})`);
    // Equal texts carry equal `$n` counts, so a positional compare suffices.
    const bound = fresh.rendered.params.map((param) =>
      param instanceof Placeholder ? param.value : param
    );
    bound.forEach((value, index) => {
      if (!deepEqual(value, values[index])) {
        fail(`parameter $${index + 1} differs`);
      }
    });
    if (!deepEqual(fresh.byproducts, entry.byproducts)) fail('plan differs');
  }

  private store(entry: Entry): void {
    let bucket = this.buckets.get(entry.structure);
    if (bucket === undefined) {
      bucket = [];
      this.buckets.set(entry.structure, bucket);
    }
    bucket.push(entry);
    this.order.set(entry, true);
    this.stats.size = this.order.size;
    this.stats.bytes += entry.bytes;
    while (
      this.order.size > this.capacity || this.stats.bytes > this.maxBytes
    ) {
      const oldest = this.order.keys().next().value!;
      this.evict(oldest);
    }
  }

  private touch(entry: Entry): void {
    this.order.delete(entry);
    this.order.set(entry, true);
  }

  private evict(entry: Entry): void {
    this.order.delete(entry);
    const bucket = this.buckets.get(entry.structure)!;
    const index = bucket.indexOf(entry);
    bucket.splice(index, 1);
    if (bucket.length === 0) this.buckets.delete(entry.structure);
    this.stats.size = this.order.size;
    this.stats.bytes -= entry.bytes;
  }
}

/** Dispatch one compile through the client's cache — or, with the cache
 * off, compile directly and let the tagged fragment execute as before
 * (the `statements: false` escape hatch: no recording, no rendering). */
export function compileThrough<B extends Compiled>(
  cache: StatementCache | undefined,
  op: string,
  query: Rec,
  connection: Sql,
  makeCtx: () => Ctx,
  compile: (ctx: Ctx) => B,
  envOf?: EnvOf<B>,
): B {
  if (cache !== undefined) {
    return cache.run(op, query, connection, makeCtx, compile, envOf);
  }
  const compiled = compile(makeCtx());
  const label = labelIn(query);
  if (label === undefined) return compiled;
  const statement = connection`${
    connection.unsafe(`/* ${label} */ `)
  }${compiled.statement}`;
  LABELS.set(statement, label);
  return { ...compiled, statement };
}

// ---------------------- labels (B239) ----------------------

/** The `label` each labelled statement was dispatched under, for the
 * `onQuery` event: the statement object is what reaches the runner. */
const LABELS = new WeakMap<object, string>();

/** A query's `label`, checked at intake (model-client.ts: printable ASCII,
 * no `*`, so the comment cannot end early). */
function labelIn(query: Rec): string | undefined {
  return typeof query.label === 'string' ? query.label : undefined;
}

/** The label a statement was dispatched under, if any. */
export function labelOf(statement: object): string | undefined {
  return LABELS.get(statement);
}

// ---------------------- debug access ----------------------

const registry = new WeakMap<object, StatementCache>();

/** Attach a client's cache for inspection (the e2e suite reads hit/compile
 * counters — not a public API). */
export function attachCache(client: object, cache: StatementCache): void {
  registry.set(client, cache);
}

export function cacheOf(client: object): StatementCache | undefined {
  return registry.get(client);
}
