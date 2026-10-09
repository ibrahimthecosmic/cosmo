// Decode plans (specs/query-compilation.md "Decode"): top-level columns
// arrive through the driver's native parsers; nested rows ride jsonb, which
// flattens dates, bigints, decimals, bytes and ranges — the compiler pairs
// every projected value with a decoder for its transport, derived from the
// metadata decode families.
import type { ColumnMeta, DecodeFamily } from '../types/metadata.ts';
import { CosmoError, SchemaDriftError } from './errors.ts';
import { lookup } from './lookup.ts';
import { type BytesReader, readingWith } from './lazy-bytes.ts';

export type Transport = 'native' | 'json';

/** null-safe single-value decoder; identity is spelled `undefined` so plans
 * stay cheap for the common untouched families. */
export type Decoder = (value: unknown) => unknown;

// ---------------------- range literals ----------------------

type RangeElement = (raw: string) => unknown;

// ---------------------- microseconds (B146) ----------------------

/** The sub-millisecond digits of a timestamp read through cosmo, and the
 * instant they belong to. A `Date` keeps milliseconds, and every
 * `default now()` column holds microseconds: a filter built from a read
 * value missed its row, a `gt: last.at` keyset looped over rows sharing a
 * millisecond, and a copy stored the truncated value. The decoder keeps the
 * three digits the carrier drops; a bind site renders them back while the
 * `Date` still holds that instant (`exactIso`, intake.ts). Only the digits
 * ride, not the server's text: the text carries the session's offset, and
 * a value read from a `timestamptz` must bind exactly into a `timestamp`
 * too. */
interface Micros {
  digits: string;
  time: number;
}

/** A constructor that returns the object it is given: a subclass's
 * private field is then installed on that object. */
class Stamped {
  constructor(date: Date) {
    return date;
  }
}

/** The carrier (B192): a private field stamped onto the `Date`. It was a
 * symbol-keyed own property, which `console.log` / `util.inspect` printed
 * after every timestamp and `node:assert`'s `deepStrictEqual` compared, so a
 * read row never equalled a fixture `Date`. A private field is no property
 * at all — outside `Object.keys`, JSON, `inspect`, every deep-equality and
 * `structuredClone` — and costs what the property did
 * (`bench/decode_bench.ts`), where a `WeakMap` entry or
 * `Object.defineProperty` cost 0.3–0.5 µs a value. */
class MicrosCarrier extends Stamped {
  #micros: Micros;

  constructor(date: Date, micros: Micros) {
    super(date);
    this.#micros = micros;
  }

  static of(date: Date): Micros | undefined {
    return #micros in date
      ? (date as unknown as MicrosCarrier).#micros
      : undefined;
  }
}

/** Attach `digits` (the fraction past its third digit) to a `Date` just
 * made — never one that already carries some. */
function carry(date: Date, digits: string): Date {
  new MicrosCarrier(date, { digits, time: date.getTime() });
  return date;
}

/** Two ASCII digits at `at`, or NaN. */
function two(raw: string, at: number): number {
  const a = raw.charCodeAt(at) - 48;
  const b = raw.charCodeAt(at + 1) - 48;
  return a >= 0 && a <= 9 && b >= 0 && b <= 9 ? a * 10 + b : NaN;
}

/** Four hundred Gregorian years, which repeat the calendar exactly. */
const CYCLE = 146_097 * 86_400_000;

/** `Date.UTC`, for every year JavaScript holds: it reads a year from 0 to
 * 99 as 19xx, so such a year is taken four hundred years on and brought
 * back; a year before 0 (1 BC is year 0, B191) is set as given. */
function utc(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0,
): number {
  if (year >= 100) return Date.UTC(year, month, day, hour, minute, second, ms);
  if (year >= 0) {
    return Date.UTC(year + 400, month, day, hour, minute, second, ms) - CYCLE;
  }
  return new Date(Date.UTC(2000, 0, 1, hour, minute, second, ms))
    .setUTCFullYear(year, month, day);
}

/** The common timestamp texts, parsed by hand: `YYYY-MM-DD HH:MM:SS`, `T`
 * or a space, an optional fraction, and — when `zoned` — an offset `±HH`,
 * `±HH:MM` or `±HH:MM:SS` (none means UTC for a naive one). V8's string
 * parse, after the rewriting it needed, cost over a microsecond a value.
 * Undefined for anything else — a year past 9999, `BC`, a missing offset —
 * which takes the slow path. */
function stamp(raw: string, zoned: boolean): Date | undefined {
  const year = two(raw, 0) * 100 + two(raw, 2);
  if (!(year >= 0) || raw.charCodeAt(4) !== 45) return undefined;
  const month = two(raw, 5);
  const day = two(raw, 8);
  const separator = raw.charCodeAt(10);
  if (separator !== 32 && separator !== 84) return undefined;
  const hour = two(raw, 11);
  const minute = two(raw, 14);
  const second = two(raw, 17);
  let at = 19;
  let ms = 0;
  let digits = '';
  if (raw.charCodeAt(at) === 46) {
    const from = ++at;
    while (at < raw.length) {
      const code = raw.charCodeAt(at);
      if (code < 48 || code > 57) break;
      at++;
    }
    const fraction = raw.slice(from, at);
    ms = Number(fraction.slice(0, 3).padEnd(3, '0'));
    const micros = fraction.slice(3, 6);
    if (
      micros !== '' && micros !== '0' && micros !== '00' && micros !== '000'
    ) {
      digits = micros.padEnd(3, '0');
    }
  }
  let offset = 0;
  if (at < raw.length) {
    const sign = raw.charCodeAt(at);
    if (!zoned || (sign !== 43 && sign !== 45)) return undefined;
    const rest = raw.length - at;
    if (rest !== 3 && rest !== 6 && rest !== 9) return undefined;
    offset = two(raw, at + 1) * 3600 +
      (rest > 3 ? two(raw, at + 4) * 60 : 0) +
      (rest > 6 ? two(raw, at + 7) : 0);
    if (sign === 45) offset = -offset;
  } else if (zoned) return undefined;
  const time = utc(year, month - 1, day, hour, minute, second, ms) -
    offset * 1000;
  if (Number.isNaN(time)) return undefined;
  const date = new Date(time);
  return digits === '' ? date : carry(date, digits);
}

/** A date or timestamp text outside the four-digit years `stamp` and
 * `dayText` read (B191): a year past 9999 (`12345-06-01`), or an era
 * suffix (`0044-03-15 12:00:00+00 BC`, jsonb's `0044-03-15T12:00:00 BC`).
 * Year `y` BC is astronomical year `1 - y`. `kind` says what the text may
 * carry: a day has no time, a naive timestamp no offset, a zoned one needs
 * one. Undefined for any other text; an instant past JavaScript's range is
 * an Invalid Date. */
const WIDE =
  /^(\d{4,})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d):(\d\d)(?:\.(\d+))?)?(?:([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?|(Z))?( BC)?$/;

function wide(
  raw: string,
  kind: 'day' | 'naive' | 'zoned',
): Date | undefined {
  const m = WIDE.exec(raw);
  if (m === null) return undefined;
  const timed = m[4] !== undefined;
  const zoned = m[8] !== undefined || m[12] !== undefined;
  if (
    kind === 'day' ? timed || zoned : !timed || zoned !== (kind === 'zoned')
  ) {
    return undefined;
  }
  const named = Number(m[1]);
  const year = m[13] === undefined ? named : 1 - named;
  const fraction = m[7] ?? '';
  const ms = Number(fraction.slice(0, 3).padEnd(3, '0'));
  const offset = m[8] === undefined ? 0 : (m[8] === '-' ? -1 : 1) *
    (Number(m[9]) * 3600 + Number(m[10] ?? 0) * 60 + Number(m[11] ?? 0));
  const time = utc(
    year,
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
    Number(m[6] ?? 0),
    ms,
  ) - offset * 1000;
  const date = new Date(Math.abs(time) <= INFINITY_TIME ? time : NaN);
  const micros = fraction.slice(3, 6).padEnd(3, '0');
  return micros === '000' || Number.isNaN(time) ? date : carry(date, micros);
}

/** The sub-millisecond digits `date` was read with, while it still holds
 * the instant it was read as (`setTime`, or a `Date` the app built, has
 * none). */
/** A `Date` at `time` carrying `digits` as if read with them: what a
 * cursor token's timestamp decodes to (B424). */
export function dateWithMicros(time: number, digits?: string): Date {
  const date = new Date(time);
  return digits === undefined ? date : carry(date, digits);
}

export function microsOf(date: Date): string | undefined {
  const micros = MicrosCarrier.of(date);
  return micros !== undefined && micros.time === date.getTime()
    ? micros.digits
    : undefined;
}

/** A `Date` as a key: its instant, and the microseconds it was read with
 * (B146). Two reads µs apart are two queries — the read cache answered the
 * second with the first's rows — and a payload whose timestamp moved by µs
 * is a new payload, or the app keeps a value that no longer binds exactly. */
export function dateKey(date: Date): string {
  const micros = microsOf(date);
  return micros === undefined
    ? `date:${date.getTime()}`
    : `date:${date.getTime()}.${micros}`;
}

/** A copy of a read `Date`, its microseconds included (the read cache's
 * clone, copy-on-share). `new Date(d)` and `structuredClone` drop them. */
export function copyDate(date: Date): Date {
  const copy = new Date(date.getTime());
  const micros = MicrosCarrier.of(date);
  if (micros !== undefined) new MicrosCarrier(copy, micros);
  return copy;
}

// ---------------------- infinity (B148) ----------------------

/** The `Date`s `infinity` and `-infinity` read as: JavaScript's extremes,
 * valid and ordered after and before every other date, so the usual
 * spelling of "open-ended" is a value a filter or a copy can use. A stored
 * `+275760-09-13T00:00:00Z` reads the same, and binds back as `infinity`
 * (docs/postgres-types.md). */
export const INFINITY_TIME = 8.64e15;

/** `infinity` / `-infinity` as their `Date`, or undefined for any other
 * text. A year past 275760 or before 271822 BC still parses to an Invalid
 * Date: JavaScript holds no such instant. */
function infinite(raw: string): Date | undefined {
  if (raw === 'infinity') return new Date(INFINITY_TIME);
  if (raw === '-infinity') return new Date(-INFINITY_TIME);
  return undefined;
}

/** `2026-01-01 00:00:00+00` → `2026-01-01T00:00:00+00:00`: JS Date.parse
 * needs the T separator and a full ±HH:MM offset, Postgres emits neither.
 * jsonb's ISO form (`…T…+02:00`) passes through unchanged. */
export function timestampText(raw: string): Date {
  return stamp(raw, true) ?? infinite(raw) ?? wide(raw, 'zoned') ??
    new Date(raw.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
}

/** A `date` value's text (`2026-01-01`, on both transports): UTC midnight,
 * what the driver's own parser made of it. */
export function dayText(raw: string): Date {
  return day(raw) ?? new Date(NaN);
}

/** A `date` value's text, or undefined for text no `date` prints. */
function day(raw: string): Date | undefined {
  if (raw.length === 10) {
    const time = utc(
      two(raw, 0) * 100 + two(raw, 2),
      two(raw, 5) - 1,
      two(raw, 8),
    );
    if (!Number.isNaN(time)) return new Date(time);
  }
  return infinite(raw) ?? wide(raw, 'day');
}

/** A `timestamp without time zone` value's text (`2024-01-01 00:00:00`, or
 * jsonb's `2024-01-01T00:00:00`) as the `Date` whose UTC wall clock it is —
 * the wall clock a write stores (specs/scalars.md "Naive timestamps").
 * ECMAScript would read a date-time without an offset as host-local time.
 * `infinity` reads as its `Date` (B148), a BC or five-digit year through
 * `wide` (B191). */
export function naiveTimestamp(raw: string): Date {
  return stamp(raw, false) ?? infinite(raw) ?? wide(raw, 'naive') ??
    new Date(`${raw.replace(' ', 'T')}Z`);
}

/** Whether a column's type is `timestamp without time zone` (with or without
 * a precision), or an array of it. */
export function isNaiveTimestamp(pgType: string): boolean {
  return pgType.startsWith('timestamp') &&
    pgType.includes('without time zone');
}

/** The text parser for a date-family column of `type` (its domain
 * resolved, `[]` allowed): every one reads as text, so a timestamp keeps its
 * microseconds (B146), a naive one decodes as UTC (B107), and `infinity`
 * reads on every kind (B148). Undefined for a text the column's type never
 * prints (B396): a timestamp where a `date` was, an offset on a naive one,
 * none on a zoned one — the column was retyped under the running client,
 * and the lenient parse read `date` → `timestamptz` as an Invalid Date and
 * `timestamptz` → `timestamp` in the host's time zone. A year JavaScript
 * cannot hold still parses, as the Invalid Date it is (B191). */
export function dateParser(type: string): (raw: string) => Date | undefined {
  const base = type.replace(/(\[\])+$/, '');
  if (isNaiveTimestamp(base)) {
    return (raw) => stamp(raw, false) ?? infinite(raw) ?? wide(raw, 'naive');
  }
  if (base.startsWith('timestamp')) {
    return (raw) => stamp(raw, true) ?? infinite(raw) ?? wide(raw, 'zoned');
  }
  if (base === '') return anyDate;
  return day;
}

/** A date-family value whose Postgres type is unknown — a `CustomSql<Date>`
 * expression, recorded with no type (B244) — read by its shape: a day has
 * no time, so no colon (`0044-03-15 BC`, `12345-06-01`); a time with an
 * offset is an instant, one without is a naive timestamp's UTC wall clock. */
export function anyDate(raw: string): Date {
  if (raw.length === 10 || !raw.includes(':')) return dayText(raw);
  return stamp(raw, true) ?? wide(raw, 'zoned') ?? naiveTimestamp(raw);
}

const RANGE_ELEMENTS: Record<string, RangeElement> = lookup({
  int4: (raw) => Number(raw),
  int8: (raw) => BigInt(raw),
  num: (raw) => raw,
  ts: naiveTimestamp,
  tstz: timestampText,
  date: dayText,
});

function rangeBound(
  raw: string,
  parse: RangeElement,
): unknown {
  if (raw === '') return null;
  const unquoted = raw.startsWith('"')
    ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll('""', '"')
    : raw;
  return parse(unquoted);
}

/** Parse a Postgres range literal (`[a,b)`, `empty`) into the RangeValue
 * carrier (specs/ranges.md). */
export function parseRange(flavor: string, text: string): unknown {
  if (text === 'empty') return { empty: true };
  const parse = RANGE_ELEMENTS[flavor];
  const inner = text.slice(1, -1);
  // Split at the one comma that separates the bounds. Postgres quotes
  // timestamp bounds; the six built-in flavors never contain a quote or
  // backslash inside a bound, so scanning to the closing quote is enough.
  const split = inner.startsWith('"')
    ? inner.indexOf('"', 1) + 1 // the comma right after the closing quote
    : inner.indexOf(',');
  return {
    lower: rangeBound(inner.slice(0, split), parse),
    upper: rangeBound(inner.slice(split + 1), parse),
    bounds: text[0] + text[text.length - 1],
  };
}

// ---------------------- family decoders ----------------------

/** A base64 text (Postgres's `encode(…, 'base64')`, wrapped every 76
 * characters) as bytes, written straight into one buffer (B395). It was
 * `Uint8Array.from(atob(value), …)`, whose iterable collects every byte
 * into a JS array first: ~130 ms a MB, and past ~2^27 bytes an allocation
 * failure that killed the process — a 100 MB `bytea` read through an
 * include or a live query. Exported for its unit pins. */
export function base64Loop(value: string): Uint8Array {
  // atob skips the line breaks.
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) {
    bytes[at] = binary.charCodeAt(at);
  }
  return bytes;
}

/** The base64 decoder `host` offers: its `fromBase64` (ES2026; Node, Deno
 * and Bun have it, and it skips ASCII whitespace too), else `base64Loop`.
 * Exported for its unit pins. */
export function base64Decoder(
  host: { fromBase64?: unknown },
): (value: string) => Uint8Array {
  const native = host.fromBase64;
  return typeof native === 'function'
    ? (value) => native.call(host, value) as Uint8Array
    : base64Loop;
}

const base64Bytes = base64Decoder(
  Uint8Array as unknown as { fromBase64?: unknown },
);

export function nullSafe(decode: (value: unknown) => unknown): Decoder {
  return (value) => value === null ? null : decode(value);
}

/** A list column's decoder: the element's, applied at the leaves. Postgres
 * does not enforce an array column's declared dimensions, so a `bigint[]`
 * holds `{{1,2},{3,4}}` too: it reads as nested arrays (B147), where each
 * element used to meet the element decoder — a raw `SyntaxError` from
 * `BigInt([1,2])`, false drift advice from the number guard. A leaf that is
 * neither an array nor the element's carrier is still the element's to
 * refuse. */
//
// A value that is no list at all is a column retyped from a list to a
// scalar under the client (B396): refused as drift at `site`, where the
// `.map` raised a bare TypeError.
export function listDecoder(
  inner: Decoder | undefined,
  label: string,
  site?: DriftSite,
): Decoder | undefined {
  if (inner === undefined) return undefined;
  const leaves = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(leaves) : inner(value);
  return nullSafe((value) => {
    if (Array.isArray(value)) return value.map(leaves);
    throw site === undefined
      ? driftError(label, 'a list', value)
      : readDrift(site, arrived(value));
  });
}

/** The `number` family's guard. The artifact says int2/int4/float4/float8,
 * so both transports hand back a JS number; a string means the column's type
 * moved under the running client — `int4 → int8` is the common one, and the
 * driver's int8 form is a string, which would silently reach the caller as
 * `"41"` where the type layer promised `41` (specs/metadata.md "Drift
 * defense"). A string that is an exactly representable integer is taken (the
 * migration's values still fit); anything else — a value past 2^53, a
 * fractional string, a type that is neither — names the drift instead of
 * guessing. */
//
// A float column (`float`) also takes the three strings `to_jsonb` renders
// its non-finite values as (B141): `'NaN'` is a legal `double precision`,
// and an include or a live query over one row holding it failed with this
// drift advice. An integer column never produces them, so the guard keeps
// its meaning there.
export function numberDecoder(label: string, float = false): Decoder {
  return nullSafe((value) => {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) return parsed;
      if (float && NON_FINITE.has(value)) return parsed;
    }
    throw driftError(label, 'a number', value);
  });
}

const NON_FINITE: ReadonlySet<string> = new Set([
  'NaN',
  'Infinity',
  '-Infinity',
]);

/** Whether a column's type is a float (or a list of one), whose non-finite
 * values ride JSON as strings. */
export function isFloat(pgType: string): boolean {
  return /^(?:real|double precision)(?:\[\])?$/.test(pgType);
}

/** A decoder's refusal of what arrived. `undefined` is no value at all,
 * which no type change produces: the row lacks the column, as when a
 * transaction-mode pooler without prepared-statement support hands a
 * statement's result to another statement's description (B143). */
export function driftError(
  label: string,
  carrier: string,
  value: unknown,
): CosmoError {
  if (value === undefined) {
    return new CosmoError({
      reason: 'unexpected-value',
      message:
        `cosmo: ${label} decodes as ${carrier}, but the database sent no value for this column — a connection shared by a pooler that does not keep prepared statements? (docs/deployment/poolers.md)`,
    });
  }
  return new CosmoError({
    reason: 'unexpected-value',
    message: `cosmo: ${label} decodes as ${carrier}, but the database sent ${
      describeValue(value)
    } — the column's type changed under this client; re-run \`cosmo pull\` + \`cosmo generate\``,
  });
}

/** What arrived, for a decode error: the type, and a short form of the value
 * when printing it helps (a string is the int8 case). */
function describeValue(value: unknown): string {
  return typeof value === 'string'
    ? `the string ${JSON.stringify(value.slice(0, 40))}`
    : `a ${typeof value}`;
}

// ---------------------- read drift (B396) ----------------------

/** Where a read found a value its column's family does not carry: the
 * model, property and database column, and the type the artifact recorded. */
export interface DriftSite {
  model: string;
  prop: string;
  column: string;
  pgType: string;
}

/** A read whose column was retyped under this client (B396): the value
 * would reach the caller in another JavaScript type than the one the
 * artifact promised — a `boolean` column retyped to `text` read `"false"`,
 * which is truthy. `found` is the database's type, or what arrived when only
 * the value tells (the JSON transport). SQLSTATE 42804 (datatype mismatch),
 * as the write path maps the server's own. */
export function readDrift(site: DriftSite, found: string): SchemaDriftError {
  return new SchemaDriftError({
    code: '42804',
    model: site.model,
    prop: site.prop,
    column: site.column,
    message:
      `cosmo: a column's type changed under this client — ${site.model}.${site.prop} (column "${site.column}") is ${site.pgType} in the metadata artifact, but the database sent ${found} — re-run \`cosmo pull\` + \`cosmo generate\`, and deploy the build that carries it`,
  });
}

/** The JavaScript carrier a value of a built-in type reaches cosmo in on
 * the native transport, by the driver's parse: `int8` and `numeric` arrive
 * as strings of digits, `text` stands for every type read as its text. */
type Carrier =
  | 'boolean'
  | 'number'
  | 'int8'
  | 'numeric'
  | 'json'
  | 'bytes'
  | 'date'
  | 'text';

/** Built-in type OIDs → carrier and name (`format_type`'s spelling). A
 * domain's column is described by its base type; any OID outside the two
 * tables — an enum, an extension type — is not judged. */
const SCALAR_OIDS: ReadonlyMap<number, readonly [Carrier, string]> = new Map([
  [16, ['boolean', 'boolean']],
  [17, ['bytes', 'bytea']],
  [18, ['text', '"char"']],
  [19, ['text', 'name']],
  [20, ['int8', 'bigint']],
  [21, ['number', 'smallint']],
  [23, ['number', 'integer']],
  [25, ['text', 'text']],
  [26, ['number', 'oid']],
  [114, ['json', 'json']],
  [700, ['number', 'real']],
  [701, ['number', 'double precision']],
  [1042, ['text', 'character']],
  [1043, ['text', 'character varying']],
  [1082, ['date', 'date']],
  [1083, ['text', 'time without time zone']],
  [1114, ['date', 'timestamp without time zone']],
  [1184, ['date', 'timestamp with time zone']],
  [1186, ['text', 'interval']],
  [1266, ['text', 'time with time zone']],
  [1700, ['numeric', 'numeric']],
  [2950, ['text', 'uuid']],
  [3802, ['json', 'jsonb']],
]);

/** The built-in array types, by their element's carrier. */
const ARRAY_OIDS: ReadonlyMap<number, readonly [Carrier, string]> = new Map([
  [199, ['json', 'json[]']],
  [1000, ['boolean', 'boolean[]']],
  [1001, ['bytes', 'bytea[]']],
  [1005, ['number', 'smallint[]']],
  [1007, ['number', 'integer[]']],
  [1009, ['text', 'text[]']],
  [1014, ['text', 'character[]']],
  [1015, ['text', 'character varying[]']],
  [1016, ['int8', 'bigint[]']],
  [1021, ['number', 'real[]']],
  [1022, ['number', 'double precision[]']],
  [1028, ['number', 'oid[]']],
  [1115, ['date', 'timestamp without time zone[]']],
  [1182, ['date', 'date[]']],
  [1183, ['text', 'time without time zone[]']],
  [1185, ['date', 'timestamp with time zone[]']],
  [1187, ['text', 'interval[]']],
  [1231, ['numeric', 'numeric[]']],
  [1270, ['text', 'time with time zone[]']],
  [2951, ['text', 'uuid[]']],
  [3807, ['json', 'jsonb[]']],
]);

/** Families read as a JavaScript string. `int8` and `numeric` text is a
 * string too: `varchar` → `text`, an enum → `text`, `numeric` → `text` keep
 * the carrier, and so pass. */
const STRINGS: ReadonlySet<Carrier> = new Set(['text', 'int8', 'numeric']);
/** The `number` family's guard takes an exact integer string (`int4` →
 * `int8`); `bigint` takes any integer carrier. */
const NUMERIC: ReadonlySet<Carrier> = new Set(['number', 'int8', 'numeric']);

/** The carriers a family's natively projected column may arrive in.
 * Undefined for a family the projection reads through a cast or a function
 * (`date`, `opaque`, `vector`, the geo families): its result type says
 * nothing about the column's, and its decoder checks the value instead. */
const NATIVE_CARRIERS: Readonly<Record<string, ReadonlySet<Carrier>>> = lookup(
  {
    boolean: new Set(['boolean']),
    number: NUMERIC,
    bigint: NUMERIC,
    decimal: STRINGS,
    json: new Set(['json']),
    bytes: new Set(['bytes']),
    string: STRINGS,
    uuid: STRINGS,
    interval: STRINGS,
    time: STRINGS,
  },
);

/** What a natively read column must arrive as (`compile.ts#buildProjection`
 * puts it on the column's plan): its site, and the carriers its family
 * takes, element-wise for a list. */
export interface NativeExpectation {
  site: DriftSite;
  carriers: ReadonlySet<Carrier>;
  list: boolean;
}

/** `family`'s native expectation at `site`, or undefined when its result
 * type tells nothing. */
export function nativeExpectation(
  family: DecodeFamily,
  site: DriftSite,
): NativeExpectation | undefined {
  const list = family.startsWith('scalarList:');
  const base = list ? family.slice('scalarList:'.length) : family;
  const carriers = base.startsWith('enum:') ? STRINGS : NATIVE_CARRIERS[base];
  return carriers === undefined ? undefined : { site, carriers, list };
}

/** A result column as the driver describes it (its RowDescription). */
interface ResultColumn {
  name: string;
  type: number;
}

/** The plan each prepared statement's result was last checked against: one
 * check per statement, and again after a re-prepare (a new statement). */
const checked = new WeakMap<object, RowPlan>();

/** Refuse a native result whose column types moved under the artifact
 * (B396, specs/metadata.md "Drift defense"): each column the plan expects
 * a carrier of, against the type the server described it with. Once per
 * prepared statement and plan; a result without a description (a hand-built
 * row set, the read cache's raw rows) is not judged here. */
export function checkCarriers(plan: RowPlan, result: unknown): void {
  const statement = (result as {
    statement?: { columns?: ResultColumn[] | null };
  }).statement;
  const columns = statement?.columns;
  if (columns == null || checked.get(statement!) === plan) return;
  const expected = shapeOf(plan).expected;
  for (const { name, type } of columns) {
    const expectation = expected.get(name);
    if (expectation === undefined) continue;
    const scalar = SCALAR_OIDS.get(type);
    const array = ARRAY_OIDS.get(type);
    const found = expectation.list ? array : scalar;
    // An array where a scalar was, or the other way round.
    const crossed = expectation.list ? scalar : array;
    if (crossed !== undefined) throw readDrift(expectation.site, crossed[1]);
    if (found !== undefined && !expectation.carriers.has(found[0])) {
      throw readDrift(expectation.site, found[1]);
    }
  }
  checked.set(statement!, plan);
}

/** `rows` decoded by `plan`, after the result's column types are checked
 * against it (B396). */
export function decodeRows(
  plan: RowPlan,
  rows: readonly Record<string, unknown>[],
  copy = false,
  reader?: BytesReader,
): Record<string, unknown>[] {
  checkCarriers(plan, rows);
  return readingWith(
    reader,
    () => rows.map((row) => decodeRow(plan, row, copy)),
  );
}

/** What a JSON-transported value was, for a read-drift message. */
function arrived(value: unknown): string {
  return typeof value === 'string'
    ? `the string ${JSON.stringify(value.slice(0, 40))}`
    : Array.isArray(value)
    ? 'an array'
    : value === undefined
    ? 'no value'
    : `a ${typeof value}`;
}

/** On the JSON transport the value is all there is (B396): a family whose
 * JSON form is a string refuses anything else, a boolean refuses anything
 * but a boolean. `json` cannot tell — a document may be a string. */
function jsonGuard(
  family: DecodeFamily,
  site: DriftSite,
): Decoder | undefined {
  const carried: ((value: unknown) => boolean) | undefined =
    family === 'boolean'
      ? (value) => typeof value === 'boolean'
      : family === 'string' || family === 'uuid' || family === 'interval' ||
          family === 'time' || family.startsWith('enum:')
      ? (value) => typeof value === 'string'
      : undefined;
  if (carried === undefined) return undefined;
  return nullSafe((value) => {
    if (carried(value)) return value;
    throw readDrift(site, arrived(value));
  });
}

/** The plain `decode` families, as `DecodeFamily` spells them
 * (src/types/metadata.ts). The three parameterized ones are prefixes:
 * `enum:` resolves against the artifact's `enums` (schema.ts owns that),
 * `range:` against `RANGE_ELEMENTS`, and `scalarList:` nests another
 * family. */
const FAMILIES: ReadonlySet<string> = new Set([
  'number',
  'bigint',
  'string',
  'boolean',
  'date',
  'json',
  'bytes',
  'interval',
  'time',
  'uuid',
  'decimal',
  'geometry',
  'geography',
  'tsvector',
  'opaque',
  'vector',
]);

/** Whether the artifact's `decode` is one this runtime knows. A family it
 * does not is not a decode error: `decoderFor`'s default arm hands the wire
 * value through untouched, so a misspelling — or an artifact written for a
 * later library — decoded every value of that column as text and said
 * nothing (backlog B70). `Object.hasOwn`, because the flavors are a plain
 * object and `range:toString` is not a range (backlog B50). */
export function isDecodeFamily(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value.startsWith('scalarList:')) {
    return isDecodeFamily(value.slice('scalarList:'.length));
  }
  if (value.startsWith('range:')) {
    return Object.hasOwn(RANGE_ELEMENTS, value.slice('range:'.length));
  }
  return FAMILIES.has(value) || value.startsWith('enum:');
}

/** Decoder for one column value on the given transport, or undefined when
 * the transported value is already the carrier. `label` names the column in
 * a decode error (`model.prop`, with the type the artifact recorded). */
export function decoderFor(
  family: DecodeFamily,
  transport: Transport,
  label: string,
  float = false,
  site?: DriftSite,
): Decoder | undefined {
  if (family.startsWith('scalarList:')) {
    return listDecoder(
      decoderFor(
        family.slice('scalarList:'.length) as DecodeFamily,
        transport,
        label,
        float,
        site,
      ),
      label,
      site,
    );
  }
  if (transport === 'json' && site !== undefined) {
    const guard = jsonGuard(family, site);
    if (guard !== undefined) return guard;
  }
  if (family.startsWith('range:')) {
    const flavor = family.slice('range:'.length);
    return nullSafe((value) => parseRange(flavor, value as string));
  }
  switch (family) {
    case 'number':
      return numberDecoder(label, float);
    case 'bigint':
      return nullSafe((value) => {
        try {
          return BigInt(value as string);
        } catch {
          // `bigint` → `numeric` holding a fraction, or → `text` (B396).
          throw site === undefined
            ? driftError(label, 'a bigint', value)
            : readDrift(site, arrived(value));
        }
      });
    case 'date':
      // Every date-family value reads as text on both transports
      // (compile.ts#valueExpr; valueDecoder picks the parser by the
      // column's type). Bare, the family is read by its shape.
      return nullSafe((value) => anyDate(value as string));
    case 'bytes':
      // bytea rides JSON as base64 (the projection encodes it); natively the
      // driver hands back a Uint8Array already.
      return transport === 'json' ? nullSafe(base64Bytes as never) : undefined;
    case 'vector':
      // Projected as text (`[1,2,3]`) on both transports
      // (specs/extensible-scalars.md).
      return nullSafe((value) => JSON.parse(value as string));
    default:
      // string/boolean/json/uuid/decimal/interval/time/enum:* are carried
      // faithfully on both transports; geometry/geography project as
      // GeoJSON jsonb on both, so they arrive parsed; opaque is text unless
      // a codec applies (compile.ts valueDecoder owns the lookup).
      return undefined;
  }
}

// ---------------------- result plans ----------------------

/** How one result property decodes. `value`: a projected column under
 * `alias`; `row`: a relation lateral's jsonb (object per row, or array via
 * jsonb_agg); `count`: the `_count` pseudo-field assembled from per-relation
 * scalar aliases; `aggregate`: one relation-aggregate block (`_avg`, …),
 * relation → column → value (specs/relation-aggregates.md "Projection"). */
export type PropPlan =
  | {
    kind: 'value';
    alias: string;
    decode: Decoder | undefined;
    /** The transported value is an object the plan hands through by
     * reference (json, GeoJSON, an undecoded scalar list, a native Date or
     * bytes): a decode that must not alias its source copies it. Absent on
     * primitive carriers and on decoded values, which are fresh anyway. */
    shared?: true;
    /** Called when the value is `null`: a required translated column's
     * missing translation row (B339). */
    onNull?: () => void;
    /** A natively read column's expected carrier (B396): checked against
     * the result's column type once per prepared statement. */
    expect?: NativeExpectation;
  }
  | { kind: 'row'; alias: string; row: RowPlan; many: boolean }
  | {
    kind: 'count';
    alias?: never;
    entries: { name: string; alias: string }[];
  }
  | {
    kind: 'aggregate';
    alias?: never;
    relations: {
      name: string;
      entries: { name: string; alias: string; decode: Decoder | undefined }[];
    }[];
  };

/** Custom app-resolver execution at one row level
 * (specs/custom-columns.md): one batched call per query, rows built from the
 * PK + deps fields already decoded into the row (public or internal props),
 * values merged positionally. */
export interface CustomExec {
  prop: string;
  args: unknown;
  resolve(rows: unknown[], args: unknown): Promise<unknown[]> | unknown[];
  /** resolver-row field name ← decoded-row property to read it from. */
  fields: { name: string; from: string }[];
}

export interface RowPlan {
  props: Record<string, PropPlan>;
  /** Polymorphic arms (specs/polymorphic-relations.md): each arm's object
   * carries a `__arm` key naming its plan here; monomorphic rows have none. */
  arms?: Record<string, RowPlan>;
  customs: CustomExec[];
  /** Internal (dep/PK/join-key) props to strip after resolvers ran. */
  internals: string[];
  /** Live membership key sources at this level
   * (specs/subscription-membership.md): where the join keys of each hop
   * leaving this level ride in the raw rows. Set by live compiles only. */
  membership?: KeySource[];
}

/** One membership conjunct's key source (specs/subscription-membership.md
 * "Key extraction"): the raw-row alias whose values, normalized against
 * `column`, become the equality keys registered on `table`. */
export interface KeySource {
  /** Registered table (`schema.table`). */
  table: string;
  /** The conjunct's column on that table — keys normalize against it. */
  column: ColumnMeta;
  /** Alias in this level's raw rows holding the key value(s). */
  alias: string;
  /** The alias holds a jsonb array of values (a through hop's far set). */
  list: boolean;
  /** Polymorphic hop: only rows whose discriminator alias holds one of
   * these values feed this arm's table. */
  arm?: { alias: string; values: readonly string[] };
  /** Include path for diagnostics (`Articles.Comments`, `$i18n`). */
  path: string;
}

/** Duplicate one shared carrier, so a rider of a shared refresh never aliases
 * another's values (specs/subscription-index.md "Execution flow").
 *
 * `structuredClone` would do it in a single call, and did until the benchmark
 * suite weighed it: its fixed per-call cost is microseconds where the copy
 * itself is tens of nanoseconds, and `decodeRow` pays that once per carrier
 * per row — which made copy-on-share slower than the whole-row clone it
 * replaced (`bench/decode_bench.ts`, groups `share` and `carrier`).
 *
 * The carriers are exactly the families `compile.ts#objectCarried` flags, so
 * the cases below are closed: `json`/`geometry`/`geography` (objects and
 * arrays of pure JSON — the driver builds them with `JSON.parse`), `date`,
 * `bytes`, and `scalarList:` of any of those. Everything else the driver
 * hands back undecoded is a string, a number or a boolean — immutable, and
 * shared as it is. */
export function copyShared(value: unknown): unknown {
  if (value instanceof Date) return copyDate(value);
  // bytea arrives as a Uint8Array, and on Node that is a `Buffer` — whose own
  // `slice` returns a *view*, not a copy. The base constructor copies either.
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (Array.isArray(value)) return value.map(copyShared);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key in value as Record<string, unknown>) {
    out[key] = copyShared((value as Record<string, unknown>)[key]);
  }
  return out;
}

/** One projected value: decoded when its transport needs it, copied when
 * the plan hands it through and the caller must not alias the source. */
function decodeValue(
  plan: Extract<PropPlan, { kind: 'value' }>,
  value: unknown,
  copy: boolean,
): unknown {
  if (value === null && plan.onNull !== undefined) plan.onNull();
  if (plan.decode !== undefined) return plan.decode(value);
  return copy && plan.shared === true && value !== null
    ? copyShared(value)
    : value;
}

/** One relation-aggregate block: relation → column → decoded value. `read`
 * finds a cell — by its own alias in a native row, under its relation in a
 * JSON level's object. */
function aggregates(
  plan: Extract<PropPlan, { kind: 'aggregate' }>,
  read: (relation: string, alias: string) => unknown,
): Record<string, Record<string, unknown>> {
  const block: Record<string, Record<string, unknown>> = {};
  for (const relation of plan.relations) {
    const values: Record<string, unknown> = {};
    for (const entry of relation.entries) {
      const value = read(relation.name, entry.alias);
      values[entry.name] = entry.decode === undefined
        ? value
        : entry.decode(value);
    }
    block[relation.name] = values;
  }
  return block;
}

function decodeJsonValue(
  plan: PropPlan,
  value: unknown,
  copy: boolean,
): unknown {
  if (plan.kind === 'value') return decodeValue(plan, value, copy);
  if (plan.kind === 'row') {
    if (plan.many) {
      return (value as unknown[]).map((entry) =>
        decodeJsonRow(plan.row, entry as Record<string, unknown>, copy)
      );
    }
    return value === null
      ? null
      : decodeJsonRow(plan.row, value as Record<string, unknown>, copy);
  }
  const source = value as Record<string, unknown>;
  if (plan.kind === 'aggregate') {
    return aggregates(
      plan,
      (relation, alias) => (source[relation] as Record<string, unknown>)[alias],
    );
  }
  // kind === 'count': nested _count rides a pre-built jsonb object of
  // bigint counts, which jsonb carries as exact numbers.
  const counts: Record<string, number> = {};
  for (const entry of plan.entries) {
    counts[entry.name] = Number(source[entry.alias]);
  }
  return counts;
}

/** What every row of a plan reuses (B288): its props as an array, built once
 * per plan instead of once per row, and whether a post-pass has anything to
 * do anywhere in its tree — a resolver to run, an internal prop or an arm tag
 * to strip. A plan is finished before its first row decodes, and is cached
 * with its statement, so the shape is memoized per plan object. */
interface PlanShape {
  entries: [string, PropPlan][];
  postPass: boolean;
  /** Result alias → the carrier its column must arrive in (B396). */
  expected: Map<string, NativeExpectation>;
}

const shapes = new WeakMap<RowPlan, PlanShape>();

function shapeOf(plan: RowPlan): PlanShape {
  let shape = shapes.get(plan);
  if (shape === undefined) {
    const entries = Object.entries(plan.props);
    const postPass = plan.customs.length > 0 || plan.internals.length > 0 ||
      plan.arms !== undefined ||
      entries.some(([, propPlan]) =>
        propPlan.kind === 'row' && shapeOf(propPlan.row).postPass
      );
    const expected = new Map<string, NativeExpectation>();
    for (const [, propPlan] of entries) {
      if (propPlan.kind === 'value' && propPlan.expect !== undefined) {
        expected.set(propPlan.alias, propPlan.expect);
      }
    }
    shape = { entries, postPass, expected };
    shapes.set(plan, shape);
  }
  return shape;
}

function decodeJsonRow(
  plan: RowPlan,
  source: Record<string, unknown>,
  copy: boolean,
): Record<string, unknown> {
  const active = plan.arms === undefined
    ? plan
    : plan.arms[source['__arm'] as string];
  const row: Record<string, unknown> = {};
  for (const [prop, propPlan] of shapeOf(active).entries) {
    row[prop] = decodeJsonValue(propPlan, source[prop], copy);
  }
  if (plan.arms !== undefined) row['__arm'] = source['__arm'];
  return row;
}

/** Decode one driver row into the result shape (custom resolvers not yet
 * applied — see runCustoms). Top-level values are native; every `row` plan's
 * subtree is JSON transport. Never mutates `source`; the decoded graph is
 * fresh except for the object carriers a plan hands through (`shared`),
 * which `copy` duplicates — what lets several live subscriptions decode one
 * statement's rows without cloning them first (specs/subscription-index.md
 * "Execution flow"). */
export function decodeRow(
  plan: RowPlan,
  source: Record<string, unknown>,
  copy = false,
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [prop, propPlan] of shapeOf(plan).entries) {
    if (propPlan.kind === 'value') {
      row[prop] = decodeValue(propPlan, source[propPlan.alias], copy);
    } else if (propPlan.kind === 'row') {
      row[prop] = decodeJsonValue(propPlan, source[propPlan.alias], copy);
    } else if (propPlan.kind === 'aggregate') {
      row[prop] = aggregates(propPlan, (_, alias) => source[alias]);
    } else {
      const counts: Record<string, number> = {};
      for (const entry of propPlan.entries) {
        counts[entry.name] = Number(source[entry.alias]);
      }
      row[prop] = counts;
    }
  }
  return row;
}

// ---------------------- custom resolvers ----------------------

/** Whether any level of the plan tree runs an app resolver — then a result
 * is not a pure function of its raw rows (specs/subscription-index.md "Emit
 * suppression"). */
export function hasCustoms(plan: RowPlan): boolean {
  if (plan.customs.length > 0) return true;
  for (const arm of Object.values(plan.arms ?? {})) {
    if (hasCustoms(arm)) return true;
  }
  for (const propPlan of Object.values(plan.props)) {
    if (propPlan.kind === 'row' && hasCustoms(propPlan.row)) return true;
  }
  return false;
}

function planFor(plan: RowPlan, row: Record<string, unknown>): RowPlan {
  return plan.arms === undefined ? plan : plan.arms[row['__arm'] as string];
}

/** Run every app resolver in the plan tree: children first, one batched call
 * per (relation level × custom column), values merged positionally
 * (specs/custom-columns.md execution contract). Internal dep/PK props are
 * stripped afterwards. */
export async function runCustoms(
  plan: RowPlan,
  rows: Record<string, unknown>[],
): Promise<void> {
  // Nothing to resolve or strip anywhere below: skip the walk (B288).
  if (!shapeOf(plan).postPass) return;
  const nested = new Map<RowPlan, Record<string, unknown>[]>();
  for (const row of rows) {
    for (const [prop, propPlan] of shapeOf(planFor(plan, row)).entries) {
      if (propPlan.kind !== 'row') continue;
      const value = row[prop];
      if (value === null) continue;
      const group = nested.get(propPlan.row) ?? [];
      if (propPlan.many) group.push(...(value as Record<string, unknown>[]));
      else group.push(value as Record<string, unknown>);
      nested.set(propPlan.row, group);
    }
  }
  for (const [subPlan, subRows] of nested) await runCustoms(subPlan, subRows);

  for (const custom of plan.customs) {
    const resolverRows = rows.map((row) =>
      Object.fromEntries(
        custom.fields.map((field) => [field.name, row[field.from]]),
      )
    );
    const values = await custom.resolve(resolverRows, custom.args);
    if (values.length !== rows.length) {
      throw new CosmoError({
        reason: 'unexpected-value',
        message:
          `cosmo: custom resolver for '${custom.prop}' returned ${values.length} values for ${rows.length} rows`,
      });
    }
    rows.forEach((row, index) => row[custom.prop] = values[index]);
  }
  for (const row of rows) {
    const active = planFor(plan, row);
    for (const internal of active.internals) delete row[internal];
    if (plan.arms !== undefined) delete row['__arm'];
  }
}
