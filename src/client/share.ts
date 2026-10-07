// Shared refreshes (specs/subscription-index.md "Shared refreshes"):
// same-shape live queries coalesce into share groups keyed by everything
// that picks rows — the query minus its scalar/custom projection — and a
// group refresh executes ONE superset statement whose raw rows fan out to
// every stale member, and to any member whose refresh starts while that
// statement is still in flight. No rows are retained between refreshes, and
// no member ever holds references into another member's emitted objects
// (participants decode without mutating the rows and copy the object
// carriers they would otherwise share).
import { MAX_FILTER_DEPTH } from './context.ts';
import { dateKey } from './decode.ts';
import { defaultProjected, type RuntimeModel } from './schema.ts';
import type { Snapshot } from './snapshot.ts';

type Rec = Record<string, unknown>;

export type SurfaceKind =
  | 'findOne'
  | 'list'
  | 'uncounted'
  | 'cursor'
  | 'count'
  | 'aggregate'
  | 'groupBy';

/** Kinds with no free projection: the whole query (minus the subscribe
 * knob) is the share key and payloads fan out unprojected. */
const EXACT_KINDS: ReadonlySet<string> = new Set([
  'count',
  'aggregate',
  'groupBy',
]);

// ---------------------- canonical serialization ----------------------

/** Total, deterministic serialization of a query value: sorted object keys,
 * arrays in order, tagged Date/BigInt/Uint8Array. Returns undefined for
 * values with no reliable canonical form — the subscription is then
 * unshareable: a group of one, never a wrong group. An `undefined` object
 * entry is skipped (a payload's absent member), or with `keepUndefined`
 * kept as `u`: a query's filter refuses one (B132), and a key that dropped
 * it would put `{ where: { id: undefined } }` in the `{ where: {} }` group —
 * every row — without compiling it. */

export function canonical(
  value: unknown,
  keepUndefined = false,
): string | undefined {
  return canon(value, new Set(), keepUndefined, 0);
}

/** Past any filter's depth cap a query has no canonical form: a group of
 * one, whose compile refuses it by name (context.ts#filterDepth) instead
 * of this walk overflowing the stack first (B136). */
const CANON_DEPTH = MAX_FILTER_DEPTH + 16;

function canon(
  value: unknown,
  seen: Set<object>,
  keepUndefined: boolean,
  depth: number,
): string | undefined {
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
      // An array element, or a kept object entry.
      return 'u';
    case 'object':
      break;
    default:
      // Functions/symbols: unreachable in a query from the typed surface
      // (the guard keeps an untyped caller out of a wrong group), reachable
      // in an emitted payload through an app resolver — the payload is then
      // unhashable and emit suppression never applies to it.
      return undefined;
  }
  const object = value as object;
  if (object instanceof Date) return dateKey(object);
  if (depth > CANON_DEPTH) return undefined;
  // An instance of a class — a codec's carrier (B358): a `Set`, a `Money` —
  // has no canonical form here; its enumerable keys need not be its value
  // (every Set walks as `{}`), so two different ones would share a group.
  if (!plainOrBuiltin(object)) return undefined;
  if (object instanceof Uint8Array) {
    let hex = 'bytes:';
    for (const byte of object) hex += byte.toString(16).padStart(2, '0');
    return hex;
  }
  // deno-coverage-ignore-start -- a reference cycle cannot come from the
  // typed surface (and would break compilation anyway); same stance as the
  // function guard above.
  if (seen.has(object)) return undefined;
  // deno-coverage-ignore-stop
  seen.add(object);
  let out: string | undefined;
  if (Array.isArray(object)) {
    const parts: string[] = [];
    out = '[]';
    for (const element of object) {
      const part = canon(element, seen, keepUndefined, depth + 1);
      if (part === undefined) {
        out = undefined;
        break;
      }
      parts.push(part);
    }
    if (out !== undefined) out = `[${parts.join(',')}]`;
  } else {
    const parts: string[] = [];
    out = '';
    for (const key of Object.keys(object as Rec).sort()) {
      const entry = (object as Rec)[key];
      if (entry === undefined && !keepUndefined) continue;
      const part = canon(entry, seen, keepUndefined, depth + 1);
      if (part === undefined) {
        out = undefined;
        break;
      }
      parts.push(`${JSON.stringify(key)}:${part}`);
    }
    if (out !== undefined) out = `{${parts.join(',')}}`;
  }
  seen.delete(object);
  return out;
}

// ---------------------- canonical hashing ----------------------
//
// Emit suppression compares a content hash, and it used to get one by
// serializing the payload with `canonical` and folding the string. For a
// query value that is nothing; for a *payload* — a wrapper row holding the
// whole result — the string is the payload again, in characters, and
// `bench/decode_bench.ts` measured the allocation costing more than the
// decode it exists to avoid (B45).
//
// The walk below is `canon`'s, with the two FNV accumulators fed in place
// of a string builder. Nothing is materialized, and the same values that
// have no canonical form still have no hash.

/** Two independent 32-bit FNV-style accumulators. */
interface Fnv {
  a: number;
  b: number;
}

function feed(state: Fnv, text: string): void {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    state.a = Math.imul(state.a ^ code, 0x01000193) >>> 0;
    state.b = Math.imul(state.b ^ code, 0x5bd1e995) >>> 0;
  }
}

/** A string, length-prefixed rather than quoted: `canonical` escapes with
 * `JSON.stringify` because its output has to be re-readable text, and a
 * hash does not — a length says where the value ends just as unambiguously
 * and allocates nothing. */
function feedText(state: Fnv, text: string): void {
  feed(state, `s${text.length}:`);
  feed(state, text);
}

/** False when the value has no canonical form, exactly where `canon`
 * returns undefined. The accumulators are then meaningless, and the caller
 * throws them away. */
function fold(state: Fnv, value: unknown, seen: Set<object>): boolean {
  if (value === null) {
    feed(state, 'null');
    return true;
  }
  switch (typeof value) {
    case 'string':
      feedText(state, value);
      return true;
    case 'number':
      feed(state, `n:${value}`);
      return true;
    case 'boolean':
      feed(state, `b:${value}`);
      return true;
    case 'bigint':
      feed(state, `big:${value}`);
      return true;
    case 'undefined':
      feed(state, 'u');
      return true;
    case 'object':
      break;
    // Functions and symbols: unhashable, as they are uncanonical.
    default:
      return false;
  }
  const object = value as object;
  if (object instanceof Date) {
    feed(state, dateKey(object));
    return true;
  }
  if (!plainOrBuiltin(object)) {
    return false;
  }
  if (object instanceof Uint8Array) {
    // The bytes themselves, not their hex: two characters of allocation per
    // byte is the whole cost this walk exists to remove.
    feed(state, `bytes${object.length}:`);
    for (let i = 0; i < object.length; i++) {
      state.a = Math.imul(state.a ^ object[i], 0x01000193) >>> 0;
      state.b = Math.imul(state.b ^ object[i], 0x5bd1e995) >>> 0;
    }
    return true;
  }
  // deno-coverage-ignore-start -- a reference cycle cannot come from the
  // typed surface, the same stance `canon` takes.
  if (seen.has(object)) return false;
  // deno-coverage-ignore-stop
  seen.add(object);
  let ok = true;
  if (Array.isArray(object)) {
    feed(state, '[');
    for (const element of object) {
      if (!fold(state, element, seen)) {
        ok = false;
        break;
      }
      feed(state, ',');
    }
    if (ok) feed(state, ']');
  } else {
    feed(state, '{');
    for (const key of Object.keys(object as Record<string, unknown>).sort()) {
      const entry = (object as Record<string, unknown>)[key];
      if (entry === undefined) continue;
      feedText(state, key);
      feed(state, ':');
      if (!fold(state, entry, seen)) {
        ok = false;
        break;
      }
      feed(state, ',');
    }
    if (ok) feed(state, '}');
  }
  seen.delete(object);
  return ok;
}

/** A content hash over the canonical form of a value, computed without
 * building it (specs/subscription-index.md "Emit suppression"). Null where
 * `canonical` returns undefined — such a payload is never suppressed.
 *
 * The digest is per-process: it is compared against another digest this
 * client computed, never persisted and never sent, so the encoding here is
 * free to be cheaper than the one `canonical` has to produce. */
export function hashCanonical(value: unknown): string | null {
  const state: Fnv = { a: 0x811c9dc5, b: 0x050c5d1f };
  if (!fold(state, value, new Set())) return null;
  return `${state.a.toString(16)}:${state.b.toString(16)}`;
}

// ---------------------- member scopes ----------------------

/** How one member relates to its group's superset statement. `exact`: the
 * projection is folded into the share key, so every group mate runs the
 * byte-identical query and payloads need no narrowing. `union`: the member
 * contributes `props` to the superset projection and strips emitted rows
 * down to `keep` (its props plus its include-derived keys). */
export type ShareScope =
  | { mode: 'exact' }
  | {
    mode: 'union';
    /** Member is select-mode (union renders as an explicit select). */
    select: boolean;
    /** Scalar/custom props this member's projection resolves to. */
    props: ReadonlySet<string>;
    /** Emit filter: props ∪ include-derived payload keys. */
    keep: ReadonlySet<string>;
  };

/** Props a projectionless query selects — schema.ts#defaultProjected, the
 * same rule compile.ts#selectionOf applies. */
function defaultProps(model: RuntimeModel): string[] {
  const props: string[] = [];
  for (const [prop, column] of Object.entries(model.meta.columns)) {
    if (defaultProjected(column)) props.push(prop);
  }
  return props;
}

/** A projection entry unions safely only when it is a bare `true` over a
 * column prop — relation keys, `_count`, and args-bearing values change the
 * statement beyond prop membership, so they fold into the key instead. */
function simpleEntries(
  model: RuntimeModel,
  projection: Rec,
): Set<string> | undefined {
  const props = new Set<string>();
  for (const [prop, value] of Object.entries(projection)) {
    if (value === undefined) continue;
    if (value !== true) return undefined;
    if (
      prop === '_count' || model.meta.relations[prop] !== undefined ||
      model.meta.columns[prop] === undefined
    ) {
      return undefined;
    }
    props.add(prop);
  }
  return props;
}

export function scopeOf(
  model: RuntimeModel,
  kind: SurfaceKind,
  query: Rec,
): ShareScope {
  if (EXACT_KINDS.has(kind)) return { mode: 'exact' };
  const select = query.select as Rec | undefined;
  if (select !== undefined) {
    const props = simpleEntries(model, select);
    if (props === undefined || query.omit !== undefined) {
      return { mode: 'exact' };
    }
    return { mode: 'union', select: true, props, keep: props };
  }
  const omit = query.omit as Rec | undefined;
  const omitted = omit === undefined
    ? new Set<string>()
    : simpleEntries(model, omit);
  if (omitted === undefined) return { mode: 'exact' };
  const props = new Set(defaultProps(model).filter((p) => !omitted.has(p)));
  const keep = new Set([
    ...props,
    ...Object.keys((query.include as Rec | undefined) ?? {}),
  ]);
  return { mode: 'union', select: false, props, keep };
}

// ---------------------- share keys ----------------------

const PROJECTION_KEYS = new Set(['select', 'omit']);

/** The group key: model + kind + canonical(query minus the subscribe knob
 * and the cancellation signal, and minus select/omit for union scopes).
 * Undefined ⇒ unshareable. */
export function shareKey(
  model: RuntimeModel,
  kind: SurfaceKind,
  query: Rec,
  scope: ShareScope,
): string | undefined {
  const rest: Rec = {};
  for (const [key, value] of Object.entries(query)) {
    // A top-level option left `undefined` is absent, as in the statement
    // cache's key; below it, `undefined` is part of the query (canonical).
    if (value === undefined || key === 'subscribe') continue;
    // `signal` is the subscription's own lifetime, not part of the query
    // two members would share (specs/cancellation.md): an AbortSignal has
    // no own enumerable members, so leaving it in would key every
    // signalled subscription as `{}` and split it off the identical
    // unsignalled group for nothing.
    if (key === 'signal') continue;
    if (scope.mode === 'union' && PROJECTION_KEYS.has(key)) continue;
    rest[key] = value;
  }
  const body = canonical(rest, true);
  if (body === undefined) return undefined;
  return `${model.key}|${kind}|${scope.mode}|${body}`;
}

// ---------------------- groups ----------------------

/** What one shared statement execution returned: the raw rows, the MVCC
 * snapshot they were read under, and — when every participant's finish is
 * a pure function of the rows (no app resolvers) — a content hash of the
 * rows, which lets a participant whose last settled emit came from identical
 * rows skip its finish (specs/subscription-index.md "Emit suppression"). */
export interface Delivered {
  raw: Rec[];
  snapshot: Snapshot;
  hash: string | null;
}

/** A group's statement between issue and delivery (specs/subscription-index.md
 * "Late joiners"): what the leader compiled and ran, for members whose own
 * refresh starts while it is in flight. */
export interface InFlight {
  leader: number;
  superset: Rec;
  /** The statement carries the paginated total (else the leader reused it). */
  count: boolean;
  /** Union groups: the props the superset projects; a member's own props
   * must be covered for its finish to decode these rows. */
  union: ReadonlySet<string> | undefined;
  delivered: Promise<Delivered>;
  /** Somebody attached mid-flight — every participant decodes with copies. */
  late: boolean;
}

/** What a group needs from a member. `rideFinish` runs the member's own
 * decode/customs/surface-state/projection over the shared rows (copying the
 * object carriers when `copy` says the rows have other readers) and emits
 * `data`; `epoch` is the member's registration generation when the ride
 * began, so a query patched mid-ride never resyncs stale rows. Both
 * callbacks skip destroyed members. */
export interface ShareMember {
  readonly id: number;
  readonly query: Rec;
  /** Bumped by every (re)registration. */
  readonly epoch: number;
  scope: ShareScope;
  rideFinish(flight: InFlight, epoch: number, copy: boolean): Promise<void>;
  rideError(error: Error): void;
}

export class ShareGroup {
  readonly key: string;
  readonly members = new Map<number, ShareMember>();
  /** The statement a leader has issued and not yet received, if any. */
  inflight: InFlight | undefined;
  private readonly model: RuntimeModel;
  private superset: Rec | undefined;
  /** Union groups: the superset's scalar/custom prop set. */
  private union: Set<string> | undefined;

  constructor(model: RuntimeModel, key: string) {
    this.model = model;
    this.key = key;
  }

  invalidate(): void {
    this.superset = undefined;
    this.union = undefined;
  }

  /** The one query a group refresh compiles and executes: any member's
   * query for exact groups; the shared base with the projection widened to
   * the union of member projections for union groups (select-union when any
   * member is select-mode, omit-intersection otherwise —
   * specs/subscription-index.md "The superset statement"). */
  supersetQuery(): Rec {
    if (this.superset !== undefined) return this.superset;
    const members = [...this.members.values()];
    const base = members[0];
    if (base.scope.mode === 'exact') {
      this.superset = base.query;
      return this.superset;
    }
    const union = new Set<string>();
    let anySelect = false;
    for (const member of this.members.values()) {
      // A group is homogeneous: exact keys and union keys never collide
      // (the mode rides the key), so every member here is union-scoped.
      const scope = member.scope as Extract<ShareScope, { mode: 'union' }>;
      anySelect = anySelect || scope.select;
      for (const prop of scope.props) union.add(prop);
    }
    const superset: Rec = { ...base.query };
    if (anySelect) {
      // Mixed select/omit members can only meet include-free (the include
      // rides the key), so an explicit select is always expressible.
      const select: Rec = {};
      for (const prop of [...union].sort()) select[prop] = true;
      superset.select = select;
      delete superset.omit;
    } else {
      const omitted = defaultProps(this.model).filter((p) => !union.has(p));
      if (omitted.length > 0) {
        const omit: Rec = {};
        for (const prop of omitted.sort()) omit[prop] = true;
        superset.omit = omit;
      } else delete superset.omit;
    }
    this.union = union;
    this.superset = superset;
    return superset;
  }

  /** The props the current superset projects (union groups; undefined for
   * exact ones) — valid after `supersetQuery()`. */
  get props(): ReadonlySet<string> | undefined {
    return this.union;
  }

  /** Whether the superset payload carries props this member must strip
   * before emitting, or carries its own in another order. A select-mode
   * superset projects the union sorted, so a member that selected
   * `{ title, id }` got `{ id, title }` — the plain read's own order is the
   * member's (B272): the same query must serialize to the same bytes on
   * either surface. */
  needsProjection(member: ShareMember): boolean {
    if (member.scope.mode === 'exact') return false;
    this.supersetQuery();
    for (const prop of this.union!) {
      if (!member.scope.keep.has(prop)) return true;
    }
    if (!member.scope.select) return false;
    let previous = '';
    for (const prop of member.scope.keep) {
      if (prop < previous) return true;
      previous = prop;
    }
    return false;
  }
}

export class ShareRegistry {
  private readonly groups = new Map<string, ShareGroup>();

  /** Compute the member's scope + key and put it in its group (creating the
   * group as needed). Unshareable queries get a group of one. */
  join(
    model: RuntimeModel,
    kind: SurfaceKind,
    member: ShareMember,
  ): ShareGroup {
    member.scope = scopeOf(model, kind, member.query);
    const key = shareKey(model, kind, member.query, member.scope) ??
      `unshareable:${member.id}`;
    let group = this.groups.get(key);
    if (group === undefined) {
      group = new ShareGroup(model, key);
      this.groups.set(key, group);
    }
    group.members.set(member.id, member);
    group.invalidate();
    return group;
  }

  leave(group: ShareGroup, id: number): void {
    group.members.delete(id);
    group.invalidate();
    if (group.members.size === 0) this.groups.delete(group.key);
  }
}

// ---------------------- payload projection ----------------------

/** Narrow one emitted row to the member's keep-set, in the member's own
 * order (B272). Shallow by design: the kept values are the member's own
 * decoded objects (shared rows decode with copies of their object
 * carriers), so nothing here can alias another member's emit. */
export function projectRow(
  row: Rec | null,
  keep: ReadonlySet<string>,
): Rec | null {
  if (row === null) return null;
  const out: Rec = {};
  for (const key of keep) {
    if (Object.hasOwn(row, key)) out[key] = row[key];
  }
  return out;
}

/** An object `canon` and `hashValue` can read by its keys: a plain object
 * or array, or a Uint8Array (bytes) — not an instance of some class. */
function plainOrBuiltin(object: object): boolean {
  if (Array.isArray(object) || object instanceof Uint8Array) return true;
  const proto = Object.getPrototypeOf(object);
  return proto === Object.prototype || proto === null;
}
