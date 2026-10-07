// Naming helpers for code generation: DB spellings → idiomatic TS names.
// The original names always survive in the introspection cache / metadata
// mapping, so these only have to be deterministic, not reversible.

import { lookup } from '../client/lookup.ts';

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
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

// Postgres identifiers are not TypeScript identifiers: `"2fa_enabled"`,
// `"order#"` and `"_"` are all legal columns, and the first two are legal
// table names too (backlog B51). Emitted code has to say them anyway, so
// property positions quote and type positions sanitize.
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A name in a property position — an interface member, a class field, an
 * object key. Bare when TypeScript would accept it, single-quoted (fmt's
 * quote style) otherwise; `''` is a legal property name, which is what a
 * column named `"_"` camelCases to. */
export function propertyName(name: string): string {
  return IDENTIFIER.test(name) ? name : stringLiteral(name);
}

/** Database text as a TS string literal (B152). A backslash is escaped
 * along with the quote, so a label ending in one can't undo the quote's
 * escape and close the literal early; line terminators (CR, LF,
 * U+2028/2029) and every other control character become `\u` escapes, so
 * the literal reads back as exactly the text Postgres holds. Single quotes
 * unless the text holds more of them than double quotes — `deno fmt`'s
 * preferSingle rule, so the emitted file is already formatted. */
export function stringLiteral(text: string): string {
  const singles = text.split("'").length;
  const quote = singles > text.split('"').length ? '"' : "'";
  const escaped = text.replaceAll(
    // deno-lint-ignore no-control-regex
    /[\\'"\u0000-\u001f\u007f\u2028\u2029]/g,
    (char) => {
      if (char === "'" || char === '"') {
        return char === quote ? `\\${char}` : char;
      }
      return char === '\\'
        ? '\\\\'
        : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    },
  );
  return `${quote}${escaped}${quote}`;
}

/** A name in a class-field position. The `propertyName` rule, with one
 * exception TypeScript enforces: a class may not declare a field called
 * `constructor`, and the computed form is the spelling it accepts. */
export function classFieldName(name: string): string {
  return name === 'constructor' ? `['${name}']` : propertyName(name);
}

/** A name in a type position — an interface, a type alias, a class. These
 * cannot be quoted, so every character TypeScript rejects becomes `_` and a
 * name that cannot *start* an identifier gains a leading one. */
export function typeName(name: string): string {
  const cleaned = name.replaceAll(/[^A-Za-z0-9_$]/g, '_');
  return /^[A-Za-z_$]/.test(cleaned) ? cleaned : `_${cleaned}`;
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
  return typeName(
    schema === 'public'
      ? pascalCase(table)
      : pascalCase(schema) + pascalCase(table),
  );
}

// English singularizer for the entry-file scaffold (specs/cli.md): base
// interfaces stay table-literal (`UsersBase`); the stub a user edits and the
// `Models` key are singular (`User extends UsersBase`, `user: ModelEntry`).
// A wrong guess is a stub the user renames once, so the rules stay small — a
// short irregular table, pass-throughs, then suffix rules on the last word.
const IRREGULAR: Record<string, string> = lookup({
  people: 'person',
  children: 'child',
  men: 'man',
  women: 'woman',
  teeth: 'tooth',
  feet: 'foot',
  geese: 'goose',
  mice: 'mouse',
  oxen: 'ox',
  dice: 'die',
  indices: 'index',
  matrices: 'matrix',
  vertices: 'vertex',
  appendices: 'appendix',
  criteria: 'criterion',
  phenomena: 'phenomenon',
  analyses: 'analysis',
  theses: 'thesis',
  hypotheses: 'hypothesis',
  diagnoses: 'diagnosis',
  crises: 'crisis',
  axes: 'axis',
  alumni: 'alumnus',
  cacti: 'cactus',
  fungi: 'fungus',
  nuclei: 'nucleus',
  stimuli: 'stimulus',
  syllabi: 'syllabus',
  radii: 'radius',
});
const UNCOUNTABLE = new Set([
  'news',
  'series',
  'species',
  'media',
  'data',
  'metadata',
  'analytics',
  'statistics',
  'physics',
  'mathematics',
  'economics',
  'logistics',
  'ethics',
  'politics',
  'genetics',
  'sms',
]);
/** Nouns whose singular keeps the trailing `ie` (`movies` → `movie`). */
const KEEPS_IE = new Set([
  'movies',
  'cookies',
  'calories',
  'zombies',
  'selfies',
  'pies',
  'ties',
  'lies',
  'rookies',
  'hoodies',
  'freebies',
  'goalies',
  'genies',
  'sorties',
  'prairies',
  'brownies',
  'birdies',
  'cuties',
  'foodies',
  'hippies',
  'junkies',
  'newbies',
  'oldies',
  'smoothies',
  'sweeties',
  'techies',
  'veggies',
]);
/** `-uses` nouns whose singular is `-use` (the rest are `-us`: statuses). */
const KEEPS_USE = new Set(['excuses', 'fuses', 'abuses', 'muses', 'ruses']);

function singularWord(lower: string): string {
  const irregular = IRREGULAR[lower];
  if (irregular !== undefined) return irregular;
  if (
    UNCOUNTABLE.has(lower) || /(ss|us|is)$/.test(lower) || !lower.endsWith('s')
  ) return lower;
  if (KEEPS_IE.has(lower)) return lower.slice(0, -1);
  if (/[^aeiou]ies$/.test(lower)) return `${lower.slice(0, -3)}y`;
  if (/zzes$/.test(lower)) return lower.slice(0, -3);
  if (/(ch|sh|ss|x)es$/.test(lower)) return lower.slice(0, -2);
  if (/[^aeiou]uses$/.test(lower) && !KEEPS_USE.has(lower)) {
    return lower.slice(0, -2);
  }
  if (/(l|ie|ea|oa)ves$/.test(lower) && lower !== 'valves') {
    return `${lower.slice(0, -3)}f`;
  }
  if (/(kni|wi)ves$/.test(lower)) return `${lower.slice(0, -3)}fe`;
  return lower.slice(0, -1);
}

/** `PageViews` → `PageView`, `Categories` → `Category`, `People` → `Person`,
 * `News` → `News`. Only the last PascalCase word changes; the original word's
 * casing (capitalized / all-caps / lower) is restored on the result. */
export function singularize(name: string): string {
  const words = name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g);
  if (words === null) return name;
  const last = words[words.length - 1];
  const singular = singularWord(last.toLowerCase());
  const cased = last === last.toUpperCase() && last.length > 1
    ? singular.toUpperCase()
    : last[0] === last[0].toUpperCase()
    ? singular[0].toUpperCase() + singular.slice(1)
    : singular;
  return words.slice(0, -1).join('') + cased;
}

/** Entry-file names for the scaffold, keyed by base model name: singularized,
 * falling back to the table-literal name when the singular is another model's
 * literal name (`post` + `posts`) or two models share a singular. */
export function entryNames(
  models: string[],
  /** Names the scaffold's own imports claim (`ModelEntry`, `View`,
   * `MaterializedView`): an entry interface that takes one of them writes a
   * file whose import conflicts with its own declaration. */
  reserved: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const literal = new Set(models);
  const singulars = models.map((name) => [name, singularize(name)] as const);
  const claims = new Map<string, number>();
  for (const [, singular] of singulars) {
    claims.set(singular, (claims.get(singular) ?? 0) + 1);
  }
  return new Map(
    singulars.map(([name, singular]) => {
      // `singularize` walks PascalCase words, so it drops a leading `_` a
      // sanitized model name needed — re-sanitize the result.
      let chosen = typeName(
        singular === name ||
          (!literal.has(singular) && claims.get(singular) === 1)
          ? singular
          : name,
      );
      while (reserved.has(chosen)) chosen = `${chosen}_`;
      return [name, chosen];
    }),
  );
}
