// specs/metadata.md "Schema verification": what the check expects of the
// database, and every difference it reports — over the unit fixture, with
// catalog rows hand-built in the shape the one statement returns. The e2e
// half (`tests/integration/verify_test.ts`) runs the statement itself.
import { test } from '../runtime.ts';
import { assert, assertEq, METADATA, SCHEMA, schemaFor } from './util.ts';
import type { CatalogColumn } from '../../src/client/verify.ts';
import {
  diff,
  enumDiff,
  enumsOf,
  expectationsOf,
  widens,
} from '../../src/client/verify.ts';
import { SchemaMismatchError } from '../../src/client/errors.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

/** Every column the fixture's artifact declares, as the catalog would
 * report it if the database matched exactly — the baseline each case below
 * takes one thing away from. */
function catalog(): CatalogColumn[] {
  return expectationsOf(SCHEMA).flatMap((expectation) =>
    expectation.columns.map((column) => ({
      schema: expectation.schema,
      table: expectation.table,
      column: column.column,
      // The wiring columns carry no type to compare; the catalog still has
      // one, and it is never read.
      type: column.pgType ?? 'text',
      nondeterministic: false,
    }))
  );
}

const messages = (rows: CatalogColumn[]) =>
  diff(expectationsOf(SCHEMA), rows).map((difference) => difference.message);

test('verify: a database that matches the artifact has no differences', () => {
  assertEq(messages(catalog()), [], 'in sync');
  // Extra relations and extra columns are not differences: the artifact is
  // a subset of the database by design — `pull` selects the tables it was
  // pointed at, and nothing says the schema holds nothing else.
  const extra = catalog();
  extra.push({
    schema: 'public',
    table: 'audit_log',
    column: 'id',
    type: 'integer',
    nondeterministic: false,
  });
  extra.push({
    schema: 'public',
    table: 'users',
    column: 'last_seen',
    type: 'timestamp with time zone',
    nondeterministic: false,
  });
  assertEq(messages(extra), [], 'a wider database');
});

test('verify: what the artifact declares, per relation', () => {
  const expectations = expectationsOf(SCHEMA);
  const keys = expectations.map((expectation) => expectation.key);
  assertEq(
    keys,
    [
      'public.users',
      'public.posts',
      'public.tags',
      'public.post_tags',
      'public.articles',
      // The shadow table follows its parent, and is its own relation.
      'public.article_i18n',
      'public.notes',
      'public.documents',
      'public.memos',
    ],
    'every relation, in artifact order',
  );
  const article = expectations.find((one) => one.key === 'public.articles')!;
  const shadow = expectations.find((one) => one.key === 'public.article_i18n')!;
  // `title` is translated (specs/i18n.md): declared on the parent model,
  // stored on the shadow table, and expected there.
  assertEq(
    article.columns.map((column) => column.column),
    ['id', 'slug'],
    "the parent's own columns",
  );
  assertEq(
    shadow.columns.map((column) => column.column),
    ['lang', 'article_id', 'title'],
    'the wiring columns, then the translated ones',
  );
  assertEq(shadow.model, 'article', "the shadow's model");
});

test('verify: a missing relation is one difference, not one per column', () => {
  const rows = catalog().filter((row) => row.table !== 'posts');
  assertEq(
    messages(rows),
    [
      'the database has no relation "public.posts" (the artifact declares model post on it)',
    ],
    'the dropped table',
  );
  const shadow = catalog().filter((row) => row.table !== 'article_i18n');
  assertEq(
    messages(shadow),
    [
      `the database has no relation "public.article_i18n" (the artifact declares model article's translations on it)`,
    ],
    'the dropped shadow table',
  );
});

test('verify: a missing column names the property that declares it', () => {
  const rows = catalog().filter((row) =>
    !(row.table === 'posts' && row.column === 'author_id')
  );
  const [difference, ...rest] = diff(expectationsOf(SCHEMA), rows);
  assertEq(rest, [], 'one difference');
  assertEq(difference.kind, 'column', 'the kind');
  assertEq(difference.model, 'post', 'the model');
  assertEq(difference.prop, 'authorId', 'the property');
  assertEq(difference.column, 'author_id', 'the database column');
  assertEq(difference.relation, 'public.posts', 'where it should be');
  assertEq(
    difference.message,
    'the database has no column "author_id" on public.posts (the artifact declares post.authorId)',
    'the message',
  );
});

test('verify: the i18n wiring columns are named for what they are', () => {
  const rows = catalog().filter((row) =>
    !(row.table === 'article_i18n' &&
      (row.column === 'lang' || row.column === 'article_id'))
  );
  const differences = diff(expectationsOf(SCHEMA), rows);
  assertEq(
    differences.map((difference) => difference.message),
    [
      `the database has no column "lang" on public.article_i18n (the artifact declares article's i18n lang column)`,
      `the database has no column "article_id" on public.article_i18n (the artifact declares article's i18n parent column)`,
    ],
    'both, named by their role',
  );
  // No property names them, so none is claimed.
  assertEq(differences[0].prop, undefined, 'no property');
});

test('verify: a column whose type moved', () => {
  const rows = catalog().map((row) =>
    row.table === 'users' && row.column === 'email'
      ? { ...row, type: 'character varying(255)' }
      : row
  );
  const [difference, ...rest] = diff(expectationsOf(SCHEMA), rows);
  assertEq(rest, [], 'one difference');
  assertEq(difference.kind, 'type', 'the kind');
  assertEq(difference.expected, 'text', 'what the artifact declares');
  assertEq(difference.actual, 'character varying(255)', 'what the DB has');
  assertEq(
    difference.message,
    'public.users.email is "character varying(255)" in the database, "text" in the artifact (user.email)',
    'the message',
  );
});

// specs/subscription-index.md "Canonical keys" (B106): a nondeterministic
// collation the artifact does not record keys the column as plain text.
test('verify: a nondeterministic collation the artifact does not record', () => {
  const rows = catalog().map((row) =>
    row.table === 'users' && row.column === 'email'
      ? { ...row, nondeterministic: true }
      : row
  );
  const differences = diff(expectationsOf(SCHEMA), rows);
  assertEq(
    differences.map(({ kind, prop, expected, actual }) => ({
      kind,
      prop,
      expected,
      actual,
    })),
    [{
      kind: 'collation',
      prop: 'email',
      expected: 'deterministic',
      actual: 'nondeterministic',
    }],
    'one collation difference',
  );
  assertEq(
    differences[0].message,
    'public.users.email has a nondeterministic collation in the database, which the artifact does not record (user.email) — re-run `cosmo pull` and `cosmo generate`',
    'message',
  );
  // The reverse only stops pinning the column: not drift.
  const recorded = schemaFor({
    ...METADATA,
    models: {
      ...METADATA.models,
      user: {
        ...METADATA.models.user,
        columns: {
          ...METADATA.models.user.columns,
          email: {
            ...METADATA.models.user.columns.email,
            nondeterministic: true,
          },
        },
      },
    },
  });
  assertEq(diff(expectationsOf(recorded), catalog()), [], 'artifact-only');
  assertEq(diff(expectationsOf(recorded), rows), [], 'both agree');
});

test('verify: a type qualified on one side only is the same type', () => {
  // `format_type()` qualifies a name the session's search_path does not
  // reach, so `pull` and the client can spell one type two ways.
  const rows = catalog().map((row) =>
    row.table === 'documents' && row.column === 'handle'
      ? { ...row, type: 'public.citext' }
      : row.table === 'documents' && row.column === 'path'
      ? { ...row, type: '"my schema".ltree' }
      : row
  );
  assertEq(messages(rows), [], 'qualified on the database side');
  const artifact = schemaFor(qualified(METADATA));
  assertEq(
    diff(expectationsOf(artifact), catalog()).map((one) => one.message),
    [],
    'qualified on the artifact side',
  );
  // The qualifier is the leading name only: a parameter list is untouched,
  // so a real change inside it is still reported.
  const widened = catalog().map((row) =>
    row.table === 'documents' && row.column === 'embedding'
      ? { ...row, type: 'public.vector(4)' }
      : row
  );
  assertEq(
    messages(widened),
    [
      'public.documents.embedding is "public.vector(4)" in the database, "vector(3)" in the artifact (document.embedding)',
    ],
    'a widened vector',
  );
});

/** The fixture with two of `document`'s types spelled schema-qualified. */
function qualified(metadata: CosmoMetadata): CosmoMetadata {
  const document = metadata.models.document;
  return {
    ...metadata,
    models: {
      ...metadata.models,
      document: {
        ...document,
        columns: {
          ...document.columns,
          handle: { ...document.columns.handle, pgType: 'public.citext' },
          path: { ...document.columns.path, pgType: '"my schema".ltree' },
        },
      },
    },
  };
}

test('verify: Custom columns are not expected in the database', () => {
  const schema = schemaFor(withCustom(METADATA), {
    memo: {
      resolvers: { wordCount: { resolve: (rows: unknown[]) => rows } },
      expressions: { excerpt: { sql: (sql: unknown) => sql } },
    },
  } as never);
  const memo = expectationsOf(schema).find((one) =>
    one.key === 'public.memos'
  )!;
  assert(
    !memo.columns.some((column) =>
      column.prop === 'wordCount' || column.prop === 'excerpt'
    ),
    'neither Custom column is expected',
  );
  // `generate` writes a Custom column with the property name as `column`
  // and an empty `pgType`, so a check that did not skip them would report
  // every one as missing.
  assertEq(diff(expectationsOf(schema), catalog()), [], 'no differences');
});

/** The fixture's `memo` model with an app-resolved and a SQL Custom column
 * (specs/custom-columns.md), as `generate` writes them. */
function withCustom(metadata: CosmoMetadata): CosmoMetadata {
  const memo = metadata.models.memo;
  return {
    ...metadata,
    models: {
      ...metadata.models,
      memo: {
        ...memo,
        columns: {
          ...memo.columns,
          wordCount: {
            column: 'wordCount',
            pgType: '',
            decode: 'number',
            nullable: false,
            auto: false,
            generated: false,
            custom: 'app',
          },
          excerpt: {
            column: 'excerpt',
            pgType: '',
            decode: 'string',
            nullable: false,
            auto: false,
            generated: false,
            custom: 'sql',
          },
        },
      },
    },
  };
}

test('verify: SchemaMismatchError lists the differences it carries', () => {
  const rows = catalog().filter((row) =>
    row.table !== 'posts' && !(row.table === 'users' && row.column === 'email')
  );
  const differences = diff(expectationsOf(SCHEMA), rows);
  const error = new SchemaMismatchError({ differences });
  assert(error instanceof SchemaMismatchError, 'the class');
  assertEq(error.name, 'SchemaMismatchError', 'the name');
  assertEq(error.differences.length, 2, 'both differences ride along');
  assertEq(
    error.message,
    'cosmo: the database does not match the metadata artifact (2 differences) — re-run `cosmo pull` + `cosmo generate`, or start this build against the schema it was generated from:\n' +
      '  - the database has no column "email" on public.users (the artifact declares user.email)\n' +
      '  - the database has no relation "public.posts" (the artifact declares model post on it)',
    'the message',
  );
  // One reads as one.
  assert(
    new SchemaMismatchError({ differences: differences.slice(0, 1) }).message
      .includes(
        '(1 difference)',
      ),
    'singular',
  );
});

test('verify: a settings-only mismatch names no regeneration (B168)', () => {
  const setting = {
    kind: 'setting' as const,
    model: '',
    relation: '',
    column: 'bytea_output',
    expected: 'hex',
    actual: 'escape',
    message: "the server's bytea_output is escape, and cosmo reads hex",
  };
  const error = new SchemaMismatchError({ differences: [setting] });
  assertEq(
    error.message,
    "cosmo: the database does not match the metadata artifact (1 difference) — a server setting differs from what cosmo needs; each line names the change:\n  - the server's bytea_output is escape, and cosmo reads hex",
    'settings only',
  );
  const column = diff(
    expectationsOf(SCHEMA),
    catalog().filter((row) =>
      !(row.table === 'users' && row.column === 'email')
    ),
  );
  assert(
    new SchemaMismatchError({ differences: [setting, ...column] }).message
      .includes(
        're-run `cosmo pull` + `cosmo generate`',
      ),
    'a schema difference beside it still sends to pull + generate',
  );
});

test('verify: a message lists ten differences and counts the rest', () => {
  // Everything gone: one difference per relation the artifact declares.
  const differences = diff(expectationsOf(SCHEMA), []);
  assertEq(differences.length, 9, 'one per relation');
  const error = new SchemaMismatchError({ differences });
  const lines = error.message.split('\n');
  assertEq(lines.length, 10, 'nine listed under the summary');
  const twenty = new SchemaMismatchError({
    differences: [...differences, ...differences],
  });
  const listed = twenty.message.split('\n');
  assertEq(listed.length, 12, 'ten listed, then the count');
  assertEq(
    listed[11],
    '  … and 8 more (every one is on `differences`)',
    'the tail',
  );
  assertEq(twenty.differences.length, 18, 'all of them ride along');
});

test('verify: enum labels and nullability (B215)', () => {
  const enums = enumsOf(SCHEMA);
  assertEq(
    enums.map((one) => [one.key, one.model, one.prop, one.members]),
    [['role', 'user', 'role', ['admin', 'member']]],
    'the enums a column decodes through',
  );
  const labels = (members: string[]) => [
    { schema: 'public', name: 'role', members },
  ];
  assertEq(enumDiff(enums, labels(['admin', 'member'])), [], 'in sync');
  assertEq(
    enumDiff(enums, labels(['member', 'admin'])),
    [],
    'order is not compared',
  );
  assertEq(enumDiff(enums, []), [], 'a missing type is the column’s to say');
  assertEq(
    enumDiff(enums, labels(['admin', 'member', 'owner'])).map((d) => d.message),
    [
      'enum public.role (user.role): the database has "owner", which the artifact lacks — re-run `cosmo pull` and `cosmo generate`',
    ],
    'a label added',
  );
  assertEq(
    enumDiff(enums, labels(['admin'])).map((d) => d.message),
    [
      'enum public.role (user.role): the artifact has "member", which the database lacks — re-run `cosmo pull` and `cosmo generate`',
    ],
    'a label dropped',
  );
  // An enum two columns decode through is compared once, named by the
  // first.
  const twice = {
    ...SCHEMA,
    models: {
      ...SCHEMA.models,
      admin: { ...SCHEMA.models.user, key: 'admin' },
    },
  };
  assertEq(
    enumsOf(twice).map((one) => [one.key, one.model]),
    [['role', 'user']],
    'shared',
  );
  const [renamed] = enumDiff(enums, labels(['admin', 'regular']));
  assertEq(
    [renamed.kind, renamed.expected, renamed.actual],
    ['enum', 'admin, member', 'admin, regular'],
    'a label renamed',
  );
  // Nullability: only the database allowing what the artifact says never
  // happens, and never on a view.
  const loosened = catalog().map((row) =>
    row.table === 'users' && row.column === 'role'
      ? { ...row, nullable: true }
      : row
  );
  assertEq(
    messages(loosened),
    [
      'public.users.role allows NULL in the database, but the artifact says it never is (user.role) — re-run `cosmo pull` and `cosmo generate`',
    ],
    'a dropped NOT NULL',
  );
  assertEq(
    messages(loosened.map((row) => ({ ...row, view: true }))),
    [],
    'a view column is always nullable in the catalog',
  );
  assertEq(
    messages(
      catalog().map((row) =>
        row.table === 'users' && row.column === 'name'
          ? { ...row, nullable: true }
          : row
      ),
    ),
    [],
    'a column the artifact already calls nullable',
  );
});

test('verify: a type modifier that only widens is no mismatch (B400)', () => {
  // [artifact, database, widens]
  const cases: [string, string, boolean][] = [
    ['character varying(20)', 'character varying(50)', true],
    ['character varying(20)', 'character varying', true],
    ['character varying(20)', 'text', true],
    ['character varying', 'text', true],
    ['text', 'character varying', true],
    ['character varying(50)', 'character varying(20)', false],
    ['text', 'character varying(20)', false],
    ['character varying', 'character varying(20)', false],
    ['bit varying(3)', 'bit varying(8)', true],
    ['bit varying(8)', 'bit varying(3)', false],
    ['bit varying(3)', 'character varying(3)', false],
    ['numeric(10,2)', 'numeric(12,2)', true],
    ['numeric(10,2)', 'numeric', true],
    ['numeric(10,2)', 'numeric(12,4)', true],
    ['numeric(10)', 'numeric(11,1)', true],
    ['numeric(10,2)', 'numeric(10,4)', false], // fewer integer digits
    ['numeric(12,2)', 'numeric(10,2)', false],
    ['numeric(10,4)', 'numeric(10,2)', false],
    ['numeric', 'numeric(10,2)', false],
    ['timestamp(3) without time zone', 'timestamp(6) without time zone', true],
    ['timestamp(3) without time zone', 'timestamp without time zone', true],
    ['timestamp without time zone', 'timestamp(3) without time zone', false],
    ['timestamp(3) without time zone', 'timestamp(6) with time zone', false],
    ['time(0) with time zone', 'time(2) with time zone', true],
    ['interval second(0)', 'interval second(3)', true],
    ['interval(3)', 'interval(1)', false],
    ['interval second(0)', 'interval minute to second(0)', false],
    // Fixed width pads: any change is one. So is any other typmod.
    ['character(3)', 'character(5)', false],
    ['bit(3)', 'bit(5)', false],
    ['vector(3)', 'vector(4)', false],
    ['integer', 'bigint', false],
    // Arrays element-wise, at the same depth.
    ['character varying(20)[]', 'text[]', true],
    ['character varying(20)[]', 'text', false],
  ];
  for (const [artifact, database, expected] of cases) {
    assertEq(widens(artifact, database), expected, `${artifact} → ${database}`);
  }
  // Through diff: a widening is no difference, a narrowing still one.
  const rows = (type: string) =>
    catalog().map((row) =>
      row.table === 'users' && row.column === 'email' ? { ...row, type } : row
    );
  const metadata = {
    ...METADATA,
    models: {
      ...METADATA.models,
      user: {
        ...METADATA.models.user,
        columns: {
          ...METADATA.models.user.columns,
          email: {
            ...METADATA.models.user.columns.email,
            pgType: 'character varying(20)',
          },
        },
      },
    },
  } as unknown as CosmoMetadata;
  const expectations = expectationsOf(schemaFor(metadata));
  assertEq(diff(expectations, rows('text')), [], 'widened to text');
  assertEq(
    diff(expectations, rows('character varying(10)')).map((d) => d.kind),
    ['type'],
    'narrowed',
  );
});
