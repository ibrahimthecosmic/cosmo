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

/** Every Custom / CustomSql property of an entry model whose table now has
 * a real column under that name, read from the entry's text — pull does
 * not type-check the entry, so this is the declaration as written:
 * `avatarUrl: Custom<string>` in an interface extending `UsersBase` (B214).
 * `generate`, which reads the types, refuses the same. */
export function customShadows(entryText: string, cache: PullCache): string[] {
  const lines: string[] = [];
  for (
    const header of entryText.matchAll(
      /interface\s+(\w+)\s+extends\s+([^{]*)\{/g,
    )
  ) {
    const model = [...header[2].matchAll(/\b(\w+Base)\b/g)]
      .map((base) => cache.models[base[1]])
      .find((found) => found !== undefined);
    if (model === undefined) continue;
    const start = header.index + header[0].length;
    let depth = 1;
    let end = start;
    while (end < entryText.length && depth > 0) {
      if (entryText[end] === '{') depth++;
      if (entryText[end] === '}') depth--;
      end++;
    }
    const body = entryText.slice(start, end - 1);
    for (
      const declared of body.matchAll(
        /(?:^|[;{\n])\s*(?:readonly\s+)?(['"]?)([A-Za-z_$][\w$]*)\1\??\s*:\s*(CustomSql|Custom)\s*</g,
      )
    ) {
      const column = model.columns[declared[2]];
      if (column === undefined) continue;
      lines.push(
        customShadowLine(
          `${header[1]}.${declared[2]}`,
          declared[3] === 'Custom' ? 'app' : 'sql',
          model,
          column.column,
        ),
      );
    }
  }
  return lines;
}
