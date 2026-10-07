// Migration-file parsing (specs/migrations.md "Files", "Statement
// execution"): the header directives, the SQL-aware statement splitter, and
// the checksum. Pure functions over the file text — no I/O, no driver — so
// the unit suite can pin every quoting form without Postgres.
//
// Every file goes through the splitter, transactional or not, so a failure
// always names the statement and the splitter is exercised by every
// migration a project ever writes.
import { createHash } from 'node:crypto';
import { withoutBom } from '../json.ts';

export interface Statement {
  /** The statement text, trimmed, without its terminating `;`. */
  text: string;
  /** 1-based line of the statement's first token (comments skipped). */
  line: number;
}

/** A parse problem in a migration file: reported with the line the offending
 * construct opened on, before any connection is made. */
export class SplitError extends Error {
  line: number;
  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

export interface Directives {
  noTransaction: boolean;
  /** `-- cosmo: squashes <first> .. <last>` (B216): the file stands for
   * the applied files from `first` to `last`, inclusive — names as the
   * ledger holds them, `.sql` and all. */
  squashes?: { first: string; last: string };
  /** `-- cosmo: lock-timeout <ms>` (B236): this file's `lock_timeout`, over
   * `migrations.lockTimeout`; `0` waits for a lock as long as it takes. */
  lockTimeout?: number;
}

const DIRECTIVE = /^--\s*cosmo:\s*(\S.*?)\s*$/;
const SQUASHES = /^squashes\s+(\S+)\s*\.\.\s*(\S+)$/;
const LOCK_TIMEOUT = /^lock-timeout\s+(\S+)$/;
const withSql = (name: string) => name.endsWith('.sql') ? name : `${name}.sql`;

/** Read the `-- cosmo: <name>` directives from the leading comment block —
 * the run of blank and `--` lines before the first statement. A directive
 * anywhere later, or an unknown one, is an error. */
export function parseDirectives(source: string): Directives {
  const lines = source.split('\n');
  const directives: Directives = { noTransaction: false };
  let index = 0;
  for (; index < lines.length; index++) {
    const line = lines[index].trim();
    if (line === '') continue;
    if (!line.startsWith('--')) break;
    const match = DIRECTIVE.exec(line);
    if (match === null) continue;
    const squashes = SQUASHES.exec(match[1]);
    if (squashes !== null) {
      const [first, last] = [withSql(squashes[1]), withSql(squashes[2])];
      if (first > last) {
        throw new SplitError(
          `\`-- cosmo: squashes\` names ${first} after ${last} — the range runs oldest to newest`,
          index + 1,
        );
      }
      directives.squashes = { first, last };
      continue;
    }
    const lock = LOCK_TIMEOUT.exec(match[1]);
    if (lock !== null) {
      if (!/^\d+$/.test(lock[1]) || !Number.isSafeInteger(Number(lock[1]))) {
        throw new SplitError(
          `\`-- cosmo: lock-timeout\` takes milliseconds, a whole number (0 waits as long as it takes), got ${
            lock[1]
          }`,
          index + 1,
        );
      }
      directives.lockTimeout = Number(lock[1]);
      continue;
    }
    if (match[1] !== 'no-transaction') {
      throw new SplitError(
        `unknown directive \`-- cosmo: ${match[1]}\` (the directives are ` +
          '`no-transaction`, `squashes <first> .. <last>` and `lock-timeout <ms>`)',
        index + 1,
      );
    }
    directives.noTransaction = true;
  }
  for (; index < lines.length; index++) {
    if (DIRECTIVE.test(lines[index].trim())) {
      throw new SplitError(
        'directives must appear in the leading comment block, before the ' +
          'first statement',
        index + 1,
      );
    }
  }
  return directives;
}

const isIdentChar = (c: string): boolean => /[A-Za-z0-9_]/.test(c);

/** Split `source` into statements on top-level `;`, honoring `'…'` (with
 * `''`), `E'…'` (backslash escapes), `"…"` identifiers, dollar-quoted bodies,
 * `--` comments and nested `/* … *\/` comments. Top level also means outside
 * parentheses (a multi-action rule's `(…; …)`) and outside a `BEGIN ATOMIC …
 * END` function body, where a nested `CASE … END` counts — psql's lexer
 * rules (B125). Keywords are words at token boundaries, never inside quotes
 * or comments. Empty statements are dropped; a psql meta-command line
 * (`\…`) and an unterminated construct are errors. */
export function splitStatements(source: string): Statement[] {
  const statements: Statement[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let start = 0; // index where the current statement's text begins
  let firstTokenLine = 0; // 0 = no token seen yet in this statement
  let lineStart = true; // only whitespace seen since the last newline
  let depth = 0; // open parentheses
  let atomic = 0; // open `BEGIN ATOMIC` / nested `CASE` blocks
  let previous = ''; // the statement's last keyword-shaped word

  const flush = (end: number): void => {
    if (firstTokenLine !== 0) {
      statements.push({
        text: source.slice(start, end).trim(),
        line: firstTokenLine,
      });
    }
    firstTokenLine = 0;
    depth = 0;
    atomic = 0;
    previous = '';
  };
  const token = (): void => {
    if (firstTokenLine === 0) {
      firstTokenLine = line;
      start = i;
    }
    lineStart = false;
  };
  const newline = (): void => {
    line++;
    lineStart = true;
  };

  while (i < n) {
    const c = source[i];
    const next = source[i + 1];

    if (c === '\n') {
      newline();
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    // Comments never count as tokens (a statement of only comments is
    // dropped) but their text stays inside a statement that has tokens.
    if (c === '-' && next === '-') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      const opened = line;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (source[i] === '\n') newline();
          i++;
        }
      }
      if (depth > 0) {
        throw new SplitError('unterminated block comment', opened);
      }
      lineStart = false;
      continue;
    }
    if (c === '\\' && lineStart) {
      // pg_dump's own pair since the August 2025 minors (13.22, 14.19,
      // 15.14, 16.10, 17.6, 18): psql-only guards with no SQL effect, so a
      // dump is a migration file as written (B216). Any other meta-command
      // is psql's, and refused.
      if (/^\\(?:un)?restrict(?:\s|$)/.test(source.slice(i, i + 12))) {
        while (i < n && source[i] !== '\n') i++;
        continue;
      }
      throw new SplitError(
        'psql meta-commands are not SQL (a line starting with `\\`)',
        line,
      );
    }
    if (c === ';' && depth === 0 && atomic === 0) {
      flush(i);
      i++;
      lineStart = false;
      continue;
    }

    token();

    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    else if (/[A-Za-z_]/.test(c) && (i === 0 || !isIdentChar(source[i - 1]))) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_$]/.test(source[end])) end++;
      const word = source.slice(i, end).toUpperCase();
      if (atomic > 0) {
        if (word === 'CASE') atomic++;
        else if (word === 'END') atomic--;
      } else if (word === 'ATOMIC' && previous === 'BEGIN') {
        atomic = 1;
      }
      previous = word;
      // A string prefix (`E'…'`) is read back by the quote branch.
      i = end;
      continue;
    }

    if (c === "'" || (c === '"')) {
      // `E'…'` (or `e'…'`) is a string with backslash escapes; a plain quote
      // escapes only by doubling. Double-quoted identifiers double as well.
      const escapes = c === "'" && i > 0 && /[eE]/.test(source[i - 1]) &&
        (i < 2 || !isIdentChar(source[i - 2]));
      const opened = line;
      i++;
      let closed = false;
      while (i < n) {
        const d = source[i];
        if (d === '\n') newline();
        if (escapes && d === '\\') {
          i += 2;
          continue;
        }
        if (d === c) {
          if (source[i + 1] === c) {
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new SplitError(
          c === "'"
            ? 'unterminated string literal'
            : 'unterminated quoted identifier',
          opened,
        );
      }
      continue;
    }
    if (c === '$' && (i === 0 || !isIdentChar(source[i - 1]))) {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(source.slice(i));
      if (tagMatch !== null) {
        const tag = tagMatch[0];
        const opened = line;
        i += tag.length;
        const close = source.indexOf(tag, i);
        if (close === -1) {
          throw new SplitError(
            `unterminated dollar-quoted string (${tag})`,
            opened,
          );
        }
        for (let j = i; j < close; j++) if (source[j] === '\n') newline();
        i = close + tag.length;
        continue;
      }
    }
    i++;
  }
  flush(n);
  return statements;
}

const TRANSACTION_CONTROL = new Set([
  'BEGIN',
  'START',
  'COMMIT',
  'ROLLBACK',
  'END',
  'ABORT',
]);

/** The statement's first keyword, upper-cased (`splitStatements` already
 * removed leading comments and whitespace). */
export function firstKeyword(text: string): string {
  const match = /^[A-Za-z_]+/.exec(stripLeadingComments(text));
  return match === null ? '' : match[0].toUpperCase();
}

function stripLeadingComments(text: string): string {
  let rest = text;
  while (true) {
    const trimmed = rest.trimStart();
    if (trimmed.startsWith('--')) {
      const eol = trimmed.indexOf('\n');
      rest = eol === -1 ? '' : trimmed.slice(eol + 1);
      continue;
    }
    if (trimmed.startsWith('/*')) {
      let depth = 0;
      let j = 0;
      do {
        if (trimmed.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (trimmed.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else j++;
      } while (depth > 0 && j < trimmed.length);
      rest = trimmed.slice(j);
      continue;
    }
    return trimmed;
  }
}

// Comments, string literals (plain, E'…', dollar-quoted), then a quoted
// identifier (group 2) or a bare word (group 3).
const TOKEN =
  /--[^\n]*|\/\*[\s\S]*?\*\/|[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$|"((?:[^"]|"")*)"|([A-Za-z_][A-Za-z0-9_$]*)/g;

/** The names a statement mentions, as Postgres folds them: a bare word
 * lower-cased, a `"…"` identifier as written. Comments and literals are
 * skipped; keywords come back too, since the caller only looks names up. */
export function identifiers(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(TOKEN)) {
    if (match[2] !== undefined) names.add(match[2].replaceAll('""', '"'));
    else if (match[3] !== undefined) names.add(match[3].toLowerCase());
  }
  return names;
}

/** Cosmo owns the transaction of a transactional file: BEGIN/COMMIT and
 * friends inside one are an error pointing at the opt-out. */
export function isTransactionControl(text: string): boolean {
  return TRANSACTION_CONTROL.has(firstKeyword(text));
}

/** `COPY … FROM STDIN` needs a data stream the runner does not provide. */
export function isCopyFromStdin(text: string): boolean {
  return /^\s*copy\b[\s\S]*\bfrom\s+stdin\b/i.test(stripLeadingComments(text));
}

/** sha256 hex over the text with `\r\n` normalized to `\n` and a leading
 * byte-order mark dropped, so neither git's autocrlf nor an editor's BOM
 * can flip an applied file's checksum (specs/migrations.md "Files", B348). */
export function checksum(source: string): string {
  return sha256(withoutBom(source).replaceAll('\r\n', '\n'));
}

/** The checksum a ledger row recorded before B348 holds for the same file
 * when it applied with a BOM: the text hashed with it — whether the file
 * still has the BOM or has since lost it. A row matching only this is the
 * same file, re-recorded under `checksum`. */
export function legacyChecksum(source: string): string {
  return sha256(`\ufeff${withoutBom(source).replaceAll('\r\n', '\n')}`);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
