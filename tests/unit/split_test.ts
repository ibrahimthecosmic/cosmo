// Migration-file parsing unit suite (src/cli/migrate/split.ts,
// specs/migrations.md "Files" / "Statement execution"): every quoting form
// the splitter must respect, the directive rules, transaction-control and
// COPY detection, and the CRLF-normalized checksum. No Postgres.
import { createHash } from 'node:crypto';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  checksum,
  firstKeyword,
  identifiers,
  isCopyFromStdin,
  isTransactionControl,
  legacyChecksum,
  parseDirectives,
  SplitError,
  splitStatements,
} from '../../src/cli/migrate/split.ts';
import {
  type MigrationFile,
  planMigrations,
} from '../../src/cli/migrate/mod.ts';
import type { LedgerRow } from '../../src/cli/migrate/ledger.ts';

const texts = (source: string): string[] =>
  splitStatements(source).map((s) => s.text);

function assertSplitError(
  source: string,
  message: string,
  line: number,
  label: string,
): void {
  let caught: unknown;
  try {
    splitStatements(source);
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof SplitError, `${label}: expected a SplitError`);
  assertEq(caught.message, message, `${label}: message`);
  assertEq(caught.line, line, `${label}: line`);
}

test('splitStatements: top-level semicolons, trailing statement, empties', () => {
  assertEq(
    texts('create table a (id int);\ncreate table b (id int)'),
    ['create table a (id int)', 'create table b (id int)'],
    'two statements, last without `;`',
  );
  assertEq(texts(';;  ;\n'), [], 'empty statements are dropped');
  assertEq(
    texts('-- only a comment\n/* and a block */\n'),
    [],
    'comment-only input has no statements',
  );
  assertEq(
    texts('select 1; -- trailing comment\n-- another\n'),
    ['select 1'],
    'comments after the last `;` do not form a statement',
  );
  assertEq(
    texts('select 1 -- inline ; not a terminator\n, 2;'),
    ['select 1 -- inline ; not a terminator\n, 2'],
    'a `;` inside a line comment does not split; the comment stays in the text',
  );
});

test('splitStatements: quoting forms hide semicolons', () => {
  assertEq(
    texts(`insert into t values ('a;b', 'it''s;');`),
    [`insert into t values ('a;b', 'it''s;')`],
    "single quotes with `''` escape",
  );
  assertEq(
    texts(`insert into t values (E'a\\';b');`),
    [`insert into t values (E'a\\';b')`],
    'E-strings escape a quote with a backslash',
  );
  assertEq(
    texts(`select "we;ird" from "a""b;c";`),
    [`select "we;ird" from "a""b;c"`],
    'double-quoted identifiers with `""` escape',
  );
  assertEq(
    texts(`create function f() returns int as $$ select 1; $$ language sql;`),
    [`create function f() returns int as $$ select 1; $$ language sql`],
    'anonymous dollar quotes',
  );
  assertEq(
    texts(`do $fn$ begin perform 1; end $fn$; select 2;`),
    [`do $fn$ begin perform 1; end $fn$`, 'select 2'],
    'tagged dollar quotes',
  );
  assertEq(
    texts(`select $1; select a$b$ from t;`),
    ['select $1', 'select a$b$ from t'],
    'a positional `$1` and a `$` inside an identifier are not quotes',
  );
  assertEq(
    texts(`select 1 /* ; /* nested ; */ still ; */; select 2;`),
    ['select 1 /* ; /* nested ; */ still ; */', 'select 2'],
    'nested block comments',
  );
  assertEq(
    texts(`select 'e' 'x'; select e'y';`),
    [`select 'e' 'x'`, `select e'y'`],
    'lower-case e-string; a quote after a quoted literal is plain',
  );
});

test('splitStatements: line numbers', () => {
  const statements = splitStatements(
    `-- header\n\n/* block\n comment */\nselect 1;\n\nselect 'multi\nline';\n  select 3`,
  );
  assertEq(
    statements.map((s) => s.line),
    [5, 7, 9],
    'each statement is stamped with the line of its first token',
  );
  assertEq(
    splitStatements('select 1;\r\nselect 2;\r\n').map((s) => s.line),
    [1, 2],
    'CRLF input counts lines',
  );
  assertEq(
    splitStatements('do $$\n\n$$; select 1;').map((s) => s.line),
    [1, 3],
    'newlines inside a dollar body count',
  );
  assertEq(
    splitStatements('select E"x\n" -- odd but legal\n;select 1').map((s) =>
      s.line
    ),
    [1, 3],
    'newlines inside a quoted identifier count',
  );
});

test('splitStatements: errors name the opening line', () => {
  assertSplitError(
    "select 1;\nselect 'open",
    'unterminated string literal',
    2,
    'string',
  );
  assertSplitError(
    'select "open\n\n',
    'unterminated quoted identifier',
    1,
    'identifier',
  );
  assertSplitError(
    'select 1;\n\ndo $x$ never closed;',
    'unterminated dollar-quoted string ($x$)',
    3,
    'dollar',
  );
  assertSplitError(
    'select 1; /* open\n /* nested */',
    'unterminated block comment',
    1,
    'block comment',
  );
  assertSplitError(
    'select 1;\n\\connect other',
    'psql meta-commands are not SQL (a line starting with `\\`)',
    2,
    'meta-command',
  );
  assertEq(
    texts('select 1 \\ 2;'),
    ['select 1 \\ 2'],
    'a backslash that does not start a line is left to Postgres',
  );
});

test('parseDirectives: leading comment block only', () => {
  assertEq(parseDirectives('select 1;'), { noTransaction: false }, 'none');
  assertEq(
    parseDirectives('-- a note\n\n--   cosmo:no-transaction\nselect 1;'),
    { noTransaction: true },
    'blank lines and other comments may precede it; spacing is loose',
  );
  const attempt = (source: string): SplitError => {
    try {
      parseDirectives(source);
    } catch (error) {
      return error as SplitError;
    }
    throw new Error('expected a SplitError');
  };
  const unknown = attempt('-- cosmo: fast\nselect 1;');
  assertEq(
    unknown.message,
    'unknown directive `-- cosmo: fast` (the directives are `no-transaction`, `squashes <first> .. <last>`, `lock-timeout <ms>` and `statement-timeout <ms>`)',
    'unknown directive message',
  );
  assertEq(unknown.line, 1, 'unknown directive line');
  // B236: a file's own lock_timeout, in milliseconds.
  assertEq(
    parseDirectives('-- cosmo: lock-timeout 30000\nselect 1;'),
    { noTransaction: false, lockTimeout: 30000 },
    'lock-timeout',
  );
  assertEq(
    parseDirectives('-- cosmo: lock-timeout 0\nselect 1;').lockTimeout,
    0,
    'zero waits as long as it takes',
  );
  for (const bad of ['5s', '-1', '1.5', '99999999999999999999']) {
    assertEq(
      attempt(`-- cosmo: lock-timeout ${bad}\nselect 1;`).message,
      `\`-- cosmo: lock-timeout\` takes milliseconds, a whole number (0 waits as long as it takes), got ${bad}`,
      `refused ${bad}`,
    );
  }
  // B411: a file's own statement_timeout, beside it.
  assertEq(
    parseDirectives(
      '-- cosmo: statement-timeout 60000\n-- cosmo: lock-timeout 10\nselect 1;',
    ),
    { noTransaction: false, statementTimeout: 60000, lockTimeout: 10 },
    'statement-timeout',
  );
  assertEq(
    attempt('-- cosmo: statement-timeout 1m\nselect 1;').message,
    '`-- cosmo: statement-timeout` takes milliseconds, a whole number (0 runs as long as it takes), got 1m',
    'refused 1m',
  );
  const late = attempt('select 1;\n-- cosmo: no-transaction\nselect 2;');
  assertEq(
    late.message,
    'directives must appear in the leading comment block, before the first statement',
    'late directive message',
  );
  assertEq(late.line, 2, 'late directive line');
  const afterBlock = attempt('/* header */\n-- cosmo: no-transaction\n');
  assertEq(
    afterBlock.line,
    2,
    'a block comment ends the leading `--` block, so the directive is late',
  );
});

test('firstKeyword / isTransactionControl / isCopyFromStdin', () => {
  assertEq(firstKeyword('  Select 1'), 'SELECT', 'upper-cased first word');
  assertEq(
    firstKeyword('-- c\n/* b */ start transaction'),
    'START',
    'skips comments',
  );
  assertEq(firstKeyword('/* unterminated'), '', 'no keyword');
  assertEq(firstKeyword('-- only a comment'), '', 'comment without newline');
  assertEq(firstKeyword('42'), '', 'not a word');
  for (
    const text of [
      'BEGIN',
      'begin',
      'start transaction',
      'COMMIT',
      'rollback',
      'END',
      'abort',
    ]
  ) {
    assert(isTransactionControl(text), `${text} is transaction control`);
  }
  assert(!isTransactionControl('select 1'), 'select is not');
  assert(
    !isTransactionControl('create table beginnings (id int)'),
    'prefix only',
  );
  assert(
    isCopyFromStdin('COPY t (a, b) FROM STDIN WITH (FORMAT csv)'),
    'copy from stdin',
  );
  assert(
    isCopyFromStdin('-- load\ncopy t from stdin'),
    'with a leading comment',
  );
  assert(
    !isCopyFromStdin(`copy t from '/tmp/x.csv'`),
    'copy from a file is fine',
  );
  assert(!isCopyFromStdin('copy t to stdout'), 'copy to stdout is fine');
  assert(!isCopyFromStdin('select 1 from stdin_table'), 'not a copy');
});

test('checksum: sha256 hex, CRLF-normalized', () => {
  const lf = checksum('select 1;\nselect 2;\n');
  assert(/^[0-9a-f]{64}$/.test(lf), 'hex sha256');
  assertEq(checksum('select 1;\r\nselect 2;\r\n'), lf, 'CRLF hashes like LF');
  assert(checksum('select 1;\nselect 3;\n') !== lf, 'content changes the hash');
  // A leading BOM is an encoding marker, not content (B348).
  assertEq(checksum('\ufeffselect 1;\r\nselect 2;\r\n'), lf, 'BOM ignored');
  // What a row recorded before B348 holds for a file applied with its BOM:
  // the text hashed with it, whether the file kept the BOM or lost it.
  const legacy = createHash('sha256').update('\ufeffselect 1;\nselect 2;\n')
    .digest('hex');
  assertEq(legacyChecksum('\ufeffselect 1;\nselect 2;\n'), legacy, 'kept');
  assertEq(legacyChecksum('select 1;\r\nselect 2;\r\n'), legacy, 'lost');
});

test('planMigrations: a BOM-hashed row is applied as written, and a rename finds it (B356)', () => {
  const text = 'create table t (id int);\n';
  const file = (name: string): MigrationFile => ({
    name,
    path: name,
    checksum: checksum(text),
    legacyChecksum: legacyChecksum(text),
    noTransaction: false,
    statements: [],
  });
  const row = (name: string): LedgerRow => ({
    name,
    checksum: legacyChecksum(text),
    appliedAt: new Date(0),
    durationMs: 0,
    project: null,
  });
  const kept = planMigrations([file('1_a.sql')], [row('1_a.sql')]);
  assertEq(
    [kept.applied.length, kept.modified.length, kept.pending.length],
    [1, 0, 0],
    'applied, not modified',
  );
  // Nothing in the plan re-records it: the row stays the older cosmo's.
  assert(!('rechecked' in kept), 'no re-record step');
  const moved = planMigrations([file('2_a.sql')], [row('1_a.sql')]);
  assertEq(
    moved.renamed.map(({ file, row }) => [row.name, file.name]),
    [['1_a.sql', '2_a.sql']],
    'renamed by its legacy hash',
  );
  assertEq(moved.missing.length + moved.pending.length, 0, 'not missing');
});

test('splitStatements: parentheses and BEGIN ATOMIC bodies hold their `;` (B125)', () => {
  assertEq(
    texts(
      'create rule r as on insert to a do also (insert into b values (1); insert into c values (2));\nselect 5;',
    ),
    [
      'create rule r as on insert to a do also (insert into b values (1); insert into c values (2))',
      'select 5',
    ],
    'a multi-action rule splits only after its closing parenthesis',
  );
  assertEq(
    texts(
      'create function one() returns int language sql\nbegin atomic\n  select 1;\nend;\nselect 2;',
    ),
    [
      'create function one() returns int language sql\nbegin atomic\n  select 1;\nend',
      'select 2',
    ],
    'a SQL-standard function body is one statement',
  );
  assertEq(
    texts(
      'create function f(x int) returns int language sql BEGIN /* c */ ATOMIC ' +
        'select case when x > 0 then 1 else case x when 0 then 2 end end; select 3; END; select 4',
    ),
    [
      'create function f(x int) returns int language sql BEGIN /* c */ ATOMIC ' +
      'select case when x > 0 then 1 else case x when 0 then 2 end end; select 3; END',
      'select 4',
    ],
    'nested CASE … END blocks count; the keywords match in any case, across comments',
  );
  assertEq(
    texts(
      `select 'begin atomic; (' ; select "end" from t; select $$ ( $$; begin; select 1; commit`,
    ),
    [
      "select 'begin atomic; ('",
      'select "end" from t',
      'select $$ ( $$',
      'begin',
      'select 1',
      'commit',
    ],
    'keywords and parentheses inside quotes do not count; a bare BEGIN is not ATOMIC',
  );
  assertEq(
    texts('select 1 as xbegin; select atomic from t;'),
    ['select 1 as xbegin', 'select atomic from t'],
    'a word containing BEGIN is not BEGIN, and ATOMIC alone opens nothing',
  );
  assertEq(
    texts('select (1; select 2'),
    ['select (1; select 2'],
    'an unbalanced parenthesis runs to the end; Postgres reports it',
  );
});

test('identifiers: bare words folded, quoted ones as written, literals and comments skipped', () => {
  const names = identifiers(
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS Accounts_Email_Key
       ON "Odd ""Name""" (email) -- skipped_comment
     /* skipped_block */ WHERE note <> 'skipped_string'
       AND e'skipped\\'escape' IS NOT NULL
       AND $tag$ skipped_dollar $tag$ = $$ skipped_plain $$ AND x = $1`,
  );
  for (
    const name of ['accounts_email_key', 'Odd "Name"', 'email', 'note', 'x']
  ) {
    assert(names.has(name), `has ${name}`);
  }
  for (
    const name of [
      'skipped_comment',
      'skipped_block',
      'skipped_string',
      'skipped',
      'escape',
      'skipped_dollar',
      'skipped_plain',
      'tag',
    ]
  ) {
    assert(!names.has(name), `skips ${name}`);
  }
});

test('splitStatements: non-ASCII dollar tags, string continuations (B410)', () => {
  // A tag follows identifier rules: any byte from 0x80 up is a letter.
  assertEq(
    texts(
      "create function f3() returns text language plpgsql as $é$ begin return 'x;y'; end $é$;\nselect 2;",
    ),
    [
      "create function f3() returns text language plpgsql as $é$ begin return 'x;y'; end $é$",
      'select 2',
    ],
    'a non-ASCII tag holds its body whole',
  );
  assertEq(
    texts('select $tâg$a;b$tâg$, $日本$c;d$日本$;'),
    ['select $tâg$a;b$tâg$, $日本$c;d$日本$'],
    'non-ASCII inside and as the whole tag',
  );
  // A `$` after a non-ASCII letter is part of the identifier, no tag.
  assertEq(texts('select é$x; select 1;'), ['select é$x', 'select 1'], 'é$');
  // An E string continued across a newline keeps its escapes.
  assertEq(
    texts("select E'x'\n'\\';y';\nselect 2;"),
    ["select E'x'\n'\\';y'", 'select 2'],
    'an E continuation keeps backslash escapes',
  );
  assertEq(
    texts("select E'x' -- c\n  -- more\n '\\';y';"),
    ["select E'x' -- c\n  -- more\n '\\';y'"],
    'comments between the segments',
  );
  // On one line it is no continuation: the second literal is plain, and
  // its backslash escapes nothing.
  assertEq(
    texts("select E'x' 'a\\';\nselect 3;"),
    ["select E'x' 'a\\'", 'select 3'],
    'no newline, no continuation',
  );
  assertEq(
    splitStatements("select E'a'\n\n'b';\nselect 2;").map((s) => s.line),
    [1, 4],
    'lines past a continuation',
  );
  assertEq(
    [...identifiers('select Größe, É from t')].sort(),
    ['from', 'größe', 'select', 't', 'É'].sort(),
    'only ASCII letters fold',
  );
});

test("split: pg_dump's \\restrict pair is skipped (B216)", () => {
  const dump = [
    '--',
    '-- PostgreSQL database dump',
    '--',
    '',
    '\\restrict Fg8XKm3tgcmOM3ncFKv4Wan',
    '',
    "SELECT pg_catalog.set_config('search_path', '', false);",
    'CREATE TABLE public.t (id integer);',
    '',
    '\\unrestrict Fg8XKm3tgcmOM3ncFKv4Wan',
  ].join('\n');
  const statements = splitStatements(dump);
  assertEq(
    statements.map((statement) => statement.text),
    [
      "SELECT pg_catalog.set_config('search_path', '', false)",
      'CREATE TABLE public.t (id integer)',
    ],
    'the guards are not statements',
  );
  assertEq(statements[1].line, 8, 'lines still count');
  // Only that pair: another meta-command, or a lookalike, is psql's.
  assertSplitError(
    'select 1;\n\\restricted x',
    'psql meta-commands are not SQL (a line starting with `\\`)',
    2,
    'a lookalike',
  );
});

test('split: the squashes directive (B216)', () => {
  assertEq(
    parseDirectives(
      '-- cosmo: squashes 20260101000000_a .. 20260101000200_c.sql\nselect 1;',
    ),
    {
      noTransaction: false,
      squashes: {
        first: '20260101000000_a.sql',
        last: '20260101000200_c.sql',
      },
    },
    'both ends, .sql optional',
  );
  let message = '';
  try {
    parseDirectives('-- cosmo: squashes 2026_b.sql .. 2026_a.sql\nselect 1;');
  } catch (error) {
    message = (error as Error).message;
  }
  assertEq(
    message,
    '`-- cosmo: squashes` names 2026_b.sql after 2026_a.sql — the range runs oldest to newest',
    'a backwards range',
  );
});
