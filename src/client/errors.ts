// The client's errors (specs/errors.md). Every failure the runtime raises
// deliberately — metadata validation, unsupported surfaces, misuse the type
// layer cannot catch — is a CosmoError. Driver errors of the SQLSTATE classes
// an application is expected to handle (constraint violations, concurrency
// failures, data exceptions) are mapped to DatabaseError subclasses carrying
// model vocabulary, with the driver's error as `cause`; every other driver
// error passes through untouched.
import type { ValidationIssue } from '../types/validators.ts';
import type { SchemaDifference } from '../types/client.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';

export class CosmoError extends Error {
  override name = 'CosmoError';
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
  return new CosmoError(
    `cosmo: ${modelKey}.$raw: the source yields no column "${column}", which the query reads — select it (or select *), or narrow the query with select; if the table itself lost the column, that is drift ($verify() tells)`,
    { cause: raised },
  );
}

/** A statement outlived the client's `queryTimeout` (specs/cancellation.md
 * "A client-wide deadline", B196) and was cancelled. Not a `DatabaseError`:
 * the server did not stop it — cosmo gave up waiting, and the driver's
 * CancelRequest went out behind it. A read rejects at the deadline; a write
 * waits a short grace for its real outcome first, so one that committed
 * resolves instead. */
export class QueryTimeoutError extends CosmoError {
  override name = 'QueryTimeoutError';
  /** The deadline that expired, in milliseconds. */
  readonly timeoutMs: number;
  constructor(model: string, verb: string, timeoutMs: number) {
    super(
      `cosmo: ${model}.${verb} did not settle within queryTimeout (${timeoutMs} ms) and was cancelled — raise the option, or give this query a signal of its own (specs/cancellation.md)`,
    );
    this.timeoutMs = timeoutMs;
  }
}

/** A singular mutation, or a `connect`, matched no row
 * (specs/mutations.md: Prisma's P2025 analogue). */
export class NotFoundError extends CosmoError {
  override name = 'NotFoundError';
  readonly model: string;
  readonly verb: string;
  constructor(message: string, model: string, verb: string) {
    super(message);
    this.model = model;
    this.verb = verb;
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
  constructor(model: string, verb: string, expected: number) {
    super(
      `cosmo: ${model}.${verb}: expected version ${expected} but the row has moved on — reload and retry`,
    );
    this.model = model;
    this.verb = verb;
    this.expected = expected;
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
  constructor(
    model: string,
    verb: string,
    issues: readonly ValidationIssue[],
  ) {
    const first = issues[0].message.replace(/^cosmo: /, '');
    super(
      `cosmo: ${model}.${verb}: ${issues.length} validation issue${
        issues.length === 1 ? '' : 's'
      } — ${first}`,
    );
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
  /** Every difference the check found, in artifact order — never empty. */
  readonly differences: readonly SchemaDifference[];
  constructor(differences: readonly SchemaDifference[]) {
    const listed = differences.slice(0, LISTED).map((difference) =>
      `\n  - ${difference.message}`
    ).join('');
    const rest = differences.length - LISTED;
    // A server setting is fixed on the server, not by regenerating (B168):
    // each such line names its fix, and the headline only sends the reader
    // to pull + generate when something in the schema moved.
    const settingsOnly = differences.every((difference) =>
      difference.kind === 'setting'
    );
    super(
      `cosmo: the database does not match the metadata artifact (${differences.length} difference${
        differences.length === 1 ? '' : 's'
      }) — ${
        settingsOnly
          ? 'a server setting differs from what cosmo needs; each line names the change'
          : 're-run `cosmo pull` + `cosmo generate`, or start this build against the schema it was generated from'
      }:${listed}${
        rest > 0
          ? `\n  … and ${rest} more (every one is on \`differences\`)`
          : ''
      }`,
    );
    this.differences = differences;
  }
}

/** The facts every mapped driver error carries (specs/errors.md "The
 * classes"). */
export interface DatabaseErrorInfo {
  /** SQLSTATE, verbatim. */
  code: string;
  /** Model key whose table (or i18n shadow table) the error names. */
  model: string | undefined;
  schema: string | undefined;
  table: string | undefined;
  constraint: string | undefined;
  cause: Error;
}

export class DatabaseError extends CosmoError {
  override name = 'DatabaseError';
  readonly code: string;
  readonly model: string | undefined;
  readonly schema: string | undefined;
  readonly table: string | undefined;
  readonly constraint: string | undefined;
  override readonly cause: Error;
  constructor(message: string, info: DatabaseErrorInfo) {
    super(message, { cause: info.cause });
    this.code = info.code;
    this.model = info.model;
    this.schema = info.schema;
    this.table = info.table;
    this.constraint = info.constraint;
    this.cause = info.cause;
  }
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
    message: string,
    info: DatabaseErrorInfo,
    parts: { prop?: string; column?: string; relation?: string },
  ) {
    super(message, info);
    this.prop = parts.prop;
    this.column = parts.column;
    this.relation = parts.relation;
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
    message: string,
    info: DatabaseErrorInfo,
    fields: {
      columns: readonly string[];
      props: readonly string[];
      group: string | undefined;
      primaryKey: boolean;
    },
  ) {
    super(message, info);
    this.columns = fields.columns;
    this.props = fields.props;
    this.group = fields.group;
    this.primaryKey = fields.primaryKey;
  }
}

/** SQLSTATE 23503. The server names the child table (the one carrying the
 * constraint) in both directions, so `model`/`props` are the child's. */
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
    message: string,
    info: DatabaseErrorInfo,
    fields: {
      columns: readonly string[];
      props: readonly string[];
      relation: string | undefined;
      kind: 'missing' | 'referenced';
    },
  ) {
    super(message, info);
    this.columns = fields.columns;
    this.props = fields.props;
    this.relation = fields.relation;
    this.kind = fields.kind;
  }
}

/** SQLSTATE 23502. */
export class NotNullViolationError extends DatabaseError {
  override name = 'NotNullViolationError';
  readonly column: string | undefined;
  readonly prop: string | undefined;
  constructor(
    message: string,
    info: DatabaseErrorInfo,
    column: string | undefined,
    prop: string | undefined,
  ) {
    super(message, info);
    this.column = column;
    this.prop = prop;
  }
}

/** SQLSTATE 23514. */
export class CheckViolationError extends DatabaseError {
  override name = 'CheckViolationError';
}

/** SQLSTATE 23P01. */
export class ExclusionViolationError extends DatabaseError {
  override name = 'ExclusionViolationError';
}

/** SQLSTATE 40001 (serialization failure) or 40P01 (deadlock detected):
 * the transaction can be retried as is. */
export class ConcurrencyError extends DatabaseError {
  override name = 'ConcurrencyError';
  readonly retryable = true;
}

/** SQLSTATE 57014: the server stopped the statement — a `statementTimeout`
 * expiring (specs/transactions.md), a session or role `statement_timeout`,
 * another session's `pg_cancel_backend`, or a standby's recovery conflict.
 * A cancel cosmo itself performed for an `AbortSignal` never surfaces as
 * this class: the caller gets the signal's reason
 * (specs/cancellation.md). */
export class QueryCancelledError extends DatabaseError {
  override name = 'QueryCancelledError';
}

/** SQLSTATE 55P03: a lock wait gave up — `lockTimeout` expiring, or a
 * session `lock_timeout`. Not claimed retryable (the lock may still be
 * held), but the obvious second member of a `retry` predicate. */
export class LockTimeoutError extends DatabaseError {
  override name = 'LockTimeoutError';
}

/** SQLSTATE 25006: the server refused a write because it is read-only — a
 * standby (a demoted primary, a replica reached by a write), or
 * `default_transaction_read_only`. The server's own message says `SELECT`,
 * since a write compiles to a CTE chain under one (B150). */
export class ReadOnlyError extends DatabaseError {
  override name = 'ReadOnlyError';
}

/** SQLSTATE 25P02 (B224): a statement inside a transaction that an earlier
 * statement already aborted. Its `cause` is that earlier statement's error,
 * which the transaction scope recorded — the one that matters — and the
 * message names it and the way to carry on past a failure (a savepoint).
 * The driver's own 25P02 (Postgres's "current transaction is aborted") gave
 * neither. */
export class TransactionAbortedError extends DatabaseError {
  override name = 'TransactionAbortedError';
}

/** SQLSTATE 55000 on a materialized view created `WITH NO DATA` and never
 * refreshed: the model's own `$refresh()` is the fix, so the message names
 * it (B118). Any other 55000 (object not in prerequisite state) passes
 * through. */
export class ViewNotPopulatedError extends DatabaseError {
  override name = 'ViewNotPopulatedError';
}

/** SQLSTATE class 22 — a value Postgres rejected (too long, out of range,
 * malformed). */
export class DataError extends DatabaseError {
  override name = 'DataError';
}

// ---------------------- mapping ----------------------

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
    return new SchemaDriftError(
      `cosmo: the database has no relation "${relation}"${declares} — ${DRIFT_HINT}`,
      { ...info, model: model?.key },
      { relation },
    );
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
  return new SchemaDriftError(
    `cosmo: the database has no column "${column}"${declares} — ${DRIFT_HINT}`,
    { ...info, model: one?.model ?? info.model, table: match[3] ?? info.table },
    { prop: one?.prop, column },
  );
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
    return new SchemaDriftError(
      `cosmo: the database's enum ${named} has no value "${label}", which the metadata artifact lists — ${DRIFT_HINT}`,
      info,
      {},
    );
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

function label(model: RuntimeModel | undefined, table: string | undefined) {
  return model?.key ?? table ?? 'the database';
}

function propList(
  model: RuntimeModel | undefined,
  table: string | undefined,
  props: readonly string[],
  columns: readonly string[],
): string {
  const owner = label(model, table);
  const names = model !== undefined && props.length > 0 ? props : columns;
  return names.map((name) => `${owner}.${name}`).join(', ');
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
  return new ViewNotPopulatedError(
    `cosmo: materialized view "${view}"${
      model === undefined ? '' : ` (model ${model.key})`
    } has never been refreshed, so it has no rows to read — ${fix} first (SQLSTATE 55000)`,
    { ...info, model: model?.key, table: view },
  );
}

/** Map a driver error to its cosmo class, or return it unchanged: anything
 * that is not a PostgresError of a listed SQLSTATE class passes through
 * (specs/errors.md "Non-goals"). */
export function mapError(
  schema: RuntimeSchema,
  error: unknown,
  opModel?: string,
): unknown {
  if (
    error instanceof Error &&
    (error as { code?: unknown }).code === 'MAX_PARAMETERS_EXCEEDED'
  ) {
    // The driver's, raised binding a statement of more than 65,534 values —
    // the protocol's limit, not a failure in the database. The usual source
    // is a long `OR` of equalities (a sync job's `ids.map((id) => ({ id }))`),
    // which one `in` binds as a single array parameter (B136).
    return new CosmoError(
      `cosmo: the statement binds more than 65,534 values, the Postgres protocol's limit — a long \`OR\` of equalities is one \`{ in: [...] }\`, which binds any number of values as one array`,
      { cause: error },
    );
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
  const info: DatabaseErrorInfo = {
    code,
    model: model?.key,
    schema: wire.schema_name,
    table,
    constraint: wire.constraint_name,
    cause: wire,
  };
  const columns = keyColumns(wire.detail) ?? [];
  const referenced = code === '23503' &&
    wire.detail?.includes(' is still referenced from table ') === true;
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
  if (code === '55000') return notPopulated(schema, wire, info, opModel);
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
      const names = propList(model, table, props, columns);
      const message = names === ''
        ? `cosmo: unique constraint ${
          JSON.stringify(wire.constraint_name ?? '?')
        } violated on ${label(model, table)}`
        : `cosmo: ${names} must be unique${
          (props.length > 0 ? props : columns).length > 1 ? ' together' : ''
        } ${constraint}`;
      return new UniqueViolationError(message, info, {
        columns,
        props,
        group,
        primaryKey,
      });
    }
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
        const names = propList(model, table, props, columns);
        const owner = names === '' ? label(model, table) : names;
        message = `cosmo: ${owner} references a ${
          relation === undefined
            ? 'row'
            : `${model!.meta.relations[relation].target} row`
        } that does not exist ${constraint}`;
      } else {
        const owner = relation === undefined
          ? label(model, table)
          : `${model!.key}.${relation}`;
        message =
          `cosmo: the row is still referenced by ${owner} ${constraint}`;
      }
      return new ForeignKeyError(message, info, {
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
        ? label(model, table)
        : `${label(model, table)}.${prop ?? column}`;
      return new NotNullViolationError(
        `cosmo: ${name} must not be null`,
        info,
        column,
        prop,
      );
    }
    case '23514':
      return new CheckViolationError(
        `cosmo: check constraint ${
          JSON.stringify(wire.constraint_name ?? '?')
        } violated on ${label(model, table)}`,
        info,
      );
    case '23P01':
      return new ExclusionViolationError(
        `cosmo: exclusion constraint ${
          JSON.stringify(wire.constraint_name ?? '?')
        } violated on ${label(model, table)}`,
        info,
      );
    case '57014':
      return new QueryCancelledError(
        `cosmo: the server cancelled the statement — ${wire.message} (SQLSTATE 57014)`,
        info,
      );
    case '25006':
      return new ReadOnlyError(
        'cosmo: the server refused a write — it is read-only (a standby, or `default_transaction_read_only`) (SQLSTATE 25006)',
        info,
      );
    case '55P03':
      return new LockTimeoutError(
        `cosmo: could not acquire a lock — ${wire.message} (SQLSTATE 55P03)`,
        info,
      );
    case '40001':
    case '40P01':
      return new ConcurrencyError(
        `cosmo: transaction failed on a concurrent write (${
          code === '40001' ? 'serialization failure' : 'deadlock detected'
        }) — retry the transaction`,
        info,
      );
    default:
      if (code === '22P02') {
        const drift = enumDrift(schema, wire, info);
        if (drift !== undefined) return drift;
      }
      if (code.startsWith('22')) {
        return new DataError(
          `cosmo: invalid data for Postgres — ${wire.message} (SQLSTATE ${code})`,
          info,
        );
      }
      return error;
  }
}
