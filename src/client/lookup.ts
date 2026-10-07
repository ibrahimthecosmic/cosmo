// Constant lookup tables keyed by a name from outside: a Postgres type, a
// table, a family read off the artifact, a CLI flag. A plain object literal
// answers `table['constructor']` with `Object.prototype.constructor`, so a
// table or type named after an inherited member crashed `pull` or emitted
// `ScalarList<undefined>` (B355). These have no prototype: a name the table
// does not hold reads `undefined`, whatever it is.

/** `entries` as a prototype-less lookup table. */
export function lookup<T>(entries: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, entries);
}
