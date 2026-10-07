// Value intake by decode family, shared by filters (where.ts#scalarValue)
// and writes (payload.ts#writeValue). The driver serializes a parameter by
// the type Postgres infers for it, and every one of its serializers accepts
// anything: a boolean parameter is `x === true ? 't' : 'f'`, so `'true'`
// bound `false` (B139); a text one is `'' + x`, so `true`, `5n` and a
// function were stored as their source text (B144). The type layer already
// says what each family takes; this is the same rule for the caller that
// reached the client untyped. A wrong shape is refused before it binds —
// only values of the right carrier reach Postgres, whose judgement on them
// (`'zz'` for a number) stays its own (specs/errors.md).
//
// The date half (B138): the driver types a JS `Date` as `timestamptz`, and a
// `timestamptz` converts to `date` or `timestamp` in the session's
// `TimeZone`. A value for a `date` or naive column therefore binds as
// zone-free text instead, cast to the column's type, which Postgres parses
// without consulting any zone.
import type { ColumnMeta } from '../types/metadata.ts';
import type { Ctx } from './context.ts';
import { INFINITY_TIME, microsOf } from './decode.ts';
import { typesOf } from './footprint.ts';
import { isCustomDate } from './qualify.ts';

/** `a number value`, `an enum value`: the family as a message names it. */
function named(family: string): string {
  const name = family.replace(/:.*/, '');
  return `${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name} value`;
}

/** What `value` should have been for a column of `family`, or undefined
 * when it is one. `null` is every family's value and never reaches here.
 * Families with a shaped value of their own (ranges, lists, geo, vector,
 * JSON, a codec'd Opaque) are judged where they compile. The numeric
 * families take a number, a bigint or a numeric string; the text-carried
 * ones a string; bytes a Uint8Array; the date family a `Date`, a date
 * string or epoch milliseconds. */
export function expectedOf(
  ctx: Ctx,
  column: ColumnMeta,
  family: string,
  value: unknown,
): string | undefined {
  let ok: boolean;
  if (family.startsWith('enum:')) {
    ok = typeof value === 'string';
  } else {
    switch (family) {
      case 'boolean':
        if (typeof value === 'boolean') return undefined;
        return 'true or false';
      case 'number':
      case 'bigint':
      case 'decimal':
        if (isFraction(value) && isIntegerColumn(ctx, column)) {
          return 'a whole number';
        }
        ok = typeof value === 'number' || typeof value === 'bigint' ||
          typeof value === 'string';
        break;
      case 'string':
      case 'interval':
      case 'time':
      case 'uuid':
      // The last four reach here only as a filter's equality shorthand,
      // whose value is their text form.
      case 'tsvector':
      case 'vector':
      case 'geometry':
      case 'geography':
        ok = typeof value === 'string';
        break;
      case 'opaque':
        // A codec's carrier is the codec's to judge
        // (specs/extensible-scalars.md); without one the value is the
        // column's text.
        if (
          ctx.schema.scalars.has(column.pgType) || typeof value === 'string'
        ) {
          return undefined;
        }
        return "a string (the column's text)";
      case 'bytes':
        if (value instanceof Uint8Array) return undefined;
        return 'bytes (a Uint8Array)';
      case 'date':
        if (value instanceof Date && Number.isNaN(value.getTime())) {
          // B148: "expects a Date or a date string, got a Date".
          return "a valid Date (an Invalid Date is what cosmo reads for a date past JavaScript's range)";
        }
        return parsesAsDate(value) ? undefined : 'a Date or a date string';
      default:
        return undefined;
    }
  }
  return ok ? undefined : named(family);
}

// ---------------------- integer columns (B150) ----------------------

const INTEGER_TYPES: ReadonlySet<string> = new Set([
  'smallint',
  'integer',
  'bigint',
  'int2',
  'int4',
  'int8',
]);

/** A finite number with a fraction. Non-finite ones stay Postgres's to
 * refuse (`NaN` is a `DataError` on an integer column, as it always was). */
export function isFraction(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) &&
    !Number.isInteger(value);
}

/** Whether `column` (or a list column's element) is an integer type, a
 * domain over one included. Bound as text, `1.5` against one was a
 * `22P02` `invalid input syntax for type integer`, where Postgres itself
 * compares `int > 1.5` numerically. */
export function isIntegerColumn(ctx: Ctx, column: ColumnMeta): boolean {
  return INTEGER_TYPES.has(
    typesOf(ctx.schema)(column).replace(/(\[\])+$/, ''),
  );
}

/** A `Date`, a date string, or epoch milliseconds that make a valid one —
 * or `infinity` / `-infinity`, Postgres's own spellings (B148). */
function parsesAsDate(value: unknown): boolean {
  if (value === 'infinity' || value === '-infinity') return true;
  const date = value instanceof Date
    ? value
    : typeof value === 'string' || typeof value === 'number'
    ? new Date(value)
    : undefined;
  return date !== undefined && !Number.isNaN(date.getTime());
}

/** Where a multi-dimensional list value stops being rectangular (B147): the
 * index path of the first element shaped unlike its first sibling — an
 * array beside a scalar, or arrays of different lengths or depths — or
 * undefined for a rectangular (or flat) list. Postgres refuses a ragged
 * one too; this names the element. */
export function raggedAt(list: readonly unknown[]): number[] | undefined {
  const walk = (items: readonly unknown[], at: number[]): string | number[] => {
    let first: string | undefined;
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const shape = Array.isArray(item) ? walk(item, [...at, index]) : '.';
      if (typeof shape !== 'string') return shape;
      if (first === undefined) first = shape;
      else if (shape !== first) return [...at, index];
    }
    return `[${items.length}${first ?? ''}]`;
  };
  const found = walk(list, []);
  return typeof found === 'string' ? undefined : found;
}

/** A JSON value's first bigint or function (their paths below `at`), which
 * `JSON.stringify` either throws on or silently drops. */
export function jsonUnserializable(
  value: unknown,
  at: readonly (string | number)[] = [],
  seen: Set<object> = new Set(),
): { at: (string | number)[]; value: unknown } | undefined {
  const type = typeof value;
  if (type === 'bigint' || type === 'function' || type === 'symbol') {
    return { at: [...at], value };
  }
  if (type !== 'object' || value === null || seen.has(value as object)) {
    return undefined;
  }
  // A value with its own serialization (a Date) is JSON's to render.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return undefined;
  }
  seen.add(value as object);
  const entries = Array.isArray(value)
    ? value.map((item, index) => [index, item] as const)
    : Object.entries(value as Record<string, unknown>);
  for (const [key, item] of entries) {
    const found = jsonUnserializable(item, [...at, key], seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

// ---------------------- ill-formed strings (B308) ----------------------

/** The first lone surrogate in `value` — a string, or one inside a list or
 * a JSON document, keys included — as its path below `at` and its UTF-16
 * offset. A JS string can hold one (a request body cut mid-character);
 * Postgres cannot: a text column stored it as U+FFFD, silently, after which
 * a filter with the same string matched a row holding a different one, and
 * `jsonb` refused it as a causeless 22P02. */
export function illFormedAt(
  value: unknown,
  at: readonly (string | number)[] = [],
): { at: (string | number)[]; offset: number } | undefined {
  if (typeof value === 'string') {
    return value.isWellFormed()
      ? undefined
      : { at: [...at], offset: surrogateOffset(value) };
  }
  if (
    typeof value !== 'object' || value === null || value instanceof Date ||
    value instanceof Uint8Array
  ) return undefined;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const found = illFormedAt(value[index], [...at, index]);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const key in value) {
    if (!key.isWellFormed()) {
      return { at: [...at, key], offset: surrogateOffset(key) };
    }
    const found = illFormedAt((value as Record<string, unknown>)[key], [
      ...at,
      key,
    ]);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The code-unit offset of the first lone surrogate: a high one with no
 * low after it, or a low one with no high before it. */
function surrogateOffset(text: string): number {
  return text.search(LONE_SURROGATE);
}

const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// ---------------------- zone-free dates (B138) ----------------------

const TEXT_OID = 25;
/** The pseudo-type `unknown`: Postgres resolves it from the context. */
export const UNKNOWN_OID = 705;

/** Whether a `date`-family column (or a list of one) stores a wall clock
 * (`date`, naive `timestamp`, a domain over either) rather than an
 * instant. */
export function isWallClock(ctx: Ctx, column: ColumnMeta): boolean {
  const type = typesOf(ctx.schema)(column);
  return !type.includes('with time zone') && !type.startsWith('timestamptz');
}

const two = (n: number) => String(n).padStart(2, '0');

/** `YYYY-MM-DD` of a `Date`'s UTC day, with Postgres's spelling of the
 * years ISO text gets wrong for it (B191): a year past 9999 unpadded and
 * without ISO's `+`, and a year before 1 as the era — astronomical year 0
 * is `0001 … BC`, -43 is `0044 … BC`. `era` is the suffix the whole value
 * then ends with. */
function dayOf(date: Date): { day: string; era: string } {
  const year = date.getUTCFullYear();
  const shown = year < 1 ? 1 - year : year;
  return {
    day: `${String(shown).padStart(4, '0')}-${two(date.getUTCMonth() + 1)}-${
      two(date.getUTCDate())
    }`,
    era: year < 1 ? ' BC' : '',
  };
}

function dateText(date: Date): string {
  const { day, era } = dayOf(date);
  return day + era;
}

/** `infinity` / `-infinity` for the `Date`s they read as (B148), else
 * undefined. */
function infinityText(date: Date): string | undefined {
  const time = date.getTime();
  return time === INFINITY_TIME
    ? 'infinity'
    : time === -INFINITY_TIME
    ? '-infinity'
    : undefined;
}

/** A `Date` as the text of its UTC wall clock: `YYYY-MM-DD` for a `date`
 * column, `YYYY-MM-DD HH:MM:SS.ssssss` for a naive one — the microseconds
 * a read value carries (B146), and `infinity` for its `Date` (B148). A
 * string is the wall clock its writer wrote and passes verbatim (Postgres's
 * own reading of zone-free text); a number is epoch milliseconds. */
export function wallClockText(pgType: string, value: unknown): unknown {
  if (typeof value === 'string') return value;
  // A value reaching here passed the family check: a valid date.
  const date = value instanceof Date ? value : new Date(value as number);
  const infinite = infinityText(date);
  if (infinite !== undefined) return infinite;
  if (pgType === 'date' || pgType.startsWith('date[')) return dateText(date);
  const { day, era } = dayOf(date);
  return `${day} ${clockOf(date)}${era}`;
}

/** `HH:MM:SS.mmm` of a `Date`'s UTC time, and the microseconds it was
 * read with (B146). */
function clockOf(date: Date): string {
  return `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${
    two(date.getUTCSeconds())
  }.${String(date.getUTCMilliseconds()).padStart(3, '0')}${
    microsOf(date) ?? ''
  }`;
}

/** A `Date`'s ISO text with the microseconds it was read with (B146), or
 * `infinity` (B148): what an array or range literal renders, and what a
 * zoned column binds. `toISOString()` for any other `Date`. */
export function exactIso(date: Date): string {
  const infinite = infinityText(date);
  if (infinite !== undefined) return infinite;
  const year = date.getUTCFullYear();
  // ISO's `+012345` and `-000043` are text Postgres refuses (B191).
  if (year < 1 || year > 9999) {
    const { day, era } = dayOf(date);
    return `${day}T${clockOf(date)}Z${era}`;
  }
  const iso = date.toISOString();
  const micros = microsOf(date);
  return micros === undefined ? iso : `${iso.slice(0, -1)}${micros}Z`;
}

/** A value's text on a zoned (`timestamptz`) column. A string that is not
 * `infinity` goes through `new Date()`, as the driver's own serializer took
 * it: an offset-less date-time is the host's local time, as it always was. */
function zonedText(value: unknown): string {
  if (value === 'infinity' || value === '-infinity') return value;
  return exactIso(
    value instanceof Date ? value : new Date(value as string | number),
  );
}

/** The parameter transform for a value on any date-family column: its text
 * (above), typed `text`. Left untyped, the driver would serialize a string
 * through its own date serializer — a `Date` again, host-local for an
 * offset-less one (B138), milliseconds only (B146), and an Invalid Date for
 * `infinity` (B148). The site casts it to the column's type, whatever the
 * value: the statement cache keys a `Date` and a string alike. */
export function dateParam(
  ctx: Ctx,
  column: ColumnMeta,
): (value: unknown) => unknown {
  if (isCustomDate(column)) {
    // A CustomSql expression has no type cosmo knows (B341): `unknown`
    // has Postgres read the text as the expression's own type, and the
    // driver, which serializes by the type it was given, sends it as is.
    // A `Date` is its exact instant — a naive expression takes its UTC
    // wall clock, a `date` one its UTC day, the decode rule's reading —
    // and a string is the expression's own parse.
    return (value) =>
      ctx.sql.typed(
        typeof value === 'string' ? value : zonedText(value),
        UNKNOWN_OID,
      );
  }
  if (!isWallClock(ctx, column)) {
    return (value) => ctx.sql.typed(zonedText(value), TEXT_OID);
  }
  const pgType = typesOf(ctx.schema)(column);
  return (value) => ctx.sql.typed(wallClockText(pgType, value), TEXT_OID);
}

/** A date-family value's text in a `createMany` batch (a `text[]`
 * element), as `dateParam` renders it. */
export function dateBatchText(
  ctx: Ctx,
  column: ColumnMeta,
): (value: unknown) => unknown {
  if (!isWallClock(ctx, column)) return zonedText;
  const pgType = typesOf(ctx.schema)(column);
  return (value) => wallClockText(pgType, value);
}
