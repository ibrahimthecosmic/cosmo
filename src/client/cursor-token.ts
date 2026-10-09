// Cursor tokens (B424, specs/pagination.md "Cursor tokens"): a value
// cursor's anchor as one opaque string an API can hand to its client and
// take back. A value cursor that crossed JSON on its own lost the
// microseconds a `default now()` timestamp holds (B146): `after.createdAt`
// then sat before every row of its millisecond, and a walk over rows
// sharing one returned the first of them forever. The token keeps each
// value exactly — a timestamp's instant and the digits its `Date` was read
// with, a bigint as digits — and names its model, so a token minted for one
// model is refused on another.
//
// A token is not a secret and not tamper-proof: it is the values, base64url
// over JSON, and a caller could spell the same values in `after` itself. A
// forged token moves where a walk starts, no further — its values bind as
// typed parameters, and the query's `where`, tenant scope and soft-delete
// filter apply as they do to any cursor.

import { dateWithMicros, microsOf } from './decode.ts';
import { CosmoError } from './errors.ts';
import type { RuntimeModel } from './schema.ts';

type Rec = Record<string, unknown>;

/** The version the token's text starts with: a token minted by any 1.x is
 * read by every later 1.x (docs/compatibility.md). */
const PREFIX = 'c1.';

/** One value as JSON keeps it: plain JSON values as themselves, the rest
 * as a one-key object JSON cannot otherwise produce here (an object value
 * is refused at minting). */
function encodeValue(value: unknown): unknown {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : { f: String(value) };
  }
  if (typeof value === 'bigint') return { b: value.toString() };
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const digits = microsOf(value);
    return digits === undefined
      ? { d: value.getTime() }
      : { d: value.getTime(), u: digits };
  }
  return undefined;
}

function decodeValue(value: unknown): { ok: boolean; value?: unknown } {
  if (
    value === null || typeof value === 'string' ||
    typeof value === 'boolean' || typeof value === 'number'
  ) return { ok: true, value };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const tag = value as Rec;
  const keys = Object.keys(tag).sort().join(',');
  if (
    keys === 'f' && ['NaN', 'Infinity', '-Infinity'].includes(tag.f as string)
  ) {
    return { ok: true, value: Number(tag.f) };
  }
  if (keys === 'b' && typeof tag.b === 'string' && /^-?\d+$/.test(tag.b)) {
    return { ok: true, value: BigInt(tag.b) };
  }
  if (
    (keys === 'd' || keys === 'd,u') && typeof tag.d === 'number' &&
    Number.isFinite(tag.d) &&
    (tag.u === undefined ||
      (typeof tag.u === 'string' && /^\d{1,3}$/.test(tag.u)))
  ) {
    return {
      ok: true,
      value: dateWithMicros(tag.d, tag.u as string | undefined),
    };
  }
  return { ok: false };
}

function toBase64Url(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(
    /=+$/,
    '',
  );
}

function fromBase64Url(text: string): string | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** `client.<model>.cursorOf(values)`: the token for a value cursor's
 * anchor — the same object `cursor: { after }` takes, one value per key of
 * the walk's order and the primary key. Which keys the walk needs is
 * checked where the token is used, as for `after` spelled out. */
export function cursorToken(model: RuntimeModel, values: unknown): string {
  const at = `cosmo: ${model.key}.cursorOf: `;
  if (
    typeof values !== 'object' || values === null || Array.isArray(values) ||
    values instanceof Date
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `${at}takes the values a page ends on, one per key of the order and the primary key — e.g. { createdAt: last.createdAt, id: last.id }`,
    });
  }
  const entries: [string, unknown][] = [];
  for (const [prop, value] of Object.entries(values as Rec)) {
    if (model.meta.columns[prop] === undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `${at}\`${prop}\` is not a column of ${model.key} — a cursor anchors on the order's columns and the primary key`,
      });
    }
    const encoded = encodeValue(value);
    if (encoded === undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `${at}\`${prop}\` holds a value a cursor cannot anchor on — a cursor's keys are plain columns (text, numbers, bigints, booleans, timestamps)`,
      });
    }
    entries.push([prop, encoded]);
  }
  return PREFIX + toBase64Url(JSON.stringify([model.key, entries]));
}

/** `cursor` with a token in `after` decoded to its values, or `cursor`
 * itself. Runs before the statement cache reads the query: the values bind
 * along `cursor.after.<key>` paths as spelled-out values do. */
export function untokenCursor(
  model: RuntimeModel,
  verb: string,
  cursor: unknown,
): unknown {
  if (
    typeof cursor !== 'object' || cursor === null ||
    typeof (cursor as Rec).after !== 'string'
  ) return cursor;
  const token = (cursor as Rec).after as string;
  const at = `cosmo: ${model.key}.${verb}: `;
  const refuse = (why: string): never => {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `${at}\`cursor.after\` ${why}`,
    });
  };
  const notOurs =
    'is not a cursor token cosmo made — pass the string `cursorOf()` returned, unchanged (a cut or re-encoded token cannot be read)';
  if (!token.startsWith(PREFIX)) refuse(notOurs);
  const json = fromBase64Url(token.slice(PREFIX.length));
  let parsed: unknown;
  try {
    parsed = json === undefined ? undefined : JSON.parse(json);
  } catch {
    parsed = undefined;
  }
  if (
    !Array.isArray(parsed) || parsed.length !== 2 ||
    typeof parsed[0] !== 'string' || !Array.isArray(parsed[1])
  ) return refuse(notOurs);
  const [owner, entries] = parsed as [string, unknown[]];
  if (owner !== model.key) {
    refuse(
      `is a cursor token for ${owner}, not ${model.key} — a token walks the model whose \`cursorOf\` made it`,
    );
  }
  const after: Rec = {};
  for (const entry of entries) {
    if (
      !Array.isArray(entry) || entry.length !== 2 ||
      typeof entry[0] !== 'string' || Object.hasOwn(after, entry[0])
    ) return refuse(notOurs);
    const decoded = decodeValue(entry[1]);
    if (!decoded.ok) return refuse(notOurs);
    after[entry[0]] = decoded.value;
  }
  return { ...(cursor as Rec), after };
}
