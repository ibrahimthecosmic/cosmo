// Value assertions shared by the runtime e2e suites (M3+; read_test.ts
// predates this module and keeps its local copies).
import { assert } from './util.ts';

export function show(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (typeof entry === 'bigint') return `${entry}n`;
    if (entry instanceof Uint8Array) return `bytes:${Array.from(entry)}`;
    return entry;
  });
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date &&
      a.getTime() === b.getTime();
  }
  if (typeof a === 'bigint' || typeof b === 'bigint') return a === b;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array &&
      a.length === b.length && a.every((byte, index) => byte === b[index]);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((entry, index) => sameValue(entry, b[index]));
  }
  if (
    typeof a === 'object' && typeof b === 'object' && a !== null && b !== null
  ) {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    return sameValue(aKeys, bKeys) &&
      aKeys.every((key) =>
        sameValue(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        )
      );
  }
  return Object.is(a, b);
}

export function assertSame(
  actual: unknown,
  expected: unknown,
  label: string,
): void {
  if (!sameValue(actual, expected)) {
    throw new Error(
      `${label}:\n  actual:   ${show(actual)}\n  expected: ${show(expected)}`,
    );
  }
}

export async function assertThrows(
  run: () => unknown | Promise<unknown>,
  fragment: string,
  label: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    const message = (error as Error).message;
    assert(
      message.includes(fragment),
      `${label}: expected error containing ${
        JSON.stringify(fragment)
      }, got: ${message}`,
    );
    return;
  }
  throw new Error(`${label}: expected an error, got none`);
}
