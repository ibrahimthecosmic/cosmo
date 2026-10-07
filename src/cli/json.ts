// JSON in the layout `deno fmt` keeps, for the two JSON files the CLI writes
// and consumers commit: the metadata artifact's data (`generate`) and the
// introspection cache (`pull`). A formatter pass over a project must leave
// both byte-identical — anything else is a diff on every run, and for the
// artifact a `generate --check` that can never pass (backlog B76/B77).
//
// The rules are dprint's JSON formatter's, which `deno fmt` runs, measured
// rather than configured: an object is kept one member per line; an array is
// kept on its member's line while that line, trailing comma included, fits
// in 80 columns, and is broken one element per line otherwise — each element
// then judged the same way on its own line. An object is never rendered
// inline, so an array holding one is always broken.

const WIDTH = 80;

/** `text` without a leading UTF-8 byte-order mark (B348): an encoding
 * marker, not content — PowerShell 5's `Set-Content -Encoding UTF8` and
 * older Notepad write one, and `JSON.parse` refuses it as an invisible
 * "Unexpected token". */
export function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** `text` as the bytes cosmo writes it (B346, B348): no byte-order mark, and
 * `\n` line endings — Git for Windows checks text out CRLF by default, and a
 * current artifact must not read as stale for it. The migration checksum
 * made the same choice (migrate/split.ts#checksum). */
export function asWritten(text: string): string {
  return withoutBom(text).replaceAll('\r\n', '\n');
}

/** `value` as JSON, newline-terminated. Members that are `undefined` are
 * dropped, as `JSON.stringify` drops them. */
export function renderJson(value: unknown): string {
  return `${render(value, '', 0, 0)}\n`;
}

/** `lead` is what precedes the value on its line, `tail` the comma after it
 * (0 or 1) — together they decide whether an array fits inline. */
function render(
  value: unknown,
  pad: string,
  lead: number,
  tail: number,
): string {
  const inner = `${pad}  `;
  if (Array.isArray(value)) {
    const inline = inlineArray(value);
    if (inline !== undefined && lead + inline.length + tail <= WIDTH) {
      return inline;
    }
    const lines = value.map((element, i) =>
      inner +
      render(element, inner, inner.length, i < value.length - 1 ? 1 : 0)
    );
    return `[\n${lines.join(',\n')}\n${pad}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value).filter(([, member]) =>
      member !== undefined
    );
    if (members.length === 0) return '{}';
    const lines = members.map(([key, member], i) => {
      const head = `${inner}${JSON.stringify(key)}: `;
      return head +
        render(member, inner, head.length, i < members.length - 1 ? 1 : 0);
    });
    return `{\n${lines.join(',\n')}\n${pad}}`;
  }
  return JSON.stringify(value);
}

/** The array on one line, or `undefined` when it holds an object (a
 * non-empty one is never inline, so neither is its array). */
function inlineArray(value: unknown[]): string | undefined {
  const parts: string[] = [];
  for (const element of value) {
    if (Array.isArray(element)) {
      const nested = inlineArray(element);
      if (nested === undefined) return undefined;
      parts.push(nested);
    } else if (typeof element === 'object' && element !== null) {
      return undefined;
    } else {
      parts.push(JSON.stringify(element));
    }
  }
  return `[${parts.join(', ')}]`;
}
