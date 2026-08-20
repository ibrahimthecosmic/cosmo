// Naming helpers for code generation: DB spellings → idiomatic TS names.
// The original names always survive in the introspection cache / metadata
// mapping, so these only have to be deterministic, not reversible.

/** `user_accounts` / `user-accounts` / `userAccounts` → `UserAccounts`. */
export function pascalCase(name: string): string {
  return name
    .split(/[_\s-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

/** `user_accounts` → `userAccounts`. */
export function camelCase(name: string): string {
  const pascal = pascalCase(name);
  return pascal.length === 0
    ? pascal
    : pascal[0].toLowerCase() + pascal.slice(1);
}

/** Naive pluralizer for generated relation names — deterministic, not
 * clever. Names that already look plural (trailing `s` that isn't `ss`, the
 * norm for plural table names) pass through unchanged so `Users` never
 * becomes `Userses`. */
export function pluralize(name: string): string {
  if (/[^s]s$/.test(name)) return name;
  if (/(s|x|z|[cs]h)$/.test(name)) return `${name}es`;
  if (/[^aeiou]y$/.test(name)) return `${name.slice(0, -1)}ies`;
  return `${name}s`;
}

/** Model naming (specs/cli.md): PascalCase table, non-`public` schemas
 * prefixed to keep cross-schema homonyms distinct. */
export function modelName(schema: string, table: string): string {
  return schema === 'public'
    ? pascalCase(table)
    : pascalCase(schema) + pascalCase(table);
}
