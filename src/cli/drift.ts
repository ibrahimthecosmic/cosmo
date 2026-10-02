// What changed under an entry file since it was written: the lines `pull`
// and `generate` print when the database moved and the entry did not.
import type { PullCache } from './cache.ts';
/** The line `generate` refuses with, and `pull` warns with, when an entry
 * declares Custom a property the table now has a real column for (B214). */
export function customShadowLine(
  member: string,
  custom: 'app' | 'sql',
  table: { schema: string; table: string },
  column: string,
): string {
  return `cosmo: ${member} is declared ${
    custom === 'app' ? 'Custom' : 'CustomSql'
  }, but ${table.schema}.${table.table} has a column ${column} (added since?) — drop the ${
    custom === 'app' ? 'Custom' : 'CustomSql'
  } declaration and its ${
    custom === 'app' ? 'resolver' : 'expression'
  }, or rename the custom column`;
}

/** One interface of the entry file as written: its name, the `XBase`
 * names its heritage clause mentions, and its body's text. Pull does not
 * type-check the entry, so the text is all there is. */
interface EntryInterface {
  name: string;
  bases: string[];
  body: string;
}

function entryInterfaces(entryText: string): EntryInterface[] {
  const found: EntryInterface[] = [];
  for (
    const header of entryText.matchAll(
      /interface\s+(\w+)\s+extends\s+([^{]*)\{/g,
    )
  ) {
    const start = header.index + header[0].length;
    let depth = 1;
    let end = start;
    while (end < entryText.length && depth > 0) {
      if (entryText[end] === '{') depth++;
      if (entryText[end] === '}') depth--;
      end++;
    }
    found.push({
      name: header[1],
      bases: [...header[2].matchAll(/\b(\w+Base)\b/g)].map((base) => base[1]),
      body: entryText.slice(start, end - 1),
    });
  }
  return found;
}

/** The properties an interface body declares itself, with the tag each
 * one's type starts with. */
function declarations(body: string): { prop: string; tag: string }[] {
  return [
    ...body.matchAll(
      /(?:^|[;{\n])\s*(?:readonly\s+)?(['"]?)([A-Za-z_$][\w$]*)\1\??\s*:\s*([A-Za-z_$][\w$]*)?/g,
    ),
  ].map((declared) => ({ prop: declared[2], tag: declared[3] ?? '' }));
}

/** Every Custom / CustomSql property of an entry model whose table now has
 * a real column under that name, read from the entry's text:
 * `avatarUrl: Custom<string>` in an interface extending `UsersBase` (B214).
 * `generate`, which reads the types, refuses the same. */
export function customShadows(entryText: string, cache: PullCache): string[] {
  const lines: string[] = [];
  for (const entry of entryInterfaces(entryText)) {
    const model = entry.bases.map((base) => cache.models[base])
      .find((found) => found !== undefined);
    if (model === undefined) continue;
    for (const { prop, tag } of declarations(entry.body)) {
      if (tag !== 'Custom' && tag !== 'CustomSql') continue;
      const column = model.columns[prop];
      if (column === undefined) continue;
      lines.push(
        customShadowLine(
          `${entry.name}.${prop}`,
          tag === 'Custom' ? 'app' : 'sql',
          model,
          column.column,
        ),
      );
    }
  }
  return lines;
}

/** What the database lost since the previous pull (B219): tables and
 * columns gone, a likely rename beside each (one gone and one new in the
 * same place — the same schema for a table, the same table and type for a
 * column), and the entry members left naming them. Pull is the one step
 * that holds both caches; `generate` afterwards sees only the new one. */
export function vanished(
  previous: PullCache,
  next: PullCache,
  entryText: string | undefined,
): string[] {
  const lines: string[] = [];
  const entries = entryText === undefined ? [] : entryInterfaces(entryText);
  const at = (model: { schema: string; table: string }) =>
    `${model.schema}.${model.table}`;
  const nextByTable = new Map(
    Object.entries(next.models).map(([key, model]) => [at(model), key]),
  );
  const previousTables = new Set(Object.values(previous.models).map(at));
  const nextTables = new Set(nextByTable.keys());
  for (const [key, before] of Object.entries(previous.models)) {
    const nextKey = nextByTable.get(at(before));
    if (nextKey === undefined) {
      // A likely rename: the one table gone from this schema, and the one
      // new in it.
      const gone = Object.values(previous.models).filter((model) =>
        model.schema === before.schema && !nextTables.has(at(model))
      );
      const fresh = gone.length !== 1 ? [] : Object.values(next.models).filter(
        (model) =>
          model.schema === before.schema && !previousTables.has(at(model)),
      );
      const extending = entries.filter((entry) => entry.bases.includes(key))
        .map((entry) => entry.name);
      lines.push(
        `cosmo pull: ${
          at(before)
        } is gone since the last pull (dropped or renamed)${
          fresh.length === 1 ? `; ${at(fresh[0])} is new (renamed?)` : ''
        }${
          extending.length === 0
            ? ''
            : ` — the entry's ${extending.join(', ')} ${
              extending.length === 1 ? 'extends' : 'extend'
            } ${key}, which pull no longer emits`
        }`,
      );
      continue;
    }
    const after = next.models[nextKey];
    const columnsAfter = new Set(
      Object.values(after.columns).map((column) => column.column),
    );
    const columnsBefore = new Set(
      Object.values(before.columns).map((column) => column.column),
    );
    const added = Object.values(after.columns).filter((column) =>
      !columnsBefore.has(column.column)
    );
    const declaring = entries.filter((entry) => entry.bases.includes(nextKey));
    for (const [prop, column] of Object.entries(before.columns)) {
      if (columnsAfter.has(column.column)) continue;
      const same = added.filter((candidate) =>
        candidate.pgType === column.pgType
      );
      const dangling = declaring.filter((entry) =>
        declarations(entry.body).some((declared) => declared.prop === prop)
      ).map((entry) => `${entry.name}.${prop}`);
      lines.push(
        `cosmo pull: ${
          at(before)
        }.${column.column} is gone since the last pull (dropped or renamed)${
          same.length === 1
            ? `; ${at(after)}.${
              same[0].column
            } is new, of the same type (renamed?)`
            : ''
        }${
          dangling.length === 0
            ? ''
            : ` — the entry's ${dangling.join(', ')} now names no column`
        }`,
      );
    }
  }
  return lines;
}

/** A vector column added to a table the entry already models (B241): the
 * entry's stub for a new table hides it, but a column added later rides
 * every default read of the model from this pull on, ~6 KB a row at 1536
 * dimensions. One line each, naming the `Hidden` spelling; nothing when an
 * entry interface over the base declares the column itself already. */
export function newVectors(
  previous: PullCache,
  next: PullCache,
  entryText: string | undefined,
): string[] {
  const lines: string[] = [];
  const entries = entryText === undefined ? [] : entryInterfaces(entryText);
  for (const [key, after] of Object.entries(next.models)) {
    const before = previous.models[key];
    if (before === undefined) continue;
    const known = new Set(
      Object.values(before.columns).map((column) => column.column),
    );
    const declaring = entries.filter((entry) => entry.bases.includes(key));
    for (const [prop, column] of Object.entries(after.columns)) {
      if (column.decode !== 'vector' || known.has(column.column)) continue;
      const open = declaring.filter((entry) =>
        !declarations(entry.body).some((declared) => declared.prop === prop)
      );
      if (open.length === 0) continue;
      lines.push(
        `cosmo pull: ${after.schema}.${after.table}.${column.column} is a new ${column.pgType} column, and every default read of ${
          open.map((entry) => entry.name).join(', ')
        } now carries it — to read it only on \`select\`, declare ${prop}: Hidden<${key}['${prop}']> in the entry`,
      );
    }
  }
  return lines;
}

/** One relation's declaration as the base spells it, under another name:
 * the line that keeps an entry's old relation name after a pull renamed it
 * (B219). Undefined when the base text does not have it in the shape pull
 * writes. */
export function keepLine(
  baseText: string,
  base: string,
  prop: string,
  keep: string,
): string | undefined {
  const block = new RegExp(`export interface ${base} \\{([^}]*)\\}`).exec(
    baseText,
  );
  if (block === null) return undefined;
  const line = new RegExp(`\\n  ${prop}: ([^;]*);`).exec(block[1]);
  if (line === null) return undefined;
  const type = line[1].replace(/,\s*>/g, '>').replace(/\s+/g, ' ')
    .replace(/<\s/g, '<').replace(/\s>/g, '>');
  return `${keep}: ${type};`;
}

/** `keepLine` as the tail of pull's relation-rename warning: empty when the
 * base text does not have the line. */
export function keepClause(
  baseText: string,
  base: string,
  prop: string,
  keep: string,
): string {
  const line = keepLine(baseText, base, prop, keep);
  return line === undefined
    ? ''
    : `, or keep the old name with one line in the entry model: \`${line}\``;
}
