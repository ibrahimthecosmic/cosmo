// A leaf module: `schema.ts#columnOf` and `context.ts` both use it, and
// context imports schema.
import type { Helper, Sql } from 'postgres';

/** `name` as one SQL identifier: double-quoted, inner quotes doubled. */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** A single identifier for a tagged template, quoted whole (B157). The
 * driver's `sql(name)` also splits on `.` — its spelling of
 * `schema.table` — so a table, column or alias with a dot in its name
 * (legal in Postgres, kept by pull's camelCase) became two identifiers.
 * Every name cosmo quotes is one identifier; a qualified name is two
 * `ident`s joined by a literal `.`. The driver's own `Identifier` is kept,
 * with its text replaced only when there is a dot to protect, so the
 * statement cache and the serializer see the shape they always have. */
export function ident(sql: Sql, name: string): Helper<string, []> {
  const helper = sql(name);
  if (name.includes('.')) {
    (helper as unknown as { value: string }).value = quoteIdent(name);
  }
  return helper;
}

/** The nearest known name to `given`, or undefined when nothing is close —
 * the did-you-mean of every closed key set on the query surface. Damerau-less
 * Levenshtein with an edit budget that grows with the name's length: a
 * one-character typo on a short key, two on a long one. Runs only on the
 * failure path, so its cost never reaches a good query. */
export function nearestName(
  given: string,
  known: Iterable<string>,
): string | undefined {
  const budget = given.length <= 4 ? 1 : 2;
  let best: string | undefined;
  let bestDistance = budget + 1;
  const lower = given.toLowerCase();
  for (const name of known) {
    const distance = name.toLowerCase() === lower
      ? 0
      : editDistance(lower, name.toLowerCase(), bestDistance);
    if (distance < bestDistance) {
      best = name;
      bestDistance = distance;
      if (distance === 0) break;
    }
  }
  return best;
}

/** Levenshtein distance, abandoned as soon as every cell of a row exceeds
 * `limit` — the caller only cares about near misses. */
function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const cell = Math.min(
        previous[j] + 1,
        row[j - 1] + 1,
        previous[j - 1] + cost,
      );
      row.push(cell);
      if (cell < best) best = cell;
    }
    if (best > limit) return limit + 1;
    previous = row;
  }
  return previous[b.length];
}
