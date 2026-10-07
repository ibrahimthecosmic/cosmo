// The JSON document `null` in a write payload (B360,
// specs/mutation-payloads.md). A bare `null` is SQL NULL, so it alone could
// never store the document `null`, which `isJsonNull` (B222) finds when
// another writer stored it. A registered symbol: two copies of cosmo in one
// process (a Node and a Deno resolution of the package) agree on it, and a
// path that missed it would refuse a symbol rather than write a document.

/** Writes the JSON document `null` into a json/jsonb column: `{ data: null }`
 * on a column whose shape admits `null`. A plain `null` is SQL NULL, and
 * only a `Nullable` column takes it. */
export const JsonNull: unique symbol = Symbol.for('cosmo.JsonNull');
