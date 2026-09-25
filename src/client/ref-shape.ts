// Recognizing a column reference (specs/column-refs.md "Recognizing a
// reference"). A leaf module: the footprint reads `where` objects with it,
// and footprint.ts sits under context.ts, which the resolver (refs.ts)
// builds on.

export type RefKey = '$ref' | '$outer' | '$root';

export const REF_KEYS: readonly RefKey[] = ['$ref', '$outer', '$root'];

/** The reference key a value carries, or undefined when it is not
 * reference-shaped: a plain object (not an array, a Date or bytes) with an
 * own `$ref`, `$outer` or `$root` key that is set. The first such key when
 * there are several — reading the reference refuses the rest. */
export function refKeyOf(value: unknown): RefKey | undefined {
  if (
    typeof value !== 'object' || value === null || Array.isArray(value) ||
    value instanceof Date || value instanceof Uint8Array
  ) return undefined;
  for (const key of REF_KEYS) {
    if (
      Object.hasOwn(value, key) &&
      (value as Record<string, unknown>)[key] !== undefined
    ) return key;
  }
  return undefined;
}

/** The last segment of a reference's path — the column it ends on — or
 * undefined when `value` is not a reference with a string path. */
export function refColumnOf(value: unknown): string | undefined {
  const key = refKeyOf(value);
  if (key === undefined) return undefined;
  const path = (value as Record<string, unknown>)[key];
  return typeof path === 'string' ? path.split('.').at(-1) : undefined;
}
