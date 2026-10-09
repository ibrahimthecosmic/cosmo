// specs/errors.md: mapping driver errors to cosmo's classes over the unit
// fixture — every class, every field-resolution branch, and the
// pass-through rule for everything else. Errors are hand-built in the
// driver's shape (`name: 'PostgresError'` + the server's fields).
import { test } from '../runtime.ts';
import { assert, assertEq, METADATA, SCHEMA, schemaFor, sql } from './util.ts';
import {
  article,
  CheckViolationError,
  ConcurrencyError,
  CosmoError,
  DatabaseError,
  DataError,
  ExclusionViolationError,
  ForeignKeyError,
  keyColumns,
  LockTimeoutError,
  mapError,
  NotFoundError,
  NotNullViolationError,
  QueryCancelledError,
  QueryTimeoutError,
  rawSourceError,
  ReadOnlyError,
  SchemaDriftError,
  serverText,
  TransactionAbortedError,
  UniqueViolationError,
  ValidationError,
  VersionConflictError,
  ViewNotPopulatedError,
} from '../../src/client/errors.ts';
import { describe } from '../../src/client/cache.ts';
import { createClient } from '../../src/client/mod.ts';
import { queryPromise } from '../../src/client/query-promise.ts';
import { appendCaller } from '../../src/client/execute.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

function pg(fields: Record<string, unknown>): Error {
  const error = new Error(String(fields.message ?? 'pg failure'));
  Object.assign(error, { name: 'PostgresError' }, fields);
  return error;
}

const map = (fields: Record<string, unknown>) => mapError(SCHEMA, pg(fields));

test('errors: non-Postgres errors and unlisted codes pass through', () => {
  const plain = new Error('x');
  assert(mapError(SCHEMA, plain) === plain, 'plain Error');
  assert(mapError(SCHEMA, null) === null, 'null');
  assert(mapError(SCHEMA, 'boom') === 'boom', 'string');
  const noCode = pg({ code: undefined });
  assert(mapError(SCHEMA, noCode) === noCode, 'PostgresError without code');
  // 42703/42P01 are mapped (see below), but only when the server's message
  // is in the shape those two codes are documented to take.
  const other = pg({ code: '42703', table_name: 'users' });
  assert(
    mapError(SCHEMA, other) === other,
    'an unreadable 42703 passes through',
  );
  const noRelation = pg({ code: '42P01', message: 'something else entirely' });
  assert(
    mapError(SCHEMA, noRelation) === noRelation,
    'an unreadable 42P01 passes through',
  );
  const named = Object.assign(new Error('x'), { code: '23505' });
  assert(mapError(SCHEMA, named) === named, 'a non-PostgresError with a code');
});

test('errors: a $raw source missing a column the query reads (B183)', () => {
  const missing = pg({
    code: '42703',
    message: 'column t0.Odd name does not exist',
  });
  const error = rawSourceError('post', 't0', missing);
  assert(error instanceof CosmoError, 'a CosmoError');
  assert(!(error instanceof SchemaDriftError), 'not drift');
  assertEq(
    error!.message,
    'cosmo: post.$raw: the source yields no column "Odd name", which the query reads — select it (or select *), or narrow the query with select; if the table itself lost the column, that is drift ($verify() tells)',
    'message',
  );
  assert(error!.cause === missing, 'the driver error is the cause');
  // Inside the source, or on another alias: drift's to map.
  const inside = pg({ code: '42703', message: 'column "meta" does not exist' });
  assertEq(rawSourceError('post', 't0', inside), undefined, 'inside');
  const other = pg({ code: '42703', message: 'column t1.x does not exist' });
  assertEq(rawSourceError('post', 't0', other), undefined, 'another alias');
  const tail = pg({ code: '42703', message: 'column t0.x is odd' });
  assertEq(rawSourceError('post', 't0', tail), undefined, 'another message');
  assertEq(
    rawSourceError('post', 't0', pg({ code: '23505' })),
    undefined,
    'another code',
  );
  assertEq(rawSourceError('post', 't0', null), undefined, 'null');
});

test('errors: keyColumns parses the server detail line', () => {
  assertEq(keyColumns(undefined), undefined, 'no detail');
  assertEq(keyColumns('Some other detail'), undefined, 'not a Key line');
  assertEq(
    keyColumns('Key (email)=(a@b) already exists.'),
    ['email'],
    'one column',
  );
  assertEq(
    keyColumns('Key (author_id, title)=(1, x) already exists.'),
    ['author_id', 'title'],
    'two columns',
  );
  assertEq(
    keyColumns('Key ("Weird ""Col""", plain)=(1, 2) already exists.'),
    ['Weird "Col"', 'plain'],
    'quoted identifiers unquote',
  );
});

test('errors: unique violation resolves model, props, group, primary key', () => {
  const single = map({
    code: '23505',
    message: 'duplicate key value violates unique constraint "users_email_key"',
    detail: 'Key (email)=(a@b) already exists.',
    schema_name: 'public',
    table_name: 'users',
    constraint_name: 'users_email_key',
  }) as UniqueViolationError;
  assert(single instanceof UniqueViolationError, 'class');
  assert(single instanceof DatabaseError, 'DatabaseError');
  assert(single instanceof CosmoError, 'CosmoError');
  assertEq(single.name, 'UniqueViolationError', 'name');
  assertEq(single.code, '23505', 'code');
  assertEq(single.model, 'user', 'model');
  assertEq(single.schema, 'public', 'schema');
  assertEq(single.table, 'users', 'table');
  assertEq(single.constraint, 'users_email_key', 'constraint');
  assertEq(single.columns, ['email'], 'columns');
  assertEq(single.props, ['email'], 'props');
  assertEq(single.group, 'email', 'group');
  assertEq(single.primaryKey, false, 'not the pk');
  assert(single.cause?.name === 'PostgresError', 'cause is the driver error');
  assertEq(
    single.message,
    'cosmo: user.email must be unique (constraint users_email_key)',
    'message',
  );

  // Compound primary key, schema omitted (defaults to public), no declared
  // unique group.
  const pk = map({
    code: '23505',
    detail: 'Key (post_id, tag_id)=(1, 2) already exists.',
    table_name: 'post_tags',
    constraint_name: 'post_tags_pkey',
  }) as UniqueViolationError;
  assertEq(pk.model, 'postTag', 'model via default schema');
  assertEq(pk.props, ['postId', 'tagId'], 'props');
  assertEq(pk.group, undefined, 'no group');
  assertEq(pk.primaryKey, true, 'primary key');
  assertEq(
    pk.message,
    'cosmo: postTag.postId, postTag.tagId must be unique together (constraint post_tags_pkey)',
    'together',
  );

  // Table outside the models: columns known, props empty, table label.
  const foreign = map({
    code: '23505',
    detail: 'Key (code)=(x) already exists.',
    table_name: 'audit_log',
    constraint_name: 'audit_log_code_key',
  }) as UniqueViolationError;
  assertEq(foreign.model, undefined, 'no model');
  assertEq(foreign.columns, ['code'], 'columns');
  assertEq(foreign.props, [], 'props');
  assertEq(foreign.group, undefined, 'group');
  assertEq(foreign.primaryKey, false, 'pk');
  assertEq(
    foreign.message,
    'cosmo: audit_log.code must be unique (constraint audit_log_code_key)',
    'table label',
  );

  // No detail (non-English server), no table, no constraint name.
  const bare = map({ code: '23505', message: 'dup' }) as UniqueViolationError;
  assertEq(bare.columns, [], 'columns');
  assertEq(bare.model, undefined, 'model');
  assertEq(
    bare.message,
    'cosmo: unique constraint "?" violated on the database',
    'fallback message',
  );

  // A column the model does not declare drops from props, never from
  // columns; the unique group then cannot match.
  const undeclared = map({
    code: '23505',
    detail: 'Key (email, legacy)=(a, b) already exists.',
    table_name: 'users',
    constraint_name: 'users_email_legacy_key',
  }) as UniqueViolationError;
  assertEq(undeclared.columns, ['email', 'legacy'], 'columns');
  assertEq(undeclared.props, ['email'], 'props');
  assertEq(undeclared.group, undefined, 'group mismatch by length');
});

test('errors: unique violation on an i18n shadow table resolves the model', () => {
  const shadow = map({
    code: '23505',
    detail: 'Key (article_id, lang)=(1, en) already exists.',
    table_name: 'article_i18n',
    constraint_name: 'article_i18n_pkey',
  }) as UniqueViolationError;
  assertEq(shadow.model, 'article', 'parent model');
  assertEq(shadow.columns, ['article_id', 'lang'], 'shadow columns');
  assertEq(shadow.props, [], 'no props for the wiring columns');
  assertEq(
    shadow.message,
    'cosmo: article.article_id, article.lang must be unique together (constraint article_i18n_pkey)',
    'falls back to column names under the model label',
  );
});

test('errors: foreign key violations in both directions', () => {
  const missing = map({
    code: '23503',
    detail: 'Key (author_id)=(9) is not present in table "users".',
    table_name: 'posts',
    constraint_name: 'posts_author_id_fkey',
  }) as ForeignKeyError;
  assert(missing instanceof ForeignKeyError, 'class');
  assertEq(missing.kind, 'missing', 'kind');
  assertEq(missing.model, 'post', 'child model');
  assertEq(missing.props, ['authorId'], 'props');
  assertEq(missing.relation, 'author', 'belongsTo relation');
  assertEq(
    missing.message,
    'cosmo: post.authorId references a user row that does not exist (constraint posts_author_id_fkey)',
    'message names the target',
  );

  const referenced = map({
    code: '23503',
    detail: 'Key (id)=(1) is still referenced from table "posts".',
    table_name: 'posts',
    constraint_name: 'posts_author_id_fkey',
  }) as ForeignKeyError;
  assertEq(referenced.kind, 'referenced', 'kind');
  assertEq(referenced.columns, ['id'], 'the detail names the parent column');
  assertEq(referenced.props, [], 'parent columns are not child props');
  assertEq(referenced.relation, 'author', 'the one belongsTo onto users.id');
  assertEq(
    referenced.message,
    'cosmo: the row is still referenced by post.author (constraint posts_author_id_fkey)',
    'message',
  );
  // Ambiguous or unresolvable parent columns: no relation, label only.
  const ambiguous = map({
    code: '23503',
    detail: 'Key (id)=(1) is still referenced from table "post_tags".',
    table_name: 'post_tags',
    constraint_name: 'post_tags_post_id_fkey',
  }) as ForeignKeyError;
  assertEq(ambiguous.relation, undefined, 'postTag declares no belongsTo');
  assertEq(
    ambiguous.message,
    'cosmo: the row is still referenced by postTag (constraint post_tags_post_id_fkey)',
    'label-only',
  );
  const twoTargets = map({
    code: '23503',
    detail: 'Key (id)=(1) is still referenced from table "notes".',
    table_name: 'notes',
  }) as ForeignKeyError;
  // note.subject is a belongsTo onto user.id; the polymorphic arm is one
  // relation, so it resolves.
  assertEq(twoTargets.relation, 'subject', 'single candidate');
  const unknownParentColumn = map({
    code: '23503',
    detail: 'Key (uuid)=(1) is still referenced from table "posts".',
    table_name: 'posts',
  }) as ForeignKeyError;
  assertEq(unknownParentColumn.relation, undefined, 'no target owns uuid');
  // Missing parent, every column resolved, but no belongsTo spans them.
  const noMatch = map({
    code: '23503',
    detail: 'Key (id)=(1) is not present in table "legacy".',
    table_name: 'posts',
  }) as ForeignKeyError;
  assertEq(noMatch.props, ['id'], 'resolved');
  assertEq(noMatch.relation, undefined, 'author is over authorId, not id');

  // No detail: kind defaults to missing, no relation, model label only.
  const bare = map({
    code: '23503',
    table_name: 'posts',
    constraint_name: 'posts_author_id_fkey',
  }) as ForeignKeyError;
  assertEq(bare.kind, 'missing', 'default kind');
  assertEq(bare.relation, undefined, 'relation');
  assertEq(
    bare.message,
    'cosmo: post references a row that does not exist (constraint posts_author_id_fkey)',
    'label-only message',
  );

  // A resolvable column set with no belongsTo over it (through join
  // table's near column).
  const noRelation = map({
    code: '23503',
    detail: 'Key (post_id)=(1) is not present in table "posts".',
    table_name: 'post_tags',
  }) as ForeignKeyError;
  assertEq(noRelation.relation, undefined, 'no relation');
  assertEq(
    noRelation.message,
    'cosmo: postTag.postId references a row that does not exist (constraint ?)',
    'generic row',
  );
});

test('errors: not-null, check, exclusion, concurrency, data', () => {
  const notNull = map({
    code: '23502',
    column_name: 'name',
    table_name: 'users',
  }) as NotNullViolationError;
  assert(notNull instanceof NotNullViolationError, 'class');
  assertEq(notNull.column, 'name', 'column');
  assertEq(notNull.prop, 'name', 'prop');
  assertEq(notNull.message, 'cosmo: user.name must not be null', 'message');
  const unresolved = map({
    code: '23502',
    column_name: 'legacy',
    table_name: 'users',
  }) as NotNullViolationError;
  assertEq(unresolved.prop, undefined, 'undeclared column');
  assertEq(unresolved.message, 'cosmo: user.legacy must not be null', 'msg');
  const noColumn = map({ code: '23502' }) as NotNullViolationError;
  assertEq(noColumn.column, undefined, 'column');
  assertEq(noColumn.prop, undefined, 'prop');
  assertEq(noColumn.message, 'cosmo: the database must not be null', 'msg');
  const noModel = map({
    code: '23502',
    column_name: 'code',
    table_name: 'audit_log',
  }) as NotNullViolationError;
  assertEq(noModel.prop, undefined, 'no model, no prop');

  const check = map({
    code: '23514',
    table_name: 'users',
    constraint_name: 'users_age_check',
  });
  assert(check instanceof CheckViolationError, 'check class');
  assertEq(
    (check as Error).message,
    'cosmo: check constraint "users_age_check" violated on user',
    'check message',
  );
  const checkBare = map({ code: '23514' }) as Error;
  assertEq(
    checkBare.message,
    'cosmo: the database: pg failure (SQLSTATE 23514)',
    'check without names',
  );

  const exclusion = map({
    code: '23P01',
    table_name: 'posts',
    constraint_name: 'no_overlap',
  });
  assert(exclusion instanceof ExclusionViolationError, 'exclusion class');
  assertEq(
    (exclusion as Error).message,
    'cosmo: exclusion constraint "no_overlap" violated on post',
    'exclusion message',
  );
  const exclusionBare = map({ code: '23P01' }) as Error;
  assertEq(
    exclusionBare.message,
    'cosmo: the database: pg failure (SQLSTATE 23P01)',
    'exclusion without names',
  );

  const serialization = map({ code: '40001' }) as ConcurrencyError;
  assert(serialization instanceof ConcurrencyError, 'class');
  assertEq(serialization.retryable, true, 'retryable');
  assertEq(serialization.code, '40001', 'code');
  assert(
    serialization.message.includes('serialization failure'),
    'serialization wording',
  );
  const deadlock = map({ code: '40P01' }) as ConcurrencyError;
  assert(deadlock.message.includes('deadlock detected'), 'deadlock wording');

  const data = map({
    code: '22001',
    message: 'value too long for type character varying(120)',
  }) as DataError;
  assert(data instanceof DataError, 'class');
  assertEq(
    data.message,
    'cosmo: invalid data for Postgres — value too long for type character varying(120) (SQLSTATE 22001)',
    'data message',
  );

  // B150: a create on a read-only server said `cannot execute SELECT`.
  const readOnly = map({
    code: '25006',
    message: 'cannot execute SELECT in a read-only transaction',
  }) as ReadOnlyError;
  assert(readOnly instanceof ReadOnlyError, 'read-only class');
  assert(readOnly instanceof DatabaseError, 'a DatabaseError');
  assertEq(readOnly.name, 'ReadOnlyError', 'name');
  assertEq(
    readOnly.message,
    'cosmo: the server refused a write — it is read-only (a standby, or `default_transaction_read_only`) (SQLSTATE 25006)',
    'read-only message',
  );
});

test('errors: NotFoundError carries model and verb', () => {
  const error = new NotFoundError({
    message: 'cosmo: user.update matched no row',
    model: 'user',
    verb: 'update',
  });
  assert(error instanceof CosmoError, 'CosmoError');
  assert(!(error instanceof DatabaseError), 'not a DatabaseError');
  assertEq(error.name, 'NotFoundError', 'name');
  assertEq([error.model, error.verb], ['user', 'update'], 'fields');
});

test('observability: describe renders unsafe and tagged queries alike', () => {
  const unsafe = describe(sql, sql.unsafe('select $1, $2', [1, 'x']));
  assertEq(unsafe, { text: 'select $1, $2', params: [1, 'x'] }, 'unsafe');
  const tagged = describe(sql, sql`select ${sql.json({ a: 1 })}, ${2}`);
  assertEq(
    tagged,
    { text: 'select $1, $2', params: [{ a: 1 }, 2] },
    'tagged, json parameter unwrapped',
  );
});

test('observability: toSQL describes without dispatching', async () => {
  let runs = 0;
  let described = 0;
  const query = queryPromise(
    () => {
      runs++;
      return Promise.resolve(42);
    },
    () => {
      described++;
      return { text: 'select 42', params: [] };
    },
  );
  assertEq(query.toSQL(), { text: 'select 42', params: [] }, 'toSQL');
  assertEq([runs, described], [0, 1], 'nothing dispatched');
  assertEq(await query, 42, 'still awaitable');
  assertEq(runs, 1, 'dispatched once');
});

// Schema drift (specs/errors.md "Schema drift"): the artifact names a column
// or table the database no longer has, and cosmo compiled every identifier
// in that statement from the artifact — so the two codes mean drift and the
// message says which.
test('errors: 42703 names what the artifact declares', () => {
  const drift = (message: string, opModel?: string) =>
    mapError(
      SCHEMA,
      pg({ code: '42703', message }),
      opModel === undefined ? undefined : { model: opModel, verb: 'findMany' },
    );

  // The failing op's own model answers first, so a column name several
  // models share is unambiguous when the op resolves it.
  const own = drift(
    'column t0.title does not exist',
    'post',
  ) as SchemaDriftError;
  assert(own instanceof SchemaDriftError, 'a SchemaDriftError');
  assert(own instanceof DatabaseError, 'and still a DatabaseError');
  assertEq(own.code, '42703', 'the SQLSTATE');
  assertEq(own.model, 'post', 'the op model');
  assertEq(own.prop, 'title', 'the property');
  assertEq(own.column, 'title', 'the database column');
  assert(
    own.message.includes('the metadata artifact declares post.title'),
    `names the property, got ${own.message}`,
  );
  assert(own.message.includes('cosmo pull'), 'and the hint');

  // An include puts another model's column in the same statement (`t1`):
  // the rest of the artifact is the fallback.
  const included = drift(
    'column t1.body does not exist',
    'post',
  ) as SchemaDriftError;
  assertEq(included.model, 'memo', 'the model that declares it');
  assertEq(included.prop, 'body', 'and its property');

  // Ambiguous: named, but not resolved to one property.
  const shared = drift('column t0.title does not exist') as SchemaDriftError;
  assertEq(shared.prop, undefined, 'no single property');
  assert(
    shared.message.includes('post.title') &&
      shared.message.includes('article.title'),
    `names every candidate, got ${shared.message}`,
  );

  // A column no model declares: the drift is still reported, with nothing
  // invented.
  const unknown = drift('column t0.nope does not exist') as SchemaDriftError;
  assertEq(unknown.column, 'nope', 'the column the server named');
  assertEq(unknown.model, undefined, 'no model');
  assert(
    !unknown.message.includes('declares'),
    `nothing invented, got ${unknown.message}`,
  );

  // The quoted form, which also names the relation.
  const quoted = drift(
    'column "body" of relation "memos" does not exist',
  ) as SchemaDriftError;
  assertEq(quoted.column, 'body', 'the quoted column');
  assertEq(quoted.table, 'memos', 'and the relation the server named');
  assertEq(quoted.prop, 'body', 'resolved through the artifact');
});

test('errors: 42P01 names the model whose table vanished', () => {
  const drift = (message: string) =>
    mapError(SCHEMA, pg({ code: '42P01', message })) as SchemaDriftError;

  const qualified = drift('relation "public.posts" does not exist');
  assert(qualified instanceof SchemaDriftError, 'a SchemaDriftError');
  assertEq(qualified.relation, 'public.posts', 'the relation');
  assertEq(qualified.model, 'post', 'resolved to its model');
  assert(
    qualified.message.includes('declares model post'),
    `names the model, got ${qualified.message}`,
  );
  assert(qualified.message.includes('cosmo generate'), 'and the hint');

  // An unqualified name resolves through the default schema.
  assertEq(
    drift('relation "posts" does not exist').model,
    'post',
    'public. is the fallback',
  );

  const gone = drift('relation "public.nowhere" does not exist');
  assertEq(gone.model, undefined, 'no model claims it');
  assert(!gone.message.includes('declares'), 'and none is invented');
});

test('errors: an unpopulated materialized view names its $refresh (B118)', () => {
  const view = (schema: string) => ({
    ...METADATA.models.user,
    table: 'daily',
    schema,
    kind: 'materializedView' as const,
    relations: {},
  });
  // Two views named `daily`: the server names neither schema.
  const schema = schemaFor({
    ...METADATA,
    models: {
      ...METADATA.models,
      daily: view('public'),
      dailyArchive: view('archive'),
    },
  });
  const message = 'materialized view "daily" has not been populated';
  const mapped = (models: typeof schema, opModel?: string) =>
    mapError(
      models,
      pg({ code: '55000', message }),
      opModel === undefined ? undefined : { model: opModel, verb: 'findMany' },
    ) as Loose;

  const own = mapped(schema, 'dailyArchive');
  assert(own instanceof ViewNotPopulatedError, 'the class');
  assert(own instanceof DatabaseError, 'a DatabaseError');
  assertEq(own.code, '55000', 'code');
  assertEq(own.model, 'dailyArchive', "the op's own view wins");
  assertEq(own.table, 'daily', 'table');
  assertEq(
    own.message,
    'cosmo: materialized view "daily" (model dailyArchive) has never been refreshed, so it has no rows to read — `await client.dailyArchive.$refresh()` first (SQLSTATE 55000)',
    'message',
  );
  const ambiguous = mapped(schema, 'user');
  assertEq(ambiguous.model, undefined, 'two candidates, neither the op');
  assert(
    ambiguous.message.includes('`REFRESH MATERIALIZED VIEW` it first'),
    ambiguous.message,
  );
  const single = schemaFor({
    ...METADATA,
    models: { ...METADATA.models, daily: view('public') },
  });
  assertEq(mapped(single).model, 'daily', 'the one view of that name');

  const other = pg({
    code: '55000',
    message: 'cannot execute LOCK TABLE during recovery',
  });
  assert(mapError(schema, other) === other, 'any other 55000 passes through');
});

test('errors: 22P02 on a label the artifact lists is drift (B215)', () => {
  const invalid = (type: string, label: string) =>
    map({
      code: '22P02',
      message: `invalid input value for enum ${type}: "${label}"`,
    });
  for (const type of ['role', '"role"', 'public.role', '"public".role']) {
    const drift = invalid(type, 'admin') as Loose;
    assertEq(drift.name, 'SchemaDriftError', `spelled ${type}`);
    assertEq(
      drift.message,
      `cosmo: the database's enum ${type} has no value "admin", which the metadata artifact lists — the schema changed under this client; re-run \`cosmo pull\` + \`cosmo generate\``,
      `message for ${type}`,
    );
  }
  // A label the artifact never had is the caller's bad value; another
  // enum's label, or another enum, is not this one; other 22P02s are data.
  assertEq((invalid('role', 'owner') as Loose).name, 'DataError', 'unlisted');
  assertEq((invalid('mood', 'admin') as Loose).name, 'DataError', 'other');
  assertEq(
    (map({
      code: '22P02',
      message: 'invalid input syntax for type integer',
    }) as Loose)
      .name,
    'DataError',
    'not an enum',
  );
  const withDomain = schemaFor({
    ...METADATA,
    enums: {
      email: {
        kind: 'domain',
        pgName: 'email',
        schema: 'public',
        baseType: 'text',
      },
      ...METADATA.enums,
    },
  });
  assertEq(
    (mapError(
      withDomain,
      pg({
        code: '22P02',
        message: 'invalid input value for enum role: "admin"',
      }),
    ) as Loose).name,
    'SchemaDriftError',
    'past a domain',
  );
});

// B231: the constructors are public and take one options object; the
// message is derived when omitted, and a class with a SQLSTATE of its own
// defaults `code` — what an application's test double needs, and no more.
test('errors: every class constructs from one options object', () => {
  const missing = new NotFoundError({ model: 'user', verb: 'update' });
  assertEq(missing.message, 'cosmo: user.update matched no row', 'derived');
  assertEq(missing.reason, undefined, 'a subclass carries no reason');
  const unique = new UniqueViolationError({ model: 'user', props: ['email'] });
  assertEq(
    [unique.code, unique.props, unique.columns, unique.primaryKey],
    ['23505', ['email'], [], false],
    'unique defaults',
  );
  assertEq(
    unique.message,
    'cosmo: user: a unique constraint was violated (SQLSTATE 23505)',
    'unique message',
  );
  assertEq(unique.cause, undefined, 'no driver error behind a double');
  const deadlock = new ConcurrencyError({ code: '40P01' });
  assertEq([deadlock.code, deadlock.retryable], ['40P01', true], 'code wins');
  const foreign = new ForeignKeyError({ kind: 'referenced', table: 'posts' });
  assertEq(
    foreign.message,
    'cosmo: posts: the row is still referenced (SQLSTATE 23503)',
    'foreign key message',
  );
  const timeout = new QueryTimeoutError({
    model: 'post',
    verb: 'findMany',
    timeoutMs: 50,
  });
  assertEq([timeout.model, timeout.verb], ['post', 'findMany'], 'timeout');
  const conflict = new VersionConflictError({
    model: 'post',
    verb: 'update',
    expected: 3,
    message: 'mine',
  });
  assertEq(conflict.message, 'mine', 'a given message wins');
  const cause = new Error('driver');
  const db = new DatabaseError({ code: 'XX000', cause });
  assertEq(
    [db.message, db.cause === cause],
    ['cosmo: the database: the statement failed (SQLSTATE XX000)', true],
    'base class',
  );
  // Every class whose options are all optional constructs bare, with its
  // own SQLSTATE.
  const bare: [DatabaseError, string][] = [
    [new SchemaDriftError(), '42703'],
    [new UniqueViolationError(), '23505'],
    [new NotNullViolationError(), '23502'],
    [new CheckViolationError(), '23514'],
    [new ExclusionViolationError(), '23P01'],
    [new ConcurrencyError(), '40001'],
    [new QueryCancelledError(), '57014'],
    [new LockTimeoutError(), '55P03'],
    [new ReadOnlyError(), '25006'],
    [new TransactionAbortedError(), '25P02'],
    [new ViewNotPopulatedError(), '55000'],
    [new DataError(), '22000'],
  ];
  for (const [error, code] of bare) {
    assertEq(error.code, code, `${error.name} code`);
    assert(error.message.endsWith(`(SQLSTATE ${code})`), error.message);
  }
  assertEq(
    new ValidationError({ model: 'user', verb: 'create', issues: [] })
      .message,
    'cosmo: user.create: 0 validation issues',
    'no issues',
  );
});

// A refusal cosmo raises as the base class names its kind (B231), so a
// program branches on `reason` and leaves the message text alone.
test('errors: a base-class refusal carries its reason', () => {
  const reasonOf = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      assert(error instanceof CosmoError, String(error));
      return error.reason;
    }
    throw new Error('expected a refusal');
  };
  assertEq(
    reasonOf(() =>
      createClient({ connection: sql, metadata: METADATA, bogus: 1 } as never)
    ),
    'invalid-option',
    'an unknown createClient option',
  );
  assertEq(
    reasonOf(() =>
      createClient({
        connection: sql,
        metadata: { ...METADATA, version: 99 },
      } as never)
    ),
    'invalid-metadata',
    'an artifact format',
  );
  const error = new CosmoError({ reason: 'internal', message: 'x', cause: 1 });
  assertEq([error.reason, error.cause], ['internal', 1], 'fields');
  assert(!('cause' in new CosmoError({ message: 'y' })), 'no cause key');
});

test('errors: a standby recovery conflict says so, not "retry the transaction" (B304)', () => {
  const message = 'canceling statement due to conflict with recovery';
  const lock = map({
    code: '40001',
    message,
    detail: 'User was holding a relation lock for too long.',
  });
  assert(lock instanceof ConcurrencyError, 'still a ConcurrencyError');
  assertEq(
    lock.message,
    'cosmo: a standby cancelled the read on a conflict with recovery — User was holding a relation lock for too long. — read it again, or on the primary (SQLSTATE 40001)',
    'the detail',
  );
  assertEq(
    (map({ code: '40P01', message }) as ConcurrencyError).message,
    `cosmo: a standby cancelled the read on a conflict with recovery — ${message} — read it again, or on the primary (SQLSTATE 40P01)`,
    'no detail: the message',
  );
});

// B367: `ON DELETE RESTRICT` (23001) is the referenced direction by its code
// alone — what Prisma emits for every required relation.
test('errors: 23001 maps like a referenced 23503 (B367)', () => {
  const restrict = map({
    code: '23001',
    message:
      'update or delete on table "users" violates RESTRICT setting of foreign key constraint "posts_author_id_fkey" on table "posts"',
    detail: 'Key (id)=(1) is referenced from table "posts".',
    schema_name: 'public',
    table_name: 'posts',
    constraint_name: 'posts_author_id_fkey',
  }) as ForeignKeyError;
  assert(restrict instanceof ForeignKeyError, 'class');
  assertEq(
    [restrict.code, restrict.kind, restrict.model, restrict.relation],
    ['23001', 'referenced', 'post', 'author'],
    'fields',
  );
  assertEq(restrict.columns, ['id'], 'the parent key columns');
  assertEq(restrict.props, [], 'no child props');
  assertEq(
    restrict.message,
    'cosmo: the row is still referenced by post.author (constraint posts_author_id_fkey)',
    'message',
  );
});

// B372: a failure the server names no table for is the statement's — model,
// verb, and a message that names it; a rejected value names its column when
// exactly one column of the payload has the type the server named.
test('errors: unattributed failures name the statement (B372)', () => {
  const op = (verb: string, query?: Record<string, unknown>) => ({
    model: 'user',
    verb,
    query,
  });
  const check = mapError(
    SCHEMA,
    pg({
      code: '23514',
      message: 'value for domain posint violates check constraint',
      constraint_name: 'posint_check',
    }),
    op('update'),
  ) as CheckViolationError;
  assertEq([check.model, check.verb], ['user', 'update'], 'model and verb');
  assertEq(
    check.message,
    'cosmo: check constraint "posint_check" violated on user.update',
    'named for the statement',
  );
  // A table the server did name stays the error's, whatever the statement.
  const named = mapError(
    SCHEMA,
    pg({ code: '23514', table_name: 'posts', constraint_name: 'c' }),
    op('create'),
  ) as CheckViolationError;
  assertEq(
    [named.model, named.verb],
    ['post', 'create'],
    'the server named it',
  );
  // A trigger's unique raise names no table and no key.
  const unique = mapError(
    SCHEMA,
    pg({ code: '23505', constraint_name: 'imaginary_uk' }),
    op('create'),
  ) as UniqueViolationError;
  assertEq(
    unique.message,
    'cosmo: unique constraint "imaginary_uk" violated on user.create',
    'trigger unique',
  );

  const data = (
    message: string,
    query?: Record<string, unknown>,
    detail?: string,
  ) =>
    (mapError(
      SCHEMA,
      pg({ code: '22003', message, detail }),
      op('update', query),
    ) as DataError).message;
  assertEq(
    data('integer out of range', { data: { age: 1e12, name: 'x' } }),
    'cosmo: user.update: invalid data for user.age (integer) — integer out of range (SQLSTATE 22003)',
    'the one integer column of the payload',
  );
  assertEq(
    data('integer out of range', { data: { age: 1e12, id: 1 } }),
    'cosmo: user.update: invalid data for Postgres — integer out of range (SQLSTATE 22003)',
    'two integer columns: neither is named',
  );
  assertEq(
    data('integer out of range', {
      create: { name: 'x' },
      update: { age: 1e12 },
    }),
    'cosmo: user.update: invalid data for user.age (integer) — integer out of range (SQLSTATE 22003)',
    "an upsert's branches",
  );
  assertEq(
    data('integer out of range', { data: [{ age: 1 }, null, { nope: 1 }] }),
    'cosmo: user.update: invalid data for user.age (integer) — integer out of range (SQLSTATE 22003)',
    "a batch's rows",
  );
  assertEq(
    data('value "1e12" is out of range for type integer', {
      data: { age: 1e12 },
    }),
    'cosmo: user.update: invalid data for user.age (integer) — value "1e12" is out of range for type integer (SQLSTATE 22003)',
    'a bound value out of range',
  );
  assertEq(
    data('integer out of range', undefined),
    'cosmo: user.update: invalid data for Postgres — integer out of range (SQLSTATE 22003)',
    'no payload',
  );
  assertEq(
    data('value too long for type character varying(5)', { data: { age: 1 } }),
    'cosmo: user.update: invalid data for Postgres — value too long for type character varying(5) (SQLSTATE 22003)',
    'no column of that type',
  );
  assertEq(
    data('numeric field overflow', { data: { age: 1 } }, 'A field with …'),
    'cosmo: user.update: invalid data for Postgres — numeric field overflow (SQLSTATE 22003)',
    'an overflow without its precision',
  );
  assertEq(
    data('numeric field overflow', { data: { age: 1 } }),
    'cosmo: user.update: invalid data for Postgres — numeric field overflow (SQLSTATE 22003)',
    'an overflow with no detail at all',
  );
  assertEq(
    data('division by zero', { data: { age: 1 } }),
    'cosmo: user.update: invalid data for Postgres — division by zero (SQLSTATE 22003)',
    'a message that names no type',
  );
  // A domain column matches through its base type; the bit and numeric
  // spellings parse.
  const domains = schemaFor({
    ...METADATA,
    models: {
      ...METADATA.models,
      user: {
        ...METADATA.models.user,
        columns: {
          ...METADATA.models.user.columns,
          name: { ...METADATA.models.user.columns.name, pgType: 'short' },
          secret: {
            ...METADATA.models.user.columns.secret,
            pgType: 'numeric(4,2)',
          },
          email: { ...METADATA.models.user.columns.email, pgType: 'bit(4)' },
        },
      },
    },
    enums: {
      ...METADATA.enums,
      short: {
        kind: 'domain',
        pgName: 'short',
        schema: 'public',
        baseType: 'character varying(5)',
      },
    },
  });
  const named22 = (code: string, message: string, detail?: string) =>
    (mapError(
      domains,
      pg({ code, message, detail }),
      op('create', { data: { name: 'x', secret: '1', email: '1' } }),
    ) as DataError).message;
  assertEq(
    named22('22001', 'value too long for type character varying(5)'),
    'cosmo: user.create: invalid data for user.name (character varying(5)) — value too long for type character varying(5) (SQLSTATE 22001)',
    'a domain over the type',
  );
  assertEq(
    named22(
      '22003',
      'numeric field overflow',
      'A field with precision 4, scale 2 must round to an absolute value less than 10^2.',
    ),
    'cosmo: user.create: invalid data for user.secret (numeric(4,2)) — numeric field overflow (SQLSTATE 22003)',
    'numeric precision from the detail',
  );
  assertEq(
    named22('22026', 'bit string length 3 does not match type bit(4)'),
    'cosmo: user.create: invalid data for user.email (bit(4)) — bit string length 3 does not match type bit(4) (SQLSTATE 22026)',
    'a bit length',
  );
  // No statement (a raw driver error mapped by hand): the old wording.
  assertEq(
    (map({ code: '22003', message: 'integer out of range' }) as DataError)
      .message,
    'cosmo: invalid data for Postgres — integer out of range (SQLSTATE 22003)',
    'no op',
  );
  // The article fits the target's sound.
  assertEq(
    ['user', 'org', 'update', 'uuid', 'item'].map(article),
    ['a', 'an', 'an', 'a', 'an'],
    'articles',
  );
  assertEq(
    (map({
      code: '23503',
      detail: 'Key (author_id)=(9) is not present in table "users".',
      table_name: 'posts',
      constraint_name: 'posts_author_id_fkey',
    }) as ForeignKeyError).message,
    'cosmo: post.authorId references a user row that does not exist (constraint posts_author_id_fkey)',
    'in the message',
  );
});

// B371: the caller's frames are appended to a stack once, by redefining it —
// the driver's PostgresError redefines its own `stack` read-only (but
// configurable). One that is neither is left alone.
test('errors: appendCaller appends the frames a stack lacks', () => {
  const here = new Error('here');
  here.stack = 'Error: here\n    at appendCaller\n    at async caller (a.ts:1)';
  const error = new Error('x');
  error.stack = 'Error: x\n    at inside (b.ts:2)';
  Object.defineProperty(error, 'stack', {
    value: error.stack,
    writable: false,
  });
  appendCaller(error, here);
  assertEq(
    error.stack,
    'Error: x\n    at inside (b.ts:2)\n    at async caller (a.ts:1)',
    'appended',
  );
  appendCaller(error, here);
  assertEq(
    error.stack!.split('async caller').length,
    2,
    'once, however often it is asked',
  );
  const frozen = new Error('y');
  Object.defineProperty(frozen, 'stack', {
    value: 'Error: y',
    writable: false,
    configurable: false,
  });
  appendCaller(frozen, here);
  assertEq(frozen.stack, 'Error: y', 'a frozen stack stays');
  // A stack it only inherits becomes its own, unenumerable as V8's.
  const inherited = Object.create(new Error('z')) as Error;
  appendCaller(inherited, here);
  assert(Object.hasOwn(inherited, 'stack'), 'an own stack');
  assert(
    inherited.stack!.endsWith('\n    at async caller (a.ts:1)'),
    `appended, got ${inherited.stack}`,
  );
  assert(
    !Object.keys(inherited).includes('stack'),
    'and not enumerable',
  );
});

test('errors: a value an input function refused is a DataError, not syntax (B388)', () => {
  // `ltree` / `hstore` / `tsquery` refuse a bad value with 42601 or 42622 —
  // and no position, which an error in the statement's own text carries.
  for (
    const [code, message] of [
      ['42601', 'ltree syntax error at character 3'],
      ['42622', 'label string is too long'],
    ]
  ) {
    const mapped = map({ code, message });
    assert(mapped instanceof DataError, `${code} is a DataError`);
    assertEq(
      (mapped as DataError).message,
      `cosmo: invalid data for Postgres — ${message} (SQLSTATE ${code})`,
      `${code} message`,
    );
    assertEq((mapped as DataError).code, code, 'the code kept');
  }
  // A syntax error in the text names its position: cosmo's own bug, passed
  // through.
  const own = pg({
    code: '42601',
    message: 'syntax error at or near "x"',
    position: '14',
  });
  assert(mapError(SCHEMA, own) === own, 'a positioned 42601 passes through');
});

test('errors: a type change is drift only when the catalog confirms it (B389)', async () => {
  const { typeDrift } = await import('../../src/client/errors.ts');
  const wire = pg({
    code: '42883',
    message: 'operator does not exist: text > integer',
  });
  /** A catalog with `idle` connections that answers `rows` (or fails). */
  const catalog = (
    rows: { tbl: string; col: string; type: string }[] | Error,
    idle = 1,
  ) => {
    let reads = 0;
    const read = () => {
      reads++;
      return rows instanceof Error
        ? Promise.reject(rows)
        : Promise.resolve(rows);
    };
    return Object.assign(read, {
      stats: () => ({ idle }),
      reads: () => reads,
    }) as unknown as Loose;
  };
  const users = (type: string) => [
    { tbl: 'public.users', col: 'id', type: 'integer' },
    { tbl: 'public.users', col: 'age', type },
    // `email` is not in the database at all: a 42703's business, not this.
  ];
  // A changed type: drift, naming it and both types.
  const drift = await typeDrift(SCHEMA, catalog(users('text')), wire, 'user');
  assert(drift instanceof SchemaDriftError, 'drift');
  assertEq((drift as SchemaDriftError).prop, 'age', 'the prop');
  assertEq((drift as SchemaDriftError).code, '42883', 'the code kept');
  assert(
    (drift as Error).message.includes(
      'user.age is text in the database, integer in the metadata artifact',
    ),
    (drift as Error).message,
  );
  // Nothing differs, the read fails, no connection is idle, the model is
  // unknown, or the code is another: the error as it came.
  for (
    const [label, source, error, model] of [
      ['unchanged', catalog(users('integer')), wire, 'user'],
      ['a failed read', catalog(new Error('gone')), wire, 'user'],
      ['nothing idle', catalog(users('text'), 0), wire, 'user'],
      ['an unknown model', catalog(users('text')), wire, '$raw'],
      ['another code', catalog(users('text')), pg({ code: '42601' }), 'user'],
    ] as const
  ) {
    assert(
      await typeDrift(SCHEMA, source, error, model) === error,
      `${label}: passed through`,
    );
  }
  // The schema-qualified spelling (`cast`) is the same type.
  const qualified = structuredClone(METADATA);
  qualified.models.user.columns.role.cast = 'public.role';
  const roles = [{ tbl: 'public.users', col: 'role', type: 'public.role' }];
  assert(
    await typeDrift(schemaFor(qualified), catalog(roles), wire, 'user') ===
      wire,
    'the cast spelling matches',
  );
  // A shadow column is not the model's to vouch for: its type is skipped.
  const user = SCHEMA.models.user;
  const shadowed = {
    ...SCHEMA,
    models: {
      ...SCHEMA.models,
      user: { ...user, shadowProps: new Set([...user.shadowProps, 'age']) },
    },
  };
  assert(
    await typeDrift(shadowed, catalog(users('text')), wire, 'user') === wire,
    'a shadow column is skipped',
  );
});

test('errors: an exhausted sequence says the id space is gone (B394)', () => {
  const mapped = mapError(
    SCHEMA,
    pg({
      code: '2200H',
      message:
        'nextval: reached maximum value of sequence "users_id_seq" (2147483647)',
    }),
    { model: 'user', verb: 'create' },
  );
  assert(mapped instanceof DataError, 'still a DataError');
  assertEq(
    (mapped as DataError).message,
    'cosmo: user.create: the id space is exhausted — nextval: reached maximum value of sequence "users_id_seq" (2147483647) (SQLSTATE 2200H) — the row is fine; widen the key column and its sequence to bigint (ALTER TABLE … ALTER COLUMN … TYPE bigint, ALTER SEQUENCE … AS bigint)',
    'the message',
  );
  assertEq(
    (map({ code: '2200H', message: 'm' }) as DataError).message.startsWith(
      'cosmo: the id space is exhausted',
    ),
    true,
    'without an op',
  );
});

test("errors: a read past jsonb's cap is result-too-large (B399)", () => {
  const messages = [
    'string too long to represent as jsonb string',
    'total size of jsonb array elements exceeds the maximum of 268435455 bytes',
    'total size of jsonb object elements exceeds the maximum of 268435455 bytes',
  ];
  for (const message of messages) {
    const raised = pg({ code: '54000', message });
    const nested = mapError(SCHEMA, raised, {
      model: 'user',
      verb: 'findMany',
    });
    assert(
      nested instanceof CosmoError && nested.reason === 'result-too-large' &&
        nested.cause === raised &&
        nested.message.startsWith('cosmo: user.findMany: ') &&
        nested.message.includes('an include rides its rows as jsonb'),
      `${message}: ${nested}`,
    );
    const live = mapError(SCHEMA, raised, {
      model: 'user',
      verb: 'findMany',
      live: true,
    }) as CosmoError;
    assert(
      live.message.includes('a live query rides its whole result'),
      `live: ${live.message}`,
    );
    // A write's 54000 is its payload's.
    assert(
      mapError(SCHEMA, raised, {
        model: 'user',
        verb: 'create',
        write: true,
      }) ===
        raised,
      'a write passes through',
    );
    assert(mapError(SCHEMA, raised) === raised, 'no op: passes through');
  }
  // Another 54000 (a statement too complex, an array too large) is not it.
  const other = pg({
    code: '54000',
    message: 'array size exceeds the maximum',
  });
  assert(
    mapError(SCHEMA, other, { model: 'user', verb: 'findMany' }) === other,
    'another program limit passes through',
  );
});

test('errors: a mapped message quotes at most a bounded server text (B401)', () => {
  const huge = `invalid input syntax for type integer: "${
    'b'.repeat(1_000_000)
  }"`;
  const raised = pg({ code: '22P02', message: huge });
  const mapped = mapError(SCHEMA, raised, { model: 'user', verb: 'create' });
  assert(mapped instanceof DataError, 'a DataError');
  assert(mapped.message.length < 400, `bounded: ${mapped.message.length}`);
  assert(
    mapped.message.includes('invalid input syntax for type integer: "bbb') &&
      mapped.message.includes(`(${huge.length} characters)`),
    mapped.message,
  );
  assert((mapped.cause as Error).message === huge, 'the cause keeps it whole');
  assertEq(serverText('short'), 'short', 'a short text is whole');
  for (const code of ['57014', '55P03', '2200H']) {
    const text = mapError(SCHEMA, pg({ code, message: huge })) as Error;
    assert(text.message.length < 500, `${code}: ${text.message.length}`);
  }
  // A violation the server names no constraint for.
  const unnamed = mapError(
    SCHEMA,
    pg({ code: '23514', message: huge }),
  ) as Error;
  assert(unnamed.message.length < 500, `unnamed: ${unnamed.message.length}`);
});

test('errors: a value past the string limit names its columns (B402)', () => {
  const raised = Object.assign(
    new Error('Cannot create a string longer than 0x1fffffe8 characters'),
    { code: 'ERR_STRING_TOO_LONG' },
  );
  const op = { model: 'doc', verb: 'findOne' };
  const describe = (types: [string, number][]) => ({
    statement: { columns: types.map(([name, type]) => ({ name, type })) },
  });
  const one = mapError(
    SCHEMA,
    raised,
    op,
    describe([['id', 23], ['t', 25]]),
  ) as CosmoError;
  assert(
    one instanceof CosmoError && one.reason === 'limit' &&
      one.cause === raised &&
      one.message.startsWith('cosmo: doc.findOne: the value of "t" is past') &&
      one.message.includes('LazyBytes'),
    one.message,
  );
  const two = mapError(
    SCHEMA,
    raised,
    op,
    describe([['t', 25], ['b', 17]]),
  ) as CosmoError;
  assert(two.message.includes('a value of one of "t", "b"'), two.message);
  const none = mapError(SCHEMA, raised, op, {}) as CosmoError;
  assert(none.message.includes(': a value is past'), none.message);
  const bare = mapError(SCHEMA, raised, op) as CosmoError;
  assert(bare.message.includes(': a value is past'), bare.message);
  assert(
    mapError(SCHEMA, raised, { ...op, write: true }) === raised,
    'a write passes through',
  );
  assert(mapError(SCHEMA, raised) === raised, 'no op: passes through');
});
