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
import { typesOf } from './footprint.ts';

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
        return parsesAsDate(value) ? undefined : 'a Date or a date string';
      default:
        return undefined;
    }
  }
  return ok ? undefined : named(family);
}

/** A `Date`, a date string, or epoch milliseconds that make a valid one. */
function parsesAsDate(value: unknown): boolean {
  const date = value instanceof Date
    ? value
    : typeof value === 'string' || typeof value === 'number'
    ? new Date(value)
    : undefined;
  return date !== undefined && !Number.isNaN(date.getTime());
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

// ---------------------- zone-free dates (B138) ----------------------

const TEXT_OID = 25;

/** Whether a `date`-family column stores a wall clock (`date`, naive
 * `timestamp`, a domain over either) rather than an instant. */
export function isWallClock(ctx: Ctx, column: ColumnMeta): boolean {
  if (column.decode !== 'date' && column.decode !== 'scalarList:date') {
    return false;
  }
  const type = typesOf(ctx.schema)(column);
  return !type.includes('with time zone') && !type.startsWith('timestamptz');
}

const two = (n: number) => String(n).padStart(2, '0');

function dateText(date: Date): string {
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${
    two(date.getUTCMonth() + 1)
  }-${two(date.getUTCDate())}`;
}

/** A `Date` as the text of its UTC wall clock: `YYYY-MM-DD` for a `date`
 * column, `YYYY-MM-DD HH:MM:SS.sss` for a naive one. A string is the wall
 * clock its writer wrote and passes verbatim (Postgres's own reading of
 * zone-free text); a number is epoch milliseconds. */
export function wallClockText(pgType: string, value: unknown): unknown {
  if (typeof value === 'string') return value;
  // A value reaching here passed the family check: a valid date.
  const date = value instanceof Date ? value : new Date(value as number);
  if (pgType === 'date' || pgType.startsWith('date[')) return dateText(date);
  return `${dateText(date)} ${two(date.getUTCHours())}:${
    two(date.getUTCMinutes())
  }:${two(date.getUTCSeconds())}.${
    String(date.getUTCMilliseconds()).padStart(3, '0')
  }`;
}

/** The parameter transform for a value on a wall-clock column: its text,
 * typed `text` — left untyped, the driver would serialize it through its
 * own date serializer, which reads an offset-less string in the host's
 * zone. The site casts it to the column's type. */
export function wallClockParam(
  ctx: Ctx,
  column: ColumnMeta,
): (value: unknown) => unknown {
  const pgType = typesOf(ctx.schema)(column);
  return (value) => ctx.sql.typed(wallClockText(pgType, value), TEXT_OID);
}
