// The client's errors (specs/errors.md). Every failure the runtime raises
// deliberately — metadata validation, unsupported surfaces, misuse the type
// layer cannot catch — is a CosmoError. Driver errors of the SQLSTATE classes
// an application is expected to handle (constraint violations, concurrency
// failures, data exceptions) are mapped to DatabaseError subclasses carrying
// model vocabulary, with the driver's error as `cause`; every other driver
// error passes through untouched.
import type { ValidationIssue } from '../types/validators.ts';
import type { PoolMetrics, SchemaDifference } from '../types/client.ts';
import type { Sql } from 'postgres';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';

/** Why cosmo refused, on an error it raised as the base `CosmoError`
 * (B231): a short closed set, so a program can tell the kinds apart without
 * matching message text, which is not part of the contract
 * (docs/compatibility.md). A subclass is its own answer and leaves it
 * undefined. A new reason is a minor change; a renamed one is breaking. */
export type CosmoErrorReason =
  /** A query, payload or argument cosmo does not take: an unknown option,
   * column or relation, a value of the wrong kind, options that exclude each
   * other, a shape outside what cosmo supports. The type layer refuses most
   * of these at compile time; this is the runtime's half, for callers the
   * types do not reach. */
  | 'invalid-query'
  /** A tenant scope refused the call (specs/tenant-scopes.md): a value or a
   * reference naming another tenant, a write that would move a row between
   * tenants, the root client reaching a tenant-scoped model, `$scope`'s own
   * value, `$unscoped` missing the tenant a write or selector needs. Its own
   * reason so an app can alert on cross-tenant attempts — another tenant's
   * id in a request is what an IDOR probe looks like (B322). A miss under a
   * scope stays a `NotFoundError`: another tenant's row is deliberately
   * indistinguishable from a missing one. */
  | 'tenant-scope'
  /** `createClient`'s options, and the other configuration values: a cache
   * knob, a relay URL, `customFrom`'s sources, a `scalars` codec. */
  | 'invalid-option'
  /** The metadata artifact: a format this cosmo does not read, a structural
   * hole, a reference that does not resolve. */
  | 'invalid-metadata'
  /** A call at the wrong time: on a transaction that has ended, a destroyed
   * subscription, a disconnected client, a query already dispatched. */
  | 'invalid-state'
  /** The server or the database lacks what a feature needs: logical
   * decoding, a replication privilege, a publication, a server setting. */
  | 'server-setup'
  /** A value cosmo received did not have the shape it must: a column value
   * the database sent, a custom resolver's result. */
  | 'unexpected-value'
  /** A protocol or safety limit: more bind parameters than Postgres takes,
   * more relation values than one query may include. */
  | 'limit'
  /** The live-query stream — replication or relay — failed or was lost. */
  | 'live-stream'
  /** A result past what its transport carries (B399): an include, or a
   * live query's whole result, rides one `jsonb` value, which Postgres caps
   * at 256 MB. Waiting does not shrink it — a live query stops retrying. */
  | 'result-too-large'
  /** cosmo's own invariant broke: a bug to report. */
  | 'internal';

export interface CosmoErrorOptions {
  message: string;
  /** Set on every error cosmo raises as the base class. */
  reason?: CosmoErrorReason;
  cause?: unknown;
}

/** Every error cosmo raises on purpose (specs/errors.md). The constructors
 * of it and of every subclass take one options object and are public
 * (B231): an application's tests construct them to stand in for cosmo. */
export class CosmoError extends Error {
  override name = 'CosmoError';
  /** Why a base-class error was raised; undefined on a subclass. */
  readonly reason: CosmoErrorReason | undefined;
  constructor(options: CosmoErrorOptions) {
    super(
      options.message,
      'cause' in options ? { cause: options.cause } : undefined,
    );
    this.reason = options.reason;
  }
}

/** A `$raw` source that does not yield a column the wrapping query reads
 * (B183). Postgres names such a column on the alias the source is wrapped
 * under (`column t0.meta does not exist`); it is the source's shape, not the
 * database's, so this is no schema drift. A `42703` from inside the source
 * names no such alias and stays drift, where it is genuinely ambiguous.
 * Undefined for every other failure: `mapError` takes it. */
export function rawSourceError(
  modelKey: string,
  alias: string,
  raised: unknown,
): CosmoError | undefined {
  const wire = raised as { code?: unknown; message?: unknown } | null;
  if (wire?.code !== '42703') return undefined;
  const prefix = `column ${alias}.`;
  const suffix = ' does not exist';
  const message = String(wire.message);
  if (!message.startsWith(prefix) || !message.endsWith(suffix)) {
    return undefined;
  }
  const column = message.slice(prefix.length, -suffix.length);
  return new CosmoError({
    reason: 'invalid-query',
    message:
      `cosmo: ${modelKey}.$raw: the source yields no column "${column}", which the query reads — select it (or select *), or narrow the query with select; if the table itself lost the column, that is drift ($verify() tells)`,
    cause: raised,
  });
}

/** A statement outlived the client's `queryTimeout` (specs/cancellation.md
 * "A client-wide deadline", B196) and was cancelled. Not a `DatabaseError`:
 * the server did not stop it — cosmo gave up waiting, and the driver's
 * CancelRequest went out behind it. A read rejects at the deadline; a write
 * waits a short grace for its real outcome first, so one that committed
 * resolves instead.
 *
 * `started` says which wait it was (B238): a statement that never started
 * spent the whole deadline waiting for a connection — a starved pool, not a
 * slow query — and its message says so, with the pool's numbers at that
 * moment. The advice to raise the timeout was wrong there: it lengthens the
 * wait behind whatever holds the connections. */
export class QueryTimeoutError extends CosmoError {
  override name = 'QueryTimeoutError';
  readonly model: string;
  readonly verb: string;
  /** The deadline that expired, in milliseconds. */
  readonly timeoutMs: number;
  /** The statement was running on the server when the deadline expired;
   * `false` when it was still waiting for a connection (or, inside a
   * transaction, behind an earlier statement on the transaction's own). */
  readonly started: boolean;
  /** The pool's gauges when a statement that never started timed out:
   * `busy` at `max` with `waiting` callers is a starved pool. Absent when
   * it started, and inside a transaction (one connection, no pool). */
  readonly pool: PoolMetrics | undefined;
  constructor(options: {
    model: string;
    verb: string;
    timeoutMs: number;
    started?: boolean;
    pool?: PoolMetrics;
    message?: string;
  }) {
    const started = options.started ?? true;
    const { pool } = options;
    super({
      message: options.message ??
        (started
          ? `cosmo: ${options.model}.${options.verb} did not settle within queryTimeout (${options.timeoutMs} ms) and was cancelled — raise the option, or give this query a signal of its own (docs/cancellation.md)`
          : `cosmo: ${options.model}.${options.verb} never started: it waited queryTimeout (${options.timeoutMs} ms) for ${
            pool === undefined
              ? 'an earlier statement of its transaction to finish'
              : `a connection (pool: max ${pool.max}, busy ${pool.busy}, idle ${pool.idle}, waiting ${pool.waiting})`
          } — something is holding ${
            pool === undefined ? 'the transaction' : 'the connections'
          }: a transaction or a reservation left open, or long statements; raising the timeout only lengthens the wait (docs/transactions/row-locks.md "A transaction that never ends")`),
    });
    this.model = options.model;
    this.verb = options.verb;
    this.timeoutMs = options.timeoutMs;
    this.started = started;
    this.pool = pool;
  }
}

/** A singular mutation, or a `connect`, matched no row
 * (specs/mutations.md: Prisma's P2025 analogue). */
export class NotFoundError extends CosmoError {
  override name = 'NotFoundError';
  readonly model: string;
  readonly verb: string;
  constructor(options: { model: string; verb: string; message?: string }) {
    super({
      message: options.message ??
        `cosmo: ${options.model}.${options.verb} matched no row`,
    });
    this.model = options.model;
    this.verb = options.verb;
  }
}

/** A `BytesHandle`'s row moved since the read that made it
 * (specs/lazy-bytes.md, B403): updated — any column, `xmin` cannot tell
 * them apart — or deleted. Each chunk is pinned to the row version the read
 * saw, so a stream never mixes two values; read the row again. */
export class BytesChangedError extends CosmoError {
  override name = 'BytesChangedError';
  readonly model: string;
  readonly prop: string;
  constructor(options: { model: string; prop: string; message?: string }) {
    super({
      message: options.message ??
        `cosmo: ${options.model}.${options.prop}: the row changed since it was read — it was updated or deleted, so its bytes are not the ones this handle describes; read the row again`,
    });
    this.model = options.model;
    this.prop = options.prop;
  }
}

/** `ifVersion` named a version the row no longer has
 * (specs/timestamps-versions.md): the row exists, another writer moved it
 * on. A CosmoError, not a DatabaseError — no statement failed — and not
 * claimed retryable: a blind retry would clobber the other write. */
export class VersionConflictError extends CosmoError {
  override name = 'VersionConflictError';
  readonly model: string;
  readonly verb: string;
  /** The `ifVersion` value the caller supplied. */
  readonly expected: number;
  constructor(options: {
    model: string;
    verb: string;
    expected: number;
    message?: string;
  }) {
    super({
      message: options.message ??
        `cosmo: ${options.model}.${options.verb}: expected version ${options.expected} but the row has moved on — reload and retry`,
    });
    this.model = options.model;
    this.verb = options.verb;
    this.expected = options.expected;
  }
}

/** A payload that arrived did not match the model
 * (specs/validators.md): `validator.parse` raises this, `safeParse` returns
 * the same issues instead. A CosmoError — no statement ran, and nothing about
 * it is the database's fault. Every issue for the payload is carried, not
 * just the first: a form wants them all. */
export class ValidationError extends CosmoError {
  override name = 'ValidationError';
  readonly model: string;
  /** `create` or `update`. */
  readonly verb: string;
  readonly issues: readonly ValidationIssue[];
  constructor(options: {
    model: string;
    verb: string;
    issues: readonly ValidationIssue[];
    message?: string;
  }) {
    const { model, verb, issues } = options;
    const first = issues.length === 0
      ? ''
      : ` — ${issues[0].message.replace(/^cosmo: /, '')}`;
    super({
      message: options.message ??
        `cosmo: ${model}.${verb}: ${issues.length} validation issue${
          issues.length === 1 ? '' : 's'
        }${first}`,
    });
    this.model = model;
    this.verb = verb;
    this.issues = issues;
  }
}

/** The most difference lines one message carries; the rest are counted,
 * and `differences` has them all. A schema that moved a long way produces
 * one per column, and a log line is not the place for four hundred. */
const LISTED = 10;

/** `verifySchema` / `$verify()` compared the artifact against the database's
 * catalog and they disagree (specs/metadata.md "Schema verification"). A
 * CosmoError, not a DatabaseError: no statement failed — cosmo read the
 * catalog and did the comparing itself, so there is no SQLSTATE to carry and
 * no driver error to keep as `cause`. `SchemaDriftError` is the same fact
 * found the other way, by a statement Postgres refused. */
export class SchemaMismatchError extends CosmoError {
  override name = 'SchemaMismatchError';
  /** Every difference the check found, in artifact order. */
  readonly differences: readonly SchemaDifference[];
  constructor(options: {
    differences: readonly SchemaDifference[];
    message?: string;
  }) {
    const { differences } = options;
    super({ message: options.message ?? mismatchMessage(differences) });
    this.differences = differences;
  }
}

function mismatchMessage(differences: readonly SchemaDifference[]): string {
  const listed = differences.slice(0, LISTED).map((difference) =>
    `\n  - ${difference.message}`
  ).join('');
  const rest = differences.length - LISTED;
  // A server setting is fixed on the server, not by regenerating (B168):
  // each such line names its fix, and the headline only sends the reader
  // to pull + generate when something in the schema moved.
  const settingsOnly = differences.every((difference) =>
    difference.kind === 'setting' || difference.kind === 'replication'
  );
  return `cosmo: the database does not match the metadata artifact (${differences.length} difference${
    differences.length === 1 ? '' : 's'
  }) — ${
    settingsOnly
      ? 'a server setting differs from what cosmo needs; each line names the change'
      : 're-run `cosmo pull` + `cosmo generate`, or start this build against the schema it was generated from'
  }:${listed}${
    rest > 0 ? `\n  … and ${rest} more (every one is on \`differences\`)` : ''
  }`;
}

/** The facts every mapped driver error carries (specs/errors.md "The
 * classes"), as a `DatabaseError` subclass's constructor takes them. Each
 * subclass with a SQLSTATE of its own defaults `code` to it; the message is
 * derived when omitted. */
export interface DatabaseErrorOptions {
  /** SQLSTATE, verbatim. */
  code?: string;
  message?: string;
  /** Model key whose table (or i18n shadow table) the error names — or,
   * when the server named no table, the failed statement's model (B372). */
  model?: string;
  /** The model-client verb of the statement that failed (B372). */
  verb?: string;
  schema?: string;
  table?: string;
  constraint?: string;
  /** The driver's error; absent on one an application constructed. */
  cause?: Error;
}

export class DatabaseError extends CosmoError {
  override name = 'DatabaseError';
  readonly code: string;
  readonly model: string | undefined;
  readonly verb: string | undefined;
  readonly schema: string | undefined;
  readonly table: string | undefined;
  readonly constraint: string | undefined;
  override readonly cause: Error | undefined;
  constructor(options: DatabaseErrorOptions & { code: string }) {
    const { code } = options;
    super({
      message: options.message ??
        `cosmo: ${
          options.model ?? options.table ?? 'the database'
        }: the statement failed (SQLSTATE ${code})`,
      cause: options.cause,
    });
    this.code = code;
    this.model = options.model;
    this.verb = options.verb;
    this.schema = options.schema;
    this.table = options.table;
    this.constraint = options.constraint;
    this.cause = options.cause;
  }
}

/** `options` with the class's SQLSTATE as the default code and `describe`
 * as the default message's tail. */
function coded(
  options: DatabaseErrorOptions,
  code: string,
  describe: string,
): DatabaseErrorOptions & { code: string } {
  const sqlstate = options.code ?? code;
  return {
    ...options,
    code: sqlstate,
    message: options.message ??
      `cosmo: ${
        options.model ?? options.table ?? 'the database'
      }: ${describe} (SQLSTATE ${sqlstate})`,
  };
}

/** SQLSTATE 42703 (undefined column) / 42P01 (undefined table) raised by a
 * statement cosmo compiled: the metadata artifact names something the
 * database does not have any more, which is schema drift and nothing else —
 * cosmo builds every identifier in those statements from the artifact
 * (specs/errors.md "Schema drift"). `$execute` never reaches this mapping:
 * raw SQL is the driver's tagged template, and its identifiers are the
 * caller's own. */
export class SchemaDriftError extends DatabaseError {
  override name = 'SchemaDriftError';
  /** The property the missing column resolves to, when exactly one model
   * declares it (`model` is that model). */
  readonly prop: string | undefined;
  /** The database column the server named (42703). */
  readonly column: string | undefined;
  /** The relation the server named (42P01). */
  readonly relation: string | undefined;
  constructor(
    options: DatabaseErrorOptions & {
      prop?: string;
      column?: string;
      relation?: string;
    } = {},
  ) {
    super(coded(
      options,
      options.relation !== undefined ? '42P01' : '42703',
      'the database no longer matches the metadata artifact',
    ));
    this.prop = options.prop;
    this.column = options.column;
    this.relation = options.relation;
  }
}

/** SQLSTATE 23505. */
export class UniqueViolationError extends DatabaseError {
  override name = 'UniqueViolationError';
  /** Database column names of the violated constraint (empty when the
   * server's detail line could not be parsed). */
  readonly columns: readonly string[];
  /** The model properties `columns` resolve to, same order. */
  readonly props: readonly string[];
  /** The model's `uniques` group whose properties are exactly `props`. */
  readonly group: string | undefined;
  /** `props` is the model's primary key. */
  readonly primaryKey: boolean;
  constructor(
    options: DatabaseErrorOptions & {
      columns?: readonly string[];
      props?: readonly string[];
      group?: string;
      primaryKey?: boolean;
    } = {},
  ) {
    super(coded(options, '23505', 'a unique constraint was violated'));
    this.columns = options.columns ?? [];
    this.props = options.props ?? [];
    this.group = options.group;
    this.primaryKey = options.primaryKey ?? false;
  }
}

/** SQLSTATE 23503, or 23001 for a `RESTRICT` key (always `referenced`). The
 * server names the child table (the one carrying the constraint) in both
 * directions, so `model`/`props` are the child's. */
export class ForeignKeyError extends DatabaseError {
  override name = 'ForeignKeyError';
  readonly columns: readonly string[];
  readonly props: readonly string[];
  /** The child model's `belongsTo` relation over exactly `props`. */
  readonly relation: string | undefined;
  /** `missing`: a write referenced a parent row that does not exist;
   * `referenced`: a delete or key update left child rows behind. */
  readonly kind: 'missing' | 'referenced';
  constructor(
    options: DatabaseErrorOptions & {
      kind: 'missing' | 'referenced';
      columns?: readonly string[];
      props?: readonly string[];
      relation?: string;
    },
  ) {
    super(coded(
      options,
      '23503',
      options.kind === 'missing'
        ? 'a foreign key references a row that does not exist'
        : 'the row is still referenced',
    ));
    this.columns = options.columns ?? [];
    this.props = options.props ?? [];
    this.relation = options.relation;
    this.kind = options.kind;
  }
}

/** SQLSTATE 23502. */
export class NotNullViolationError extends DatabaseError {
  override name = 'NotNullViolationError';
  readonly column: string | undefined;
  readonly prop: string | undefined;
  constructor(
    options: DatabaseErrorOptions & { column?: string; prop?: string } = {},
  ) {
    super(coded(options, '23502', 'a column must not be null'));
    this.column = options.column;
    this.prop = options.prop;
  }
}

/** SQLSTATE 23514. */
export class CheckViolationError extends DatabaseError {
  override name = 'CheckViolationError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(options, '23514', 'a check constraint was violated'));
  }
}

/** SQLSTATE 23P01. */
export class ExclusionViolationError extends DatabaseError {
  override name = 'ExclusionViolationError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(options, '23P01', 'an exclusion constraint was violated'));
  }
}

/** SQLSTATE 40001 (serialization failure) or 40P01 (deadlock detected):
 * the transaction can be retried as is. */
export class ConcurrencyError extends DatabaseError {
  override name = 'ConcurrencyError';
  readonly retryable = true;
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(
      options,
      '40001',
      'transaction failed on a concurrent write — retry the transaction',
    ));
  }
}

/** SQLSTATE 57014: the server stopped the statement — a `statementTimeout`
 * expiring (specs/transactions.md), a session or role `statement_timeout`,
 * another session's `pg_cancel_backend`, or a standby's recovery conflict.
 * A cancel cosmo itself performed for an `AbortSignal` never surfaces as
 * this class: the caller gets the signal's reason
 * (specs/cancellation.md). */
export class QueryCancelledError extends DatabaseError {
  override name = 'QueryCancelledError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(options, '57014', 'the server cancelled the statement'));
  }
}

/** SQLSTATE 55P03: a lock wait gave up — `lockTimeout` expiring, or a
 * session `lock_timeout`. Not claimed retryable (the lock may still be
 * held), but the obvious second member of a `retry` predicate. */
export class LockTimeoutError extends DatabaseError {
  override name = 'LockTimeoutError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(options, '55P03', 'could not acquire a lock'));
  }
}

/** SQLSTATE 25006: the server refused a write because it is read-only — a
 * standby (a demoted primary, a replica reached by a write), or
 * `default_transaction_read_only`. The server's own message says `SELECT`,
 * since a write compiles to a CTE chain under one (B150). */
export class ReadOnlyError extends DatabaseError {
  override name = 'ReadOnlyError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(
      coded(options, '25006', 'the server refused a write — it is read-only'),
    );
  }
}

/** SQLSTATE 25P02 (B224): a statement inside a transaction that an earlier
 * statement already aborted. Its `cause` is that earlier statement's error,
 * which the transaction scope recorded — the one that matters — and the
 * message names it and the way to carry on past a failure (a savepoint).
 * The driver's own 25P02 (Postgres's "current transaction is aborted") gave
 * neither. */
export class TransactionAbortedError extends DatabaseError {
  override name = 'TransactionAbortedError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(
      options,
      '25P02',
      'the transaction was already aborted by an earlier statement',
    ));
  }
}

/** A statement that got no answer because its connection did not (B298):
 * the socket or DNS failed (`ECONNREFUSED`, `ENOTFOUND`, `ECONNRESET`, …),
 * the driver lost or ended its connection (`CONNECTION_CLOSED`,
 * `CONNECTION_ENDED`, `CONNECT_TIMEOUT`), or the server said the node is
 * going or closed the session (SQLSTATE class 08, `57P01`–`57P03`, `57P05`
 * idle-session timeout, `25P03` idle-in-transaction timeout — B344). `code`
 * is the errno, the driver's code or the SQLSTATE the driver's error
 * carried, and `cause` is that error. Raised where the caller awaited the
 * statement, so its stack names the call site — the driver's own error has
 * only socket frames — and its message names the model and verb.
 *
 * `retryable` (B343): whether a write that lost its connection committed is
 * unknown, so outside a transaction it is `false`. Inside one whose
 * `COMMIT` was never sent the server rolled it back — certainly — and it is
 * `true`: the transaction can be run again, and `$transaction`'s `retry`
 * does. A loss during or after `COMMIT` stays `false`. */
export class ConnectionError extends DatabaseError {
  override name = 'ConnectionError';
  readonly retryable: boolean;
  constructor(
    options: DatabaseErrorOptions & { code: string; retryable?: boolean },
  ) {
    super({
      ...options,
      message: options.message ??
        `cosmo: ${
          options.model ?? 'the database'
        }: the connection failed (${options.code})`,
    });
    this.retryable = options.retryable ?? false;
  }
}

/** SQLSTATE 55000 on a materialized view created `WITH NO DATA` and never
 * refreshed: the model's own `$refresh()` is the fix, so the message names
 * it (B118). Any other 55000 (object not in prerequisite state) passes
 * through. */
export class ViewNotPopulatedError extends DatabaseError {
  override name = 'ViewNotPopulatedError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(options, '55000', 'the materialized view was never refreshed'));
  }
}

/** SQLSTATE class 22 — a value Postgres rejected (too long, out of range,
 * malformed). */
export class DataError extends DatabaseError {
  override name = 'DataError';
  constructor(options: DatabaseErrorOptions = {}) {
    super(coded(options, '22000', 'Postgres rejected a value'));
  }
}

// ---------------------- mapping ----------------------

/** What the mapping knows of every driver error it maps. */
type DatabaseErrorInfo = DatabaseErrorOptions & { code: string; cause: Error };

/** The driver's PostgresError, structurally: the fields the server sent. */
interface Wire {
  name: string;
  message: string;
  code?: unknown;
  detail?: string;
  schema_name?: string;
  table_name?: string;
  column_name?: string;
  constraint_name?: string;
  /** Where in the statement's text a syntax error sits — set for an error
   * in the SQL itself, absent for one a value's input function raised. */
  position?: string;
}

/** `Key (a, "B c")=(…)` → `['a', 'B c']`; undefined when the detail is
 * absent or not in the server's English shape (specs/errors.md "Recovering
 * columns"). */
export function keyColumns(detail: string | undefined): string[] | undefined {
  const match = detail === undefined ? null : /^Key \((.+?)\)=\(/.exec(detail);
  if (match === null) return undefined;
  return match[1].split(', ').map((column) =>
    column.startsWith('"') && column.endsWith('"')
      ? column.slice(1, -1).replaceAll('""', '"')
      : column
  );
}

// The two messages Postgres sends for the identifiers cosmo compiles:
// `column t0.body does not exist`, `column "body" of relation "posts" does
// not exist`, `relation "public.posts" does not exist`.
const MISSING_COLUMN =
  /^column (?:"([^"]+)"|(?:[^". ]+\.)?([^". ]+))(?: of relation "([^"]+)")? does not exist/;
const MISSING_RELATION = /^relation "([^"]+)" does not exist/;
const NOT_POPULATED = /^materialized view "([^"]+)" has not been populated/;
const NO_IDENTITY =
  /^cannot (update|delete from) table "([^"]+)" because it does not have a replica identity and publishes (updates|deletes)/;

const DRIFT_HINT =
  'the schema changed under this client; re-run `cosmo pull` + `cosmo generate`';

/** Every `model.prop` the artifact declares for one database column name.
 * The failing op's own model answers first — an `include` puts another
 * model's column in the same statement, so the rest of the artifact is the
 * fallback, and an ambiguous name simply names them all. */
function declaringProps(
  schema: RuntimeSchema,
  column: string,
  opModel: string | undefined,
): { model: string; prop: string }[] {
  const found: { model: string; prop: string }[] = [];
  const consider = (model: RuntimeModel) => {
    for (const [prop, meta] of Object.entries(model.meta.columns)) {
      if (meta.column === column) found.push({ model: model.key, prop });
    }
  };
  const own = opModel === undefined ? undefined : schema.models[opModel];
  if (own !== undefined) consider(own);
  if (found.length > 0) return found;
  for (const model of Object.values(schema.models)) consider(model);
  return found;
}

/** 42703 / 42P01 in cosmo's words: what the artifact still declares, what
 * the database no longer has, and the command that reconciles them. A
 * message in a shape this does not recognize passes through untouched — the
 * rule for every driver error cosmo cannot improve on. */
function schemaDrift(
  schema: RuntimeSchema,
  wire: Error & Wire,
  info: DatabaseErrorInfo,
  opModel: string | undefined,
): unknown {
  if (info.code === '42P01') {
    const match = MISSING_RELATION.exec(wire.message);
    if (match === null) return wire;
    const relation = match[1];
    const model = schema.tables.get(relation) ??
      schema.tables.get(`public.${relation}`);
    const declares = model === undefined
      ? ''
      : ` (the metadata artifact declares model ${model.key} on it)`;
    return new SchemaDriftError({
      ...info,
      message:
        `cosmo: the database has no relation "${relation}"${declares} — ${DRIFT_HINT}`,
      model: model?.key,
      relation,
    });
  }
  const match = MISSING_COLUMN.exec(wire.message);
  if (match === null) return wire;
  const column = match[1] ?? match[2];
  const props = declaringProps(schema, column, opModel);
  const names = props.map(({ model, prop }) => `${model}.${prop}`);
  const declares = names.length === 0
    ? ''
    : ` (the metadata artifact declares ${names.join(', ')})`;
  const one = props.length === 1 ? props[0] : undefined;
  return new SchemaDriftError({
    ...info,
    message:
      `cosmo: the database has no column "${column}"${declares} — ${DRIFT_HINT}`,
    model: one?.model ?? info.model,
    table: match[3] ?? info.table,
    prop: one?.prop,
    column,
  });
}

/** `42883` (no such operator or function) and `42804` (a type mismatch) on
 * a statement cosmo compiled (B389). Every operator cosmo emits is valid for
 * the artifact's types, so these mean a column's type changed under the
 * client — `qty int → text` failed every query raw with `operator does not
 * exist: text > numeric`, where a renamed column is drift. Confirmed, never
 * guessed: the catalog is read for the op's model and the models its
 * relations reach (an error path only), and a column whose type differs
 * from the artifact's `pgType` makes the error a `SchemaDriftError` naming
 * the column and both types. When none differs the error is cosmo's own
 * bug, or the database's, and passes through unchanged (B374 was one).
 * `catalog` is the client's pool, never a transaction's connection, which
 * the failure has aborted — and it is read only through a connection that
 * is idle right now, which the read takes at once: waiting for one could
 * wait on the very connection the failed transaction holds (a pool of one,
 * or every slot held by transactions that hit the same change). With none
 * idle the error passes through as it came. */
export async function typeDrift(
  schema: RuntimeSchema,
  catalog: Sql,
  error: unknown,
  opModel: string,
): Promise<unknown> {
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== '42883' && code !== '42804') return error;
  const root = schema.models[opModel];
  if (root === undefined) return error;
  // The op's model and the ones its relations reach (a polymorphic
  // relation names no single target).
  const models = new Set([
    root,
    ...Object.values(root.meta.relations)
      .map((relation) => schema.models[relation.target])
      .filter((target) => target !== undefined),
  ]);
  const tables = [...models].map((model) =>
    `${model.meta.schema}.${model.meta.table}`
  );
  if (catalog.stats().idle === 0) return error;
  let rows: { tbl: string; col: string; type: string }[];
  try {
    rows = await catalog<{ tbl: string; col: string; type: string }[]>`
      select n.nspname || '.' || c.relname as tbl, a.attname as col,
             pg_catalog.format_type(a.atttypid, a.atttypmod) as type
      from pg_catalog.pg_attribute a
      join pg_catalog.pg_class c on c.oid = a.attrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname || '.' || c.relname = any(${tables})
        and a.attnum > 0 and not a.attisdropped
    `;
  } catch {
    return error;
  }
  const actual = new Map(rows.map((row) => [`${row.tbl}\0${row.col}`, row]));
  const drifted: string[] = [];
  let first: { model: string; prop: string; column: string } | undefined;
  for (const model of models) {
    const table = `${model.meta.schema}.${model.meta.table}`;
    for (const [prop, column] of Object.entries(model.meta.columns)) {
      if (column.custom !== undefined || model.shadowProps.has(prop)) continue;
      const found = actual.get(`${table}\0${column.column}`);
      if (
        found === undefined || found.type === column.pgType ||
        found.type === column.cast
      ) continue;
      first ??= { model: model.key, prop, column: column.column };
      drifted.push(
        `${model.key}.${prop} is ${found.type} in the database, ${column.pgType} in the metadata artifact`,
      );
    }
  }
  if (first === undefined) return error;
  const wire = error as Error & Wire;
  return new SchemaDriftError({
    code: code as string,
    message: `cosmo: a column's type changed under this client — ${
      drifted.join('; ')
    } (${wire.message}, SQLSTATE ${code}) — re-run \`cosmo pull\` + \`cosmo generate\``,
    model: first.model,
    prop: first.prop,
    column: first.column,
    cause: wire,
  });
}

const INVALID_ENUM = /^invalid input value for enum (.+): "(.*)"$/s;

/** `22P02` on an enum label the artifact lists (B215): a label renamed or
 * dropped since `cosmo generate`, so every query an old build makes with it
 * fails as bad data. It is drift — the label was right when the artifact
 * was written. A label the artifact does not list either is the caller's
 * own bad value, a DataError as before. The server names the type as
 * `format_type` spells it: bare, quoted, or schema-qualified. */
function enumDrift(
  schema: RuntimeSchema,
  wire: Error & Wire,
  info: DatabaseErrorInfo,
): SchemaDriftError | undefined {
  const match = INVALID_ENUM.exec(wire.message);
  if (match === null) return undefined;
  const [, named, label] = match;
  for (const meta of Object.values(schema.metadata.enums)) {
    if (meta.kind !== 'enum' || !meta.members.includes(label)) continue;
    const quoted = `"${meta.pgName.replaceAll('"', '""')}"`;
    const spellings = [meta.pgName, quoted].flatMap((name) => [
      name,
      `${meta.schema}.${name}`,
      `"${meta.schema}".${name}`,
    ]);
    if (!spellings.includes(named)) continue;
    return new SchemaDriftError({
      ...info,
      message:
        `cosmo: the database's enum ${named} has no value "${label}", which the metadata artifact lists — ${DRIFT_HINT}`,
    });
  }
  return undefined;
}

function propsOf(model: RuntimeModel, columns: readonly string[]): string[] {
  const props: string[] = [];
  for (const column of columns) {
    for (const [prop, meta] of Object.entries(model.meta.columns)) {
      if (meta.column === column) {
        props.push(prop);
        break;
      }
    }
  }
  return props;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key) => b.includes(key));
}

/** What a message names the failure on: the model the server's table maps
 * to, the table itself, or — when the server named none (a domain's check,
 * a trigger's raise, a value it rejected) — the statement that failed
 * (B372). */
function label(
  model: RuntimeModel | undefined,
  table: string | undefined,
  op?: StatementOp,
) {
  return model?.key ?? table ??
    (op === undefined ? 'the database' : `${op.model}.${op.verb}`);
}

function propList(
  model: RuntimeModel | undefined,
  owner: string,
  props: readonly string[],
  columns: readonly string[],
): string {
  const names = model !== undefined && props.length > 0 ? props : columns;
  return names.map((name) => `${owner}.${name}`).join(', ');
}

/** 55000 for a write to a published table with no replica identity
 * (B250): Postgres refuses every UPDATE and DELETE on it, for every
 * application on the database. The usual cause is an inheritance child
 * (keys are not inherited) published with its parent; a raw PostgresError
 * named neither the fix nor the setup that caused it. */
function noIdentity(
  wire: Error & Wire,
  info: DatabaseErrorInfo,
): DatabaseError | undefined {
  const match = NO_IDENTITY.exec(wire.message);
  if (match === null) return undefined;
  const [, verb, table, publishes] = match;
  return new DatabaseError({
    ...info,
    table,
    message:
      `cosmo: table "${table}" is in a publication that publishes ${publishes} but has no replica identity, so Postgres refuses every ${
        verb === 'update' ? 'UPDATE' : 'DELETE'
      } on it — give it a primary key or \`ALTER TABLE … REPLICA IDENTITY FULL\`, or take it out of the publication (an inheritance child published with its parent: re-run \`cosmo subscription-setup\`, which publishes ONLY the model tables) (SQLSTATE 55000)`,
  });
}

/** 55000 for a materialized view nobody refreshed yet. The server names the
 * view by relname alone; the op's model is preferred when it is that view,
 * else the one materialized-view model of that name. */
function notPopulated(
  schema: RuntimeSchema,
  wire: Error & Wire,
  info: DatabaseErrorInfo,
  opModel: string | undefined,
): unknown {
  const match = NOT_POPULATED.exec(wire.message);
  if (match === null) return wire;
  const view = match[1];
  const isView = (model: RuntimeModel | undefined) =>
    model !== undefined && model.meta.kind === 'materializedView' &&
    model.meta.table === view;
  const op = opModel === undefined ? undefined : schema.models[opModel];
  const candidates = Object.values(schema.models).filter(isView);
  const model = isView(op)
    ? op
    : candidates.length === 1
    ? candidates[0]
    : undefined;
  const fix = model === undefined
    ? '`REFRESH MATERIALIZED VIEW` it'
    : `\`await client.${model.key}.$refresh()\``;
  return new ViewNotPopulatedError({
    ...info,
    message: `cosmo: materialized view "${view}"${
      model === undefined ? '' : ` (model ${model.key})`
    } has never been refreshed, so it has no rows to read — ${fix} first (SQLSTATE 55000)`,
    model: model?.key,
    table: view,
  });
}

/** A violation the server reports with no constraint name — a row no
 * partition takes (`no partition of relation "docs" found for row`, the
 * 3am case of next month's partition not yet created), among others
 * (B252): the server's message is the cause, where a `"?"` constraint
 * named none. Its detail holds the row's values, user data, and stays in
 * `cause` (specs/errors.md "No parsing of values"). */
function unnamed(wire: Error & Wire, on: string): string {
  return `cosmo: ${on}: ${serverText(wire.message)} (SQLSTATE ${wire.code})`;
}

/** The longest server text a mapped message quotes whole (B401): room for
 * Postgres's own words and a value's start at the length cosmo's own
 * refusals show one (`context.ts#showValue`). */
const SERVER_TEXT = 128;

/** The server's text as a mapped message quotes it (B401). Postgres echoes
 * a rejected input whole — `invalid input syntax for type integer:
 * "bbbb…"` — so a 300 MB string sent to an integer column made a message of
 * 314,572,905 characters for every logger, Sentry event and JSON error
 * response to carry. Past `SERVER_TEXT` it is its start and its length; the
 * untruncated server error stays on `cause`. */
export function serverText(text: string): string {
  return text.length <= SERVER_TEXT
    ? text
    : `${text.slice(0, SERVER_TEXT)}… (${text.length} characters)`;
}

/** `a` or `an` before a model key, by its first sound (B372): `an org`,
 * `an update`, but `a user`, `a uuid`. */
export function article(word: string): string {
  return /^(?:[aeio]|u[^aeiou](?![aeiou]))/i.test(word) ? 'an' : 'a';
}

/** The type a typmod or range error names (B372): `value too long for type
 * character varying(5)` (22001), `bit string length 3 does not match type
 * bit(4)` (22026), `value "40000" is out of range for type smallint` (a
 * bound value), `integer out of range` (arithmetic) and `numeric field
 * overflow` with its precision in the detail (22003). Undefined for any other message —
 * under a translated `lc_messages` too, where the error keeps its plain
 * wording. */
function rejectedType(wire: Wire): string | undefined {
  const named =
    /(?:value too long for type|does not match type|is out of range for type) (.+)$/
      .exec(wire.message) ??
      /^(smallint|integer|bigint) out of range$/.exec(wire.message);
  if (named !== null) return named[1];
  if (wire.message !== 'numeric field overflow') return undefined;
  const precision = /precision (\d+), scale (\d+)/.exec(wire.detail ?? '');
  return precision === null
    ? undefined
    : `numeric(${precision[1]},${precision[2]})`;
}

/** The one column of a write's payload that has the type a rejection names
 * — `account.name (character varying(5))` — or undefined when none or
 * several do. A domain column matches through its base type. */
function rejectedColumn(
  schema: RuntimeSchema,
  wire: Wire,
  op: StatementOp,
): string | undefined {
  const type = rejectedType(wire);
  const model = schema.models[op.model];
  if (type === undefined || model === undefined || op.query === undefined) {
    return undefined;
  }
  // One domain hop is enough here: the message names the base type.
  const bases = new Map<string, string>();
  for (const meta of Object.values(schema.metadata.enums)) {
    if (meta.kind !== 'domain') continue;
    bases.set(meta.pgName, meta.baseType);
    bases.set(`${meta.schema}.${meta.pgName}`, meta.baseType);
  }
  const props = new Set<string>();
  for (const key of ['data', 'create', 'update']) {
    const payload = op.query[key];
    const rows = Array.isArray(payload) ? payload : [payload];
    for (const row of rows) {
      if (typeof row !== 'object' || row === null) continue;
      for (const prop of Object.keys(row)) props.add(prop);
    }
  }
  const matches = [...props].filter((prop) => {
    const column = model.meta.columns[prop];
    return column !== undefined &&
      (column.pgType === type || bases.get(column.pgType) === type);
  });
  return matches.length === 1
    ? `${model.key}.${matches[0]} (${type})`
    : undefined;
}

/** The statement a driver error came from: its model, verb and query (a
 * write's payload names the column a rejected value went to). */
export interface StatementOp {
  model: string;
  verb: string;
  query?: Record<string, unknown>;
  /** A live refresh (execute.ts#Op). */
  live?: boolean;
  /** A write (execute.ts#Op). */
  write?: boolean;
}

/** Result columns whose text can grow past JavaScript's string limit:
 * `text`, `varchar`, `bpchar`, `bytea` (as hex), `json`, `jsonb`, `xml`. */
const WIDE_TYPES: ReadonlySet<number> = new Set([
  25,
  1043,
  1042,
  17,
  114,
  3802,
  142,
]);

/** A read whose value could not become a JavaScript string (B402): the
 * driver's `toString` of a value past V8's limit — ~512 MiB of text, or a
 * `bytea` past ~256 MiB, whose hex form is twice its size. It raised a bare
 * `ERR_STRING_TOO_LONG` naming neither the model nor the column; the client
 * and its pool survive it. The columns that can carry such a value are
 * named from the statement's description (one of them is it). */
function stringTooLong(
  error: unknown,
  op: StatementOp | undefined,
  statement: unknown,
): CosmoError | undefined {
  if (
    op === undefined || op.write === true || !(error instanceof Error) ||
    (error as { code?: unknown }).code !== 'ERR_STRING_TOO_LONG'
  ) return undefined;
  const columns = (statement as {
    statement?: { columns?: { name: string; type: number }[] | null };
  } | undefined)?.statement?.columns ?? [];
  const wide = columns.filter((column) => WIDE_TYPES.has(column.type))
    .map((column) => `"${column.name}"`);
  const which = wide.length === 0
    ? 'a value'
    : wide.length === 1
    ? `the value of ${wide[0]}`
    : `a value of one of ${wide.join(', ')}`;
  return new CosmoError({
    reason: 'limit',
    message:
      `cosmo: ${op.model}.${op.verb}: ${which} is past JavaScript's string limit (~512 MiB of text; a bytea arrives as hex, twice its size) — read it in parts with a \`$sql\` column of \`substring(…)\`, leave it out of the select, or tag a bytea column \`LazyBytes\` to stream it in chunks (docs/postgres-types/lazy-bytes.md)`,
    cause: error,
  });
}

/** The server's `54000` messages for a `jsonb` value past its 256 MB cap:
 * one string, an array's or an object's elements together. */
const JSONB_CAP =
  /^(?:string too long to represent as jsonb string|total size of jsonb (?:array|object) elements exceeds the maximum of \d+ bytes)/;

/** A read's JSON transport past `jsonb`'s cap (B399), or undefined. Only
 * cosmo's own JSON projection builds `jsonb` in a read — top-level columns
 * ride the native transport — so the way out is to leave it: the awaited
 * read, fewer columns, a smaller page. A write's `54000` is its payload's,
 * and passes through. */
function resultTooLarge(
  wire: Wire & Error,
  op: StatementOp | undefined,
): CosmoError | undefined {
  if (op === undefined || op.write === true) return undefined;
  if (!JSONB_CAP.test(String(wire.message))) return undefined;
  const where = op.live === true
    ? 'a live query rides its whole result as one jsonb array'
    : 'an include rides its rows as jsonb';
  return new CosmoError({
    reason: 'result-too-large',
    message:
      `cosmo: ${op.model}.${op.verb}: the result is past jsonb's 256 MB cap — ${where}, and Postgres refuses one past 268,435,455 bytes (${wire.message}); read the large values with an awaited read of their own model (top-level columns ride the native transport), select fewer columns, or take a smaller page`,
    cause: wire,
  });
}

/** Map a driver error to its cosmo class, or return it unchanged: anything
 * that is not a PostgresError of a listed SQLSTATE class passes through
 * (specs/errors.md "Non-goals"). */
export function mapError(
  schema: RuntimeSchema,
  error: unknown,
  op?: StatementOp,
  statement?: unknown,
): unknown {
  const opModel = op?.model;
  const huge = stringTooLong(error, op, statement);
  if (huge !== undefined) return huge;
  if (
    error instanceof Error &&
    (error as { code?: unknown }).code === 'MAX_PARAMETERS_EXCEEDED'
  ) {
    // The driver's, raised binding a statement of more than 65,533 values —
    // the protocol's limit, not a failure in the database. The usual source
    // is a long `OR` of equalities (a sync job's `ids.map((id) => ({ id }))`),
    // which one `in` binds as a single array parameter (B136).
    return new CosmoError({
      reason: 'limit',
      message:
        `cosmo: the statement binds more than 65,533 values, the Postgres protocol's limit — a long \`OR\` of equalities is one \`{ in: [...] }\`, which binds any number of values as one array`,
      cause: error,
    });
  }
  if (
    typeof error !== 'object' || error === null ||
    (error as Wire).name !== 'PostgresError' ||
    typeof (error as Wire).code !== 'string'
  ) return error;
  const wire = error as Wire & Error;
  const code = wire.code as string;
  const table = wire.table_name;
  const model = table === undefined
    ? undefined
    : schema.tables.get(`${wire.schema_name ?? 'public'}.${table}`);
  // A failure the server named no table for is the statement's (B372).
  const info: DatabaseErrorInfo = {
    code,
    model: model?.key ?? (table === undefined ? opModel : undefined),
    verb: op?.verb,
    schema: wire.schema_name,
    table,
    constraint: wire.constraint_name,
    cause: wire,
  };
  const columns = keyColumns(wire.detail) ?? [];
  // 23001 is an `ON DELETE/UPDATE RESTRICT` key (what Prisma emits for every
  // required relation): always the referenced direction (B367).
  const referenced = code === '23001' || (code === '23503' &&
    wire.detail?.includes(' is still referenced from table ') === true);
  // In the referenced direction the key columns are the parent's, not the
  // named (child) table's — they resolve to no property of `model`.
  const props = model === undefined || referenced
    ? []
    : propsOf(model, columns);
  // Group / key / relation matching needs every column resolved: a partial
  // resolution must not name a narrower constraint.
  const complete = props.length > 0 && props.length === columns.length;
  const constraint = `(constraint ${wire.constraint_name ?? '?'})`;
  if (code === '42703' || code === '42P01') {
    return schemaDrift(schema, wire, info, opModel);
  }
  if (code === '54000') return resultTooLarge(wire, op) ?? error;
  if (code === '55000') {
    return noIdentity(wire, info) ?? notPopulated(schema, wire, info, opModel);
  }
  if (
    code === '21000' &&
    wire.message.startsWith('ON CONFLICT DO UPDATE command cannot affect row')
  ) {
    // A bulk upsert whose rows repeat a conflict key (B255): Postgres
    // writes a row once per statement.
    return new DatabaseError({
      ...info,
      message:
        `cosmo: two rows of a createMany({ onConflict }) share the conflict target's key — one statement writes a row once; drop the repeats (SQLSTATE 21000)`,
      model: opModel,
    });
  }
  switch (code) {
    case '23505': {
      let group: string | undefined;
      if (complete) {
        for (const [name, keys] of Object.entries(model!.meta.uniques)) {
          if (sameKeys(keys, props)) {
            group = name;
            break;
          }
        }
      }
      const primaryKey = complete && sameKeys(model!.meta.primaryKey, props);
      const names = propList(model, label(model, table, op), props, columns);
      const message = names === ''
        ? `cosmo: unique constraint ${
          JSON.stringify(wire.constraint_name ?? '?')
        } violated on ${label(model, table, op)}`
        : `cosmo: ${names} must be unique${
          (props.length > 0 ? props : columns).length > 1 ? ' together' : ''
        } ${constraint}`;
      return new UniqueViolationError({
        ...info,
        message,
        columns,
        props,
        group,
        primaryKey,
      });
    }
    case '23001':
    case '23503': {
      const kind = referenced ? 'referenced' : 'missing';
      let relation: string | undefined;
      if (complete) {
        // Missing parent: the child's belongsTo over exactly these props.
        for (const [prop, rel] of Object.entries(model!.meta.relations)) {
          if (
            rel.kind === 'belongsTo' &&
            sameKeys(rel.pairs.map((pair) => pair[0]), props)
          ) {
            relation = prop;
            break;
          }
        }
      } else if (referenced && model !== undefined && columns.length > 0) {
        // Referenced parent: the child's one belongsTo whose target owns
        // exactly these (parent) columns — ambiguity resolves to none.
        const candidates: string[] = [];
        for (const [prop, rel] of Object.entries(model.meta.relations)) {
          if (rel.kind !== 'belongsTo') continue;
          const target = schema.models[rel.target];
          const targetProps = propsOf(target, columns);
          if (
            targetProps.length === columns.length &&
            sameKeys(rel.pairs.map((pair) => pair[1]), targetProps)
          ) candidates.push(prop);
        }
        if (candidates.length === 1) relation = candidates[0];
      }
      let message: string;
      if (kind === 'missing') {
        const names = propList(model, label(model, table, op), props, columns);
        const owner = names === '' ? label(model, table, op) : names;
        const target = relation === undefined
          ? 'row'
          : `${model!.meta.relations[relation].target} row`;
        message = `cosmo: ${owner} references ${
          article(target)
        } ${target} that does not exist ${constraint}`;
      } else {
        const owner = relation === undefined
          ? label(model, table, op)
          : `${model!.key}.${relation}`;
        message =
          `cosmo: the row is still referenced by ${owner} ${constraint}`;
      }
      return new ForeignKeyError({
        ...info,
        message,
        columns,
        props,
        relation,
        kind,
      });
    }
    case '23502': {
      const column = wire.column_name;
      const prop = column === undefined || model === undefined
        ? undefined
        : propsOf(model, [column])[0];
      const name = column === undefined
        ? label(model, table, op)
        : `${label(model, table, op)}.${prop ?? column}`;
      return new NotNullViolationError({
        ...info,
        message: `cosmo: ${name} must not be null`,
        column,
        prop,
      });
    }
    case '23514':
      return new CheckViolationError({
        ...info,
        message: wire.constraint_name === undefined
          ? unnamed(wire, label(model, table, op))
          : `cosmo: check constraint ${
            JSON.stringify(wire.constraint_name)
          } violated on ${label(model, table, op)}`,
      });
    case '23P01':
      return new ExclusionViolationError({
        ...info,
        message: wire.constraint_name === undefined
          ? unnamed(wire, label(model, table, op))
          : `cosmo: exclusion constraint ${
            JSON.stringify(wire.constraint_name)
          } violated on ${label(model, table, op)}`,
      });
    case '2200H':
      // A sequence at its maximum (B394): every insert fails as "invalid
      // data", but the data is fine — the id space is gone.
      return new DataError({
        ...info,
        message: `cosmo: ${
          op === undefined ? '' : `${op.model}.${op.verb}: `
        }the id space is exhausted — ${
          serverText(wire.message)
        } (SQLSTATE 2200H) — the row is fine; widen the key column and its sequence to bigint (ALTER TABLE … ALTER COLUMN … TYPE bigint, ALTER SEQUENCE … AS bigint)`,
      });
    case '57014':
      return new QueryCancelledError({
        ...info,
        message: `cosmo: the server cancelled the statement — ${
          serverText(wire.message)
        } (SQLSTATE 57014)`,
      });
    case '25006':
      return new ReadOnlyError({
        ...info,
        message:
          'cosmo: the server refused a write — it is read-only (a standby, or `default_transaction_read_only`) (SQLSTATE 25006)',
      });
    case '55P03':
      return new LockTimeoutError({
        ...info,
        message: `cosmo: could not acquire a lock — ${
          serverText(wire.message)
        } (SQLSTATE 55P03)`,
      });
    case '40001':
    case '40P01':
      // A standby cancelling a read because replay needed what it held
      // (rows a VACUUM removed, a lock an ALTER took): no transaction and
      // no concurrent write from the reader's side (B304). A read cosmo
      // routed there was already retried on the primary; this is what the
      // retry could not cover — a stream past its first row, a `$replica`
      // pinned read.
      if (/conflict with recovery/.test(wire.message)) {
        return new ConcurrencyError({
          ...info,
          message:
            `cosmo: a standby cancelled the read on a conflict with recovery — ${
              wire.detail ?? wire.message
            } — read it again, or on the primary (SQLSTATE ${code})`,
        });
      }
      return new ConcurrencyError({
        ...info,
        message: `cosmo: transaction failed on a concurrent write (${
          code === '40001' ? 'serialization failure' : 'deadlock detected'
        }) — retry the transaction`,
      });
    default: {
      if (code === '22P02') {
        const drift = enumDrift(schema, wire, info);
        if (drift !== undefined) return drift;
      }
      // A syntax error with no position in the statement was raised by a
      // value's input function — an `ltree`, `lquery`, `hstore` or
      // `tsquery` from the request (B388). Every statement cosmo compiles
      // parses, and an error in its text names the position: that one still
      // passes through, as cosmo's own bug. (`$execute` never reaches here.)
      const syntax = (code === '42601' || code === '42622') &&
        wire.position === undefined;
      if (code.startsWith('22') || syntax) {
        const column = op === undefined
          ? undefined
          : rejectedColumn(schema, wire, op);
        return new DataError({
          ...info,
          message: `cosmo: ${
            op === undefined ? '' : `${op.model}.${op.verb}: `
          }invalid data for ${column ?? 'Postgres'} — ${
            serverText(wire.message)
          } (SQLSTATE ${code})`,
        });
      }
      return error;
    }
  }
}
