// The per-model runtime surface: the M2 read path (findOne / findMany /
// count / aggregate / groupBy, matview $refresh), the M3 mutations
// (create/update/upsert/delete + bulk forms, restore, streams, translation
// management), and the M4 live queries — a `subscribe` knob on any read
// returns the reactive surface instead of a lazy promise. Every statement
// runs through `runStatement` (timing, error mapping, the query hook) and
// every lazy query supplies its `toSQL()` describer
// (specs/observability.md).
import type { Fragment, Sql } from 'postgres';
import { refuseOuterScope } from './callback-scope.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import type { RowStream } from '../types/results.ts';
import {
  compileCount,
  type CompiledRead,
  compileFindMany,
  compileFindOne,
  compileRaw,
  withoutUnselected,
} from './compile.ts';
import { compileAggregate, compileGroupBy } from './agg.ts';
import { decodeRows, type RowPlan, runCustoms } from './decode.ts';
import {
  type ByteSource,
  type BytesReader,
  copyBytes,
  isByteSource,
} from './lazy-bytes.ts';
import { queryPromise } from './query-promise.ts';
import {
  anySignal,
  bytesReader,
  type ClientCore,
  ctxFor,
  type Ended,
  endedAs,
  executeCount,
  executeSingular,
  lostRace,
  mutationEnv,
  notFound,
  type Op,
  RACE_ATTEMPTS,
  raceError,
  rereadSingular,
  runCursor,
  runStatement,
  type SelfWriteContext,
  type SelfWriteImages,
  spanDeadline,
  timedOut,
} from './execute.ts';
import {
  type Compiled,
  compileThrough,
  describe,
  literalKey,
} from './cache.ts';
import { extractLiveEquality, type Footprint } from './footprint.ts';
import type { TableReg } from './matcher.ts';
import {
  closedOption,
  type Ctx,
  joinFragments,
  nearestName,
  showValue,
  tableRef,
  userFragment,
} from './context.ts';
import { columnValue } from './where.ts';
import { ident } from './names.ts';
import {
  compileCreate,
  compileCreateMany,
  compileDelete,
  compileDeleteMany,
  compileDeleteTranslation,
  type CompiledMutation,
  compileRestore,
  compileRestoreMany,
  compileTranslations,
  compileUpdate,
  compileUpdateMany,
  compileUpsert,
  createManyChunks,
} from './mutate.ts';
import { runMutationStream, type StreamKind } from './stream.ts';
import {
  CosmoError,
  mapError,
  NotFoundError,
  rawSourceError,
} from './errors.ts';
import { refuseOnRoot } from './tenancy.ts';
import {
  createSubscription,
  isSubscribeQuery,
  type LiveContext,
} from './subscription.ts';
import { cursorToken, untokenCursor } from './cursor-token.ts';
import { lookup } from './lookup.ts';
import { staleCachedPlan } from './transaction.ts';

type Rec = Record<string, unknown>;

export type { ClientCore };

/** Rows per cursor fetch when `stream: true` (specs/streaming-reads.md). */
const DEFAULT_CHUNK = 100;

/** Names the temporary table of each streamed `LazyBytes` write. */
let lazyWrites = 0;

/** A write's byte sources for `LazyBytes` columns, by property
 * (specs/lazy-bytes.md "Writes"). */
function byteSources(
  model: RuntimeModel,
  data: Rec,
): [string, ByteSource][] {
  return Object.entries(data).filter((entry): entry is [
    string,
    ByteSource,
  ] => model.meta.columns[entry[0]]?.lazy === true && isByteSource(entry[1]));
}

/** The most `createMany` rows a statement compiles through the statement
 * cache with (B245). */
export const UNCACHED_ROWS = 1_000;

/** The object form's chunk, or undefined when the knob is malformed. */
function streamChunk(knob: unknown): number | undefined {
  if (typeof knob !== 'object' || knob === null) return undefined;
  const chunk = (knob as { chunk?: unknown }).chunk;
  if (chunk === undefined) return DEFAULT_CHUNK;
  return Number.isInteger(chunk) && (chunk as number) > 0
    ? chunk as number
    : undefined;
}

async function fetchRows(
  core: ClientCore,
  op: Op,
  statement: Fragment,
  plan: RowPlan,
  signal: AbortSignal | undefined,
  reader: BytesReader,
  remap?: (raised: unknown) => Error | undefined,
): Promise<Rec[]> {
  const raw = await runStatement<Rec[]>(core, op, statement, signal, remap);
  const rows = decodeRows(plan, raw, false, reader);
  await runCustoms(plan, rows);
  return rows;
}

/** Decode one read's raw rows and run its resolvers — the half of a read
 * that runs whether the rows came from the database or from the read cache
 * (specs/read-cache.md "What an entry holds"). `copy` is on because a
 * cached row set has other readers: object carriers are cloned so no
 * caller can reach into another's result, exactly as a shared refresh does
 * (specs/subscription-index.md). */
async function shapeRows(
  raw: Rec[],
  plan: RowPlan,
  reader: BytesReader,
): Promise<Rec[]> {
  const rows = decodeRows(plan, raw, true, reader);
  await runCustoms(plan, rows);
  return rows;
}

// ---------------------- query intake (specs/query-compilation.md) ---------

// Everything below runs once per call, before a verb reads a single member:
// the query is a plain object, its top-level key set is the verb's own
// (closed, with a did-you-mean for a near miss), every member present
// carries the container its key means, and the verb's required members are
// there. The compiler behind it then reads what it was handed without a
// guard of its own — the B50 stance, one step up: an untyped caller (a JS
// consumer, an HTTP payload that never met a validator) gets a message
// naming the model, the verb, the option and what arrived, where it used to
// get a `TypeError` from `Object.entries` three frames down, or silence.

/** The container a top-level key takes. `free` keys are shape-checked where
 * they are consumed (`lock`, `stream`, `subscribe`, `take`, `limit`,
 * `ifVersion`), each with a message of its own already. */
type Kind =
  | 'object'
  | 'array'
  | 'rowArray'
  | 'boolean'
  | 'lang'
  | 'signal'
  | 'label'
  | 'page'
  | 'pageSize'
  | 'skip'
  | 'free';

interface VerbIntake {
  keys: ReadonlyMap<string, Kind>;
  required: readonly string[];
}

const PROJECTION = {
  select: 'object',
  omit: 'object',
  include: 'object',
} as const;
const COMMON = { lang: 'lang', signal: 'signal', label: 'label' } as const;
const VISIBLE = {
  withDeleted: 'boolean',
  onlyDeleted: 'boolean',
  pruned: 'boolean',
} as const;
/** Bulk verbs pick their rows the same way (specs/row-locking.md "claim"). */
const CLAIM = {
  limit: 'free',
  orderBy: 'object',
  lock: 'free',
  stream: 'free',
  continueOnError: 'boolean',
} as const;
const AGGREGATES = {
  _count: 'free',
  _avg: 'object',
  _sum: 'object',
  _min: 'object',
  _max: 'object',
} as const;

const FIND_ONE = {
  ...PROJECTION,
  ...COMMON,
  ...VISIBLE,
  where: 'object',
  orderBy: 'object',
  subscribe: 'free',
  lock: 'free',
} as const;

const COUNT = {
  ...COMMON,
  ...VISIBLE,
  where: 'object',
  subscribe: 'free',
} as const;

function verb(
  keys: Record<string, Kind>,
  required: readonly string[] = [],
): VerbIntake {
  return { keys: new Map(Object.entries(keys)), required };
}

/** Per-verb intake tables, built once for the process. A Map lookup (not a
 * property read) so `constructor` and friends are unknown options like any
 * other name. */
const INTAKE: ReadonlyMap<string, VerbIntake> = new Map([
  ['findOne', verb(FIND_ONE)],
  [
    'findMany',
    verb({
      ...FIND_ONE,
      page: 'page',
      pageSize: 'pageSize',
      offset: 'skip',
      distinct: 'array',
      stream: 'free',
      cursor: 'object',
      take: 'free',
      skip: 'skip',
    }),
  ],
  [
    '$raw',
    verb({
      ...PROJECTION,
      ...COMMON,
      where: 'object',
      orderBy: 'object',
      page: 'page',
      pageSize: 'pageSize',
      lock: 'free',
      stream: 'free',
    }),
  ],
  ['count', verb(COUNT)],
  ['aggregate', verb({ ...COUNT, ...AGGREGATES })],
  [
    'groupBy',
    verb({
      ...COUNT,
      ...AGGREGATES,
      by: 'array',
      having: 'object',
      orderBy: 'object',
      page: 'page',
      pageSize: 'pageSize',
    }, ['by']),
  ],
  ['create', verb({ ...PROJECTION, ...COMMON, data: 'object' }, ['data'])],
  [
    'update',
    verb({
      ...PROJECTION,
      ...COMMON,
      where: 'object',
      data: 'object',
      ifVersion: 'free',
      withDeleted: 'boolean',
      onlyDeleted: 'boolean',
    }, ['where', 'data']),
  ],
  [
    'upsert',
    verb({
      ...PROJECTION,
      ...COMMON,
      where: 'object',
      create: 'object',
      update: 'object',
      ifVersion: 'free',
      withDeleted: 'boolean',
      onlyDeleted: 'boolean',
    }, ['where', 'create', 'update']),
  ],
  [
    'delete',
    verb({
      ...PROJECTION,
      ...COMMON,
      where: 'object',
      ifVersion: 'free',
      withDeleted: 'boolean',
      onlyDeleted: 'boolean',
      force: 'boolean',
    }, ['where']),
  ],
  [
    'restore',
    verb({
      ...PROJECTION,
      ...COMMON,
      where: 'object',
      ifVersion: 'free',
    }, ['where']),
  ],
  [
    'createMany',
    verb({
      ...PROJECTION,
      ...COMMON,
      data: 'rowArray',
      skipDuplicates: 'boolean',
      onConflict: 'object',
      stream: 'free',
      continueOnError: 'boolean',
    }, ['data']),
  ],
  [
    'updateMany',
    verb({
      ...PROJECTION,
      ...COMMON,
      ...VISIBLE,
      ...CLAIM,
      where: 'object',
      data: 'object',
    }, ['where', 'data']),
  ],
  [
    'deleteMany',
    verb({
      ...PROJECTION,
      ...COMMON,
      ...VISIBLE,
      ...CLAIM,
      where: 'object',
      force: 'boolean',
    }, ['where']),
  ],
  [
    'restoreMany',
    verb({
      ...PROJECTION,
      ...COMMON,
      ...CLAIM,
      pruned: 'boolean',
      where: 'object',
    }, ['where']),
  ],
  [
    '$translations',
    verb({ where: 'object', signal: 'signal', label: 'label' }, ['where']),
  ],
  [
    '$deleteTranslation',
    verb({
      where: 'object',
      lang: 'lang',
      signal: 'signal',
      label: 'label',
    }, ['where', 'lang']),
  ],
]);

/** Why a missing member is fatal, where a spec sentence already decided it.
 * `where` on the bulk verbs is the one that matters: the runtime treated an
 * omitted key exactly like `where: {}` and rewrote the table (B64). */
const REQUIRED_WHY: Readonly<Record<string, string>> = lookup({
  updateMany:
    ' — `where: {}` is the explicit spelling for every row; an omitted key never means the whole table (docs/querying/verbs.md)',
  deleteMany:
    ' — `where: {}` is the explicit spelling for every row; an omitted key never means the whole table (docs/querying/verbs.md)',
  restoreMany:
    ' — `where: {}` is the explicit spelling for every row; an omitted key never means the whole table (docs/querying/verbs.md)',
});

function isRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Date) && !(value instanceof Uint8Array);
}

/** A query `label`: printable ASCII, no `*`. */
const LABEL = /^[\x20-\x29\x2b-\x7e]{1,128}$/;

/** One member's container. Returns the expectation it failed, or undefined. */
function kindMiss(kind: Kind, value: unknown): string | undefined {
  switch (kind) {
    case 'object':
      return isRecord(value) ? undefined : 'must be an object';
    case 'array':
      return Array.isArray(value) ? undefined : 'must be an array';
    case 'rowArray':
      return Array.isArray(value) && value.every(isRecord)
        ? undefined
        : 'must be an array of objects';
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'must be true or false';
    case 'lang':
      return typeof value === 'string' && value.length > 0
        ? undefined
        : 'must be a non-empty language tag';
    case 'signal':
      return typeof value === 'object' && value !== null &&
          typeof (value as AbortSignal).addEventListener === 'function' &&
          typeof (value as AbortSignal).throwIfAborted === 'function'
        ? undefined
        : 'must be an AbortSignal';
    case 'label':
      // It rides in a SQL comment (B239): no `*`, so nothing can end it.
      return typeof value === 'string' && LABEL.test(value)
        ? undefined
        : 'must be 1–128 printable ASCII characters without `*` — it rides in a /* comment */';
    case 'page':
      return Number.isInteger(value) && (value as number) > 0
        ? undefined
        : 'must be a positive integer';
    case 'pageSize':
    case 'skip':
      return Number.isInteger(value) && (value as number) >= 0
        ? undefined
        : 'must be a non-negative integer';
    default:
      return undefined;
  }
}

/** Prisma's and Drizzle's `orderBy` is a list (B430); cosmo's is one object. */
const ORDER_ARRAY =
  " — its key order is the sort order: { createdAt: 'desc', id: 'desc' } (docs/querying/projection.md)";

/** The verbs whose `lock` is a claim's wait policy, not a read's lock. */
const CLAIM_VERBS = new Set(['updateMany', 'deleteMany', 'restoreMany']);

/** What an `onConflict` from another ORM meant, for the refusal (B319). */
const CONFLICT_HINTS: Readonly<Record<string, string>> = lookup({
  where:
    ' — a bulk upsert has no condition: filter the rows before the call, or upsert one row at a time (`upsert({ where, create, update })`)',
  set:
    " — `onConflict.update` names what to set: 'all', or a list of the columns",
});

/** The option objects nested in a query, closed like its top level (B319):
 * an unknown key there was ignored, so `subscribe: { throtle: 100 }` ran
 * unthrottled and `onConflict: { target, update, where }` updated the rows
 * the `where` meant to keep. */
function nestedOptions(where: string, verb: string, rec: Rec): void {
  const { subscribe, stream, lock, onConflict } = rec;
  if (isRecord(subscribe)) {
    closedOption(where, 'subscribe', subscribe as Rec, [
      'throttle',
      'every',
      'count',
    ]);
  }
  if (isRecord(stream)) closedOption(where, 'stream', stream as Rec, ['chunk']);
  if (isRecord(lock)) {
    closedOption(
      where,
      'lock',
      lock as Rec,
      CLAIM_VERBS.has(verb)
        ? ['skipLocked', 'nowait']
        : ['mode', 'skipLocked', 'nowait'],
    );
  }
  if (isRecord(onConflict)) {
    closedOption(
      where,
      'onConflict',
      onConflict as Rec,
      ['target', 'update'],
      CONFLICT_HINTS,
    );
  }
}

/** The one intake step, run at the top of every verb. Returns the query as
 * a record so the caller can keep using it. */
function intake(model: RuntimeModel, name: string, query: unknown): Rec {
  const spec = INTAKE.get(name)!;
  if (!isRecord(query)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${model.key}.${name}: the query must be an object, got ${
        showValue(query)
      }`,
    });
  }
  const rec = query as Rec;
  for (const key of Object.keys(rec)) {
    const kind = spec.keys.get(key);
    if (kind === undefined) {
      const near = nearestName(key, spec.keys.keys());
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${model.key}.${name}: unknown option '${key}'${
          near === undefined ? '' : ` (did you mean '${near}'?)`
        }`,
      });
    }
    const value = rec[key];
    if (value === undefined) continue;
    const miss = kindMiss(kind, value);
    if (miss !== undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${model.key}.${name}: \`${key}\` ${miss}, got ${
          showValue(value)
        }${key === 'orderBy' && Array.isArray(value) ? ORDER_ARRAY : ''}`,
      });
    }
  }
  nestedOptions(`${model.key}.${name}`, name, rec);
  // The offset is a product, and a product of two safe integers need not be
  // one: `page: 1e15` bound an offset the driver had already rounded.
  const page = rec.page;
  const size = rec.pageSize;
  if (
    typeof page === 'number' && typeof size === 'number' &&
    !Number.isSafeInteger((page - 1) * size)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model.key}.${name}: \`page\` ${page} × \`pageSize\` ${size} overflows an exact offset — the value the driver would bind is rounded`,
    });
  }
  for (const key of spec.required) {
    if (rec[key] === undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${model.key}.${name}: \`${key}\` is required${
          REQUIRED_WHY[name] !== undefined && key === 'where'
            ? REQUIRED_WHY[name]
            : ''
        }`,
      });
    }
  }
  return rec;
}

/** The two pagination modes are alternatives, not a menu
 * (specs/pagination.md: "Mode mixing — hard exclusion"). The type layer
 * `never`-blocks each branch's fields on the other; an untyped caller got a
 * silent winner instead — a cursor beside `page` dropped the offset knobs,
 * and a standalone `take`/`skip` was ignored outright. `pageSize` without
 * `page` is NOT one of these: both are independently optional, page one is
 * the documented default, and every embed spells its window that way. */
function pageMode(model: RuntimeModel, query: Rec): void {
  const cursor = query.cursor !== undefined;
  // An offset is the page's start, so a page number beside it is a second
  // answer to the same question (B254).
  if (query.offset !== undefined && query.page !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model.key}.findMany: \`offset\` cannot be combined with \`page\` — an offset page is { offset, pageSize }, a numbered one { page, pageSize } (docs/querying/pagination.md)`,
    });
  }
  // `find`, not a loop with a throw inside: the merged coverage of such a
  // loop loses its fall-through branch now and then.
  const given = (key: string) => query[key] !== undefined;
  if (!cursor) {
    const key = ['take', 'skip'].find(given);
    if (key === undefined) return;
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model.key}.findMany: \`${key}\` needs a \`cursor\` — the offset form is \`page\`/\`pageSize\`, or \`offset\`/\`pageSize\` (docs/querying/pagination.md)`,
    });
  }
  const key = ['page', 'pageSize', 'offset'].find(given);
  if (key === undefined) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message:
      `cosmo: ${model.key}.findMany: \`cursor\` cannot be combined with \`${key}\` — cursor and offset pagination are alternatives (docs/querying/pagination.md)`,
  });
}

/** A singular write addressed through a unique the database holds among
 * live rows only (B251), with the deleted rows in view — `withDeleted`,
 * `onlyDeleted`, or a `restore` — is refused before any SQL: among those
 * rows the key may repeat, which the guard found only once it did, and
 * named as a dropped constraint. */
function liveUniqueGuard(model: RuntimeModel, verb: string, query: Rec): void {
  const live = model.meta.liveUniques;
  if (live === undefined) return;
  const deleted = query.withDeleted === true || query.onlyDeleted === true ||
    verb === 'restore';
  if (!deleted) return;
  const where = query.where as Rec;
  const keys = Object.keys(where).filter((key) => where[key] !== undefined);
  for (const label of live) {
    const group = model.meta.uniques[label];
    if (group.length !== keys.length || !group.every((p) => keys.includes(p))) {
      continue;
    }
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${model.key}.${verb}: \`${
        group.join(', ')
      }\` is unique among live rows only (a partial index WHERE ${
        model.meta.columns[model.meta.deletedAt!].column
      } IS NULL), and ${
        verb === 'restore' ? 'a restore' : 'withDeleted / onlyDeleted'
      } reaches deleted rows, where it may repeat — address the row by its primary key, found with findOne first (docs/soft-delete.md "Uniqueness")`,
    });
  }
}

/** A transaction of cosmo's own around several statements (a chunked
 * `createMany`, a write and its re-read). The statements mapped their own
 * failures and pass through `mapError` unchanged; a failure of BEGIN or
 * COMMIT itself — a deferred constraint checked at commit — maps here.
 *
 * A plan an `ALTER COLUMN … TYPE` made stale runs again (B383): the driver
 * re-prepares such a statement by itself only outside a transaction, and
 * the caller opened none here and has no `retry` to turn on. Nothing ran —
 * the transaction rolled back — and the stale statement is gone with it, so
 * the next attempt prepares it afresh. One attempt per stale statement: a
 * write and its re-read are two, as are a chunked `createMany`'s full slices
 * and its last one. */
export async function ownTransaction<R>(
  core: ClientCore,
  body: (tx: Sql) => Promise<R>,
): Promise<R> {
  const attempt = (left: number): Promise<R> =>
    (core.sql.begin((tx) => body(tx as unknown as Sql)) as Promise<R>)
      .catch((error) => {
        if (left === 0 || !staleCachedPlan(error)) throw error;
        return attempt(left - 1);
      });
  try {
    return await attempt(STALE_PLAN_RETRIES);
  } catch (error) {
    throw mapError(core.schema, error);
  }
}

/** How many times `ownTransaction` runs again on a stale plan: the two
 * statements a re-read write or a chunked `createMany` prepares, and one
 * spare. */
const STALE_PLAN_RETRIES = 3;

/** The bulk verbs after intake: a count cannot be projected, so `select` /
 * `omit` / `include` (and `continueOnError`) exist only under `stream`
 * (specs/mutations.md: "Projections on bulk — `never`-blocked unless
 * `stream: true`"). Silently ignoring them was a standing lie. */
function bulkIntake(model: RuntimeModel, name: string, raw: unknown): Rec {
  const query = intake(model, name, raw);
  if (query.stream === undefined) {
    for (const key of ['select', 'omit', 'include', 'continueOnError']) {
      if (query[key] !== undefined) {
        throw new CosmoError({
          reason: 'invalid-query',
          message:
            `cosmo: ${model.key}.${name}: \`${key}\` needs \`stream: true\` — a bulk verb resolves a count, which cannot be projected (docs/querying/bulk-writes.md)`,
        });
      }
    }
    return query;
  }
  // A mutation stream emits one row per affected row; the chunked object
  // form is findMany's (specs/streaming-reads.md), and anything else was a
  // silent fall back to the plain count.
  if (query.stream !== true) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${model.key}.${name}: \`stream\` must be true, got ${
        showValue(query.stream)
      } — the { chunk } form belongs to findMany (docs/streaming-reads.md)`,
    });
  }
  return query;
}

export function buildModelClient(
  core: ClientCore,
  model: RuntimeModel,
  live: LiveContext,
): Rec {
  const op = (verb: string, query?: Rec): Op =>
    query === undefined ? { model: model.key, verb } : {
      model: model.key,
      verb,
      query,
    };
  /** The client's tenancy as the query's reserved `$scope` member
   * (specs/tenant-scopes.md), stamped after intake — which refuses the key
   * from a caller — so the compile and the statement cache both see it. */
  const tenancy = core.tenant === undefined
    ? undefined
    : core.tenant === 'unscoped'
    ? 'unscoped'
    : { [core.tenant.prop]: core.tenant.value };
  // `false` in a select / include is dropped here too (B342), past every
  // verb's intake.
  const scoped = (raw: Rec): Rec => {
    const query = withoutUnselected(core.schema, model, raw);
    return tenancy === undefined ? query : { ...query, $scope: tenancy };
  };
  /** A cursor token in `cursor.after` (B424) decoded to its values,
   * before the statement cache reads the query. */
  const untoken = (query: Rec): Rec => {
    const cursor = untokenCursor(model, 'findMany', query.cursor);
    return cursor === query.cursor ? query : { ...query, cursor };
  };
  /** The effective signal of one call (specs/cancellation.md): the query's
   * own `signal` beside the connection scope's — a $transaction's `signal`
   * option, when this client is a transaction's. A batch adoption ands in
   * the adopting transaction's on top (query-promise.ts). */
  const signalOf = (query: Rec) =>
    anySignal(query.signal as AbortSignal | undefined, core.signal);
  /** `toSQL()`: the statement as it would dispatch on the client's own
   * connection, compiled through the cache and never awaited. Always the
   * primary's instance — the text is node-independent, and a describer must
   * not depend on which replica a round-robin would have picked
   * (specs/read-replicas.md "Lifecycle"). */
  const sqlOf = (compiled: Compiled) => describe(core.sql, compiled.statement);

  /** The registrations one read's footprint becomes (specs/read-cache.md
   * "Registration and eviction"): the same shape a subscription indexes,
   * minus everything only a refresh uses. Equality narrowing is sound only
   * while a table plays exactly one role, exactly as it is there. */
  const registrations = (
    query: Rec,
    footprint: Footprint,
  ): ReadonlyMap<string, TableReg> => {
    const equality = extractLiveEquality(core.schema, model, query);
    const tables = new Map<string, TableReg>();
    for (const [key, entry] of footprint) {
      const single = entry.scopes === 1;
      tables.set(key, {
        columns: entry.columns,
        eq: single ? equality.get(key) ?? null : null,
        count: entry.counted ? entry.count : null,
        place: entry.placed ? entry.place : null,
      });
    }
    return tables;
  };

  /** One read that may be answered from the read cache
   * (specs/read-cache.md). Returns undefined when this read does not cache
   * — no cache configured, inside a transaction (its own snapshot), a model
   * the client did not name, or a query with no canonical key (a `$sql`
   * fragment puts a function in the query object) — and the caller runs its
   * ordinary routed path instead.
   *
   * A cached read runs on the primary. A standby can be behind a commit the
   * engine has already marked, and admission has no way to prove it is not;
   * the reads this touches hit the database once per TTL or invalidation,
   * so the primary carries them cheaply. */
  const cached = <B extends Compiled, R>(
    verb: string,
    query: Rec,
    sql: Sql | undefined,
    compile: (ctx: Ctx) => B,
    shape: (raw: Rec[], compiled: B) => R | Promise<R>,
    signal: AbortSignal | undefined,
  ): Promise<R> | undefined => {
    const store = core.readCache;
    // A connection handed in is a transaction's — this scope's, or the one
    // that adopted the query out of a batch (query-promise.ts). Either way
    // the read runs inside somebody's snapshot and is nobody's to cache.
    if (store === undefined || sql !== undefined) return undefined;
    if (core.transaction === true) return undefined;
    const ttl = store.ttlFor(model.key);
    if (ttl === undefined) return undefined;
    // The client's language is part of the answer, and unlike `query.lang`
    // it is not in the query object.
    const key = literalKey(
      `${model.key}.${verb}@${core.defaultLang ?? ''}`,
      query,
    );
    if (key === undefined) return undefined;
    const read = compileThrough(
      core.cache,
      `${model.key}.cached:${verb}`,
      query,
      core.sql,
      () => {
        const ctx = ctxFor(core, query);
        ctx.footprint = new Map();
        return ctx;
      },
      (ctx) => ({ ...compile(ctx), footprint: ctx.footprint! }),
    );
    return (async () => {
      const raw = await store.read(
        key,
        ttl,
        () => registrations(query, read.footprint),
        // The shared statement runs under the flight's signal, never this
        // caller's: another reader's abort must not reject this one (B170).
        (flight) => runStatement<Rec[]>(core, op(verb), read.statement, flight),
        model.key,
        signal,
      );
      return await shape(raw, read as unknown as B);
    })();
  };

  /** One read, routed (specs/read-replicas.md "Routing"). Inside a
   * transaction the scope's connection is the only choice; outside one the
   * router picks a replica, and a connection-level failure there parks that
   * node and retries the read once on the primary. `run` receives the node's
   * connection (undefined for the primary) and the `Op` naming it. */
  /** The reader a read's handles bind to (specs/lazy-bytes.md): the node
   * the read ran on — a replica's, or the scope's own — but never a batch
   * transaction's connection (`batch`), which is back in the pool by the
   * time the caller holds the rows. */
  const readerFor = (batch: Sql | undefined, target: Sql | undefined) =>
    bytesReader(core, batch === undefined ? target : undefined);

  const routed = async <R>(
    verb: string,
    scope: Sql | undefined,
    run: (sql: Sql | undefined, op: Op) => Promise<R>,
  ): Promise<R> => {
    const router = core.readers;
    if (scope !== undefined || router === undefined) {
      return await run(scope, op(verb));
    }
    const node = router.pick();
    if (node === null) return await run(undefined, op(verb));
    try {
      return await run(node.sql, {
        model: model.key,
        verb,
        replica: node.index,
      });
    } catch (error) {
      if (!router.failed(node, error)) throw error;
      return await run(undefined, op(verb));
    }
  };

  /** Compile `verb` over `query` through the statement cache
   * (specs/statement-cache.md), on the dispatching connection. */
  const compiled = <B extends Compiled>(
    verb: string,
    query: Rec,
    sql: Sql | undefined,
    compile: (ctx: Ctx) => B,
  ): B =>
    compileThrough(
      core.cache,
      `${model.key}.${verb}`,
      query,
      sql ?? core.sql,
      () => ctxFor(core, query, sql),
      compile,
    );

  // Mutations: one statement, then its self-write images go to the sink of
  // the scope that ran it — the adopting transaction's when a batch
  // $transaction dispatched the query, else this core's
  // (specs/subscription-selfwrite.md "At commit").
  const singular = (
    verb: string,
    compile: (ctx: Ctx) => CompiledMutation,
    query: Rec,
  ) => {
    liveUniqueGuard(model, verb, query);
    return queryPromise(
      async (sql?: Sql, adopted?: SelfWriteContext, signal?: AbortSignal) => {
        const selfWrite = sql === undefined ? core.selfWrite : adopted;
        // Outside a transaction a lost insert race re-runs the statement
        // (B122); inside one the violation aborted the transaction, so it
        // surfaces as the retryable ConcurrencyError.
        const inside = sql !== undefined || core.transaction === true;
        /** The write, and — when it set off a foreign-key action — the
         * returned tree read again on the same connection (B320). */
        const run = async (on: Sql | undefined) => {
          const result = await executeSingular(
            core,
            op(verb, query),
            mutation(verb, query, on, compile, selfWrite),
            query.ifVersion as number | undefined,
            signal,
          );
          if (result.row === null) {
            notFound(
              core.schema,
              model,
              verb,
              typeof core.tenant === 'object',
            );
          }
          if (result.image === undefined) return result;
          const row = await rereadSingular(
            core,
            op(verb),
            model,
            query,
            on,
            result.image,
            signal,
            verb === 'delete' ? result.row : undefined,
          );
          return { row, images: result.images };
        };
        for (let attempt = 1;; attempt++) {
          const compiled = mutation(verb, query, sql, compile, selfWrite);
          let result;
          try {
            // Outside a transaction, the write and its re-read take one of
            // cosmo's own, so nothing commits between them.
            result = compiled.reread === true && !inside
              ? await ownTransaction(core, run)
              : await run(sql);
          } catch (error) {
            const race = lostRace(compiled, error);
            if (race === false) throw error;
            if (inside) {
              // A row soft-delete hid may be the cause: that is no race,
              // and re-running the transaction would not change it.
              throw race === 'certain'
                ? raceError(op(verb), error as Error)
                : error;
            }
            if (attempt === RACE_ATTEMPTS) throw error;
            continue;
          }
          selfWrite?.push(result.images);
          return result.row;
        }
      },
      () => sqlOf(mutation(verb, query, undefined, compile, core.selfWrite)),
      signalOf(query),
    );
  };

  /** A `create` / `update` streaming bytes into `LazyBytes` columns
   * (specs/lazy-bytes.md "Writes"), in one transaction — the caller's, or
   * one of its own: the row is written without them (only its key read
   * back), each source is COPYed into a temporary table and set with one
   * UPDATE, and the row is read back with the call's projection. Never run
   * twice: a source is consumed once, so a stale plan or a lost race is the
   * caller's to retry. */
  const streamedWrite = (
    verb: 'create' | 'update',
    query: Rec,
    streams: [string, ByteSource][],
  ) => {
    liveUniqueGuard(model, verb, query);
    const rest: Rec = { ...(query.data as Rec) };
    // A created row holds an empty value until its bytes are set — the
    // column may be NOT NULL; an updated one keeps its own meanwhile.
    for (const [prop] of streams) {
      if (verb === 'create') rest[prop] = new Uint8Array(0);
      else delete rest[prop];
    }
    const keys: Rec = {};
    for (const key of model.meta.primaryKey) keys[key] = true;
    const { include: _include, omit: _omit, ...plain } = query;
    const base: Rec = { ...plain, data: rest, select: keys };
    const compile = (ctx: Ctx) =>
      verb === 'create'
        ? compileCreate(ctx, model, base)
        : compileUpdate(ctx, model, base);
    return queryPromise(
      async (sql?: Sql, adopted?: SelfWriteContext, given?: AbortSignal) => {
        const selfWrite = sql === undefined ? core.selfWrite : adopted;
        // `queryTimeout` covers the whole streamed write (B407): the COPY
        // waits on the app's source, which no statement deadline sees. A
        // caller's own signal replaces it, as it does a statement's.
        const whole = given === undefined
          ? spanDeadline(core, op(verb, base))
          : undefined;
        const signal = given ?? whole?.signal;
        const body = async (on: Sql) => {
          const written = await executeSingular(
            core,
            op(verb, base),
            mutation(verb, base, on, compile, selfWrite),
            base.ifVersion as number | undefined,
            signal,
          );
          if (written.row === null) {
            notFound(core.schema, model, verb, typeof core.tenant === 'object');
          }
          const where: Rec = {};
          for (const key of model.meta.primaryKey) {
            where[key] = written.row[key];
          }
          const ctx = ctxFor(core, base, on);
          for (const [prop, source] of streams) {
            await setBytes(ctx, on, verb, prop, source, where, signal);
          }
          const read: Rec = {
            select: query.select,
            include: query.include,
            omit: query.omit,
            where,
            withDeleted: true,
            $scope: query.$scope,
          };
          const back = compileFindOne(ctxFor(core, read, on), model, read);
          const rows = await fetchRows(
            core,
            op(verb),
            back.statement,
            back.plan,
            signal,
            // A batch's connection is back in the pool when the caller
            // reads; a callback's scope is its own core.
            bytesReader(core),
          );
          return { row: rows[0], images: written.images };
        };
        let result: Awaited<ReturnType<typeof body>>;
        try {
          result = sql !== undefined || core.transaction === true
            ? await body(sql ?? core.sql)
            : await (core.sql.begin((tx) =>
              body(tx as unknown as Sql)
            ) as Promise<Awaited<ReturnType<typeof body>>>).catch((error) => {
              throw mapError(core.schema, error);
            });
        } catch (error) {
          throw timedOut(error);
        } finally {
          whole?.clear();
        }
        selfWrite?.push(result.images);
        return result.row;
      },
      () => sqlOf(mutation(verb, base, undefined, compile, core.selfWrite)),
      signalOf(query),
    );
  };

  /** One streamed column's bytes: COPYed into a temporary table, one row
   * per chunk, then set in one UPDATE of the row `where` names. The table
   * is dropped after, and on commit should a failure leave it. */
  const setBytes = async (
    ctx: Ctx,
    on: Sql,
    verb: string,
    prop: string,
    source: ByteSource,
    where: Rec,
    signal: AbortSignal | undefined,
  ) => {
    const temp = `cosmo_lazy_${++lazyWrites}`;
    const table = ident(on, temp);
    await runStatement(
      core,
      op(verb),
      on`create temp table ${table} (n int not null, b bytea not null) on commit drop`,
      signal,
    );
    try {
      await copyBytes(
        on,
        temp,
        source,
        `${model.key}.${verb}: data.${prop}`,
        signal,
      );
    } catch (error) {
      // An abort is the signal's own reason, as a statement's is.
      throw signal?.aborted === true && error === signal.reason
        ? error
        : mapError(core.schema, error, op(verb));
    }
    const match = model.meta.primaryKey.map((key) =>
      on`${ident(on, columnOf(model, key).column)} = ${
        columnValue(ctx, model, key, where[key], ['where', key])
      }`
    );
    await runStatement(
      core,
      op(verb),
      on`update ${tableRef(ctx, model.meta.schema, model.meta.table)} set ${
        ident(on, columnOf(model, prop).column)
      } = (select coalesce(string_agg(b, ''::bytea order by n), ''::bytea) from ${table}) where ${
        joinFragments(ctx, match, ' and ')
      }`,
      signal,
    );
    await runStatement(core, op(verb), on`drop table ${table}`, signal);
  };

  const bulk = (
    kind: StreamKind,
    compile: (ctx: Ctx) => CompiledMutation,
    query: Rec,
  ) => {
    if (query.stream === true) {
      return runMutationStream(core, model, query, kind);
    }
    const verb = `${kind}Many`;
    return queryPromise(
      async (sql?: Sql, adopted?: SelfWriteContext, signal?: AbortSignal) => {
        const selfWrite = sql === undefined ? core.selfWrite : adopted;
        const { count, images } = await executeCount(
          core,
          op(verb, query),
          mutation(verb, query, sql, compile, selfWrite),
          signal,
        );
        selfWrite?.push(images);
        return count;
      },
      () => sqlOf(mutation(verb, query, undefined, compile, core.selfWrite)),
      signalOf(query),
    );
  };

  /** A `createMany` too large for one statement (specs/mutations.md
   * "`createMany` at scale"): its slices run in order on one connection,
   * inside the caller's transaction or else one of its own, so the call
   * stays all-or-nothing. The count is the slices' sum, and the self-write
   * images reach the sink once the whole call has committed. `toSQL()`
   * describes the first slice's statement. */
  const chunkedCreateMany = (query: Rec, chunks: Rec[][]) => {
    const verb = 'createMany';
    const statementOf = (
      data: Rec[],
      sql: Sql | undefined,
      selfWrite: SelfWriteContext | undefined,
    ) => {
      const slice = { ...query, data };
      return mutation(
        verb,
        slice,
        sql,
        (ctx) => compileCreateMany(ctx, model, slice),
        selfWrite,
      );
    };
    return queryPromise(
      async (sql?: Sql, adopted?: SelfWriteContext, signal?: AbortSignal) => {
        const selfWrite = sql === undefined ? core.selfWrite : adopted;
        const all = async (on: Sql | undefined) => {
          let count = 0;
          const images: SelfWriteImages[] = [];
          for (const data of chunks) {
            const result = await executeCount(
              core,
              op(verb, { ...query, data }),
              statementOf(data, on, selfWrite),
              signal,
            );
            count += result.count;
            images.push(...result.images);
          }
          return { count, images };
        };
        const { count, images } = sql !== undefined || core.transaction === true
          ? await all(sql)
          : await ownTransaction(core, all);
        selfWrite?.push(images);
        return count;
      },
      () => sqlOf(statementOf(chunks[0], undefined, core.selfWrite)),
      signalOf(query),
    );
  };

  /** Mutations key on the watched written tables too (`mutationEnv`). */
  const mutation = (
    verb: string,
    query: Rec,
    sql: Sql | undefined,
    compile: (ctx: Ctx) => CompiledMutation,
    selfWrite: SelfWriteContext | undefined,
  ): CompiledMutation =>
    compileThrough(
      // A large batch compiles outside the cache (B245): its shape holds a
      // value per row and column, recorded, extracted and compared for an
      // entry too big to keep, which no other call's row count would hit.
      Array.isArray(query.data) && query.data.length > UNCACHED_ROWS
        ? undefined
        : core.cache,
      `${model.key}.${verb}`,
      query,
      sql ?? core.sql,
      () => ctxFor(core, query, sql, selfWrite),
      compile,
      mutationEnv,
    );

  /** `findMany({ stream })` (specs/streaming-reads.md) and
   * `$raw(source, { stream })` (B95): the array form's statement walked
   * through the driver's cursor. `compile` builds it from the query without
   * the `stream` key — for findMany that is the array form's cache entry.
   * The knobs the type layer never-blocks beside `stream` (`blocked`) are
   * rejected here for untyped callers. */
  const rowStream = (
    verb: 'findMany' | '$raw',
    query: Rec,
    blocked: readonly string[],
    compile: (rest: Rec, sql?: Sql) => CompiledRead,
    remap?: (read: CompiledRead) => (raised: unknown) => Error | undefined,
  ): RowStream<Rec> => {
    const { stream, ...rest } = query;
    const chunk = stream === true ? DEFAULT_CHUNK : streamChunk(stream);
    if (chunk === undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key}.${verb}: \`stream\` takes true or { chunk: <positive integer> }`,
      });
    }
    for (const key of blocked) {
      if (rest[key] !== undefined) {
        throw new CosmoError({
          reason: 'invalid-query',
          message:
            `cosmo: ${model.key}.${verb}: \`stream\` cannot be combined with \`${key}\``,
        });
      }
    }
    const walk = (sql: Sql | undefined, on: Op) => {
      const read = compile(rest, sql);
      return runCursor(
        core,
        on,
        read.statement,
        read.plan,
        chunk,
        signalOf(query),
        remap?.(read),
        sql,
      );
    };
    /** A routed walk (specs/read-replicas.md "Failover"): a replica that
     * could not be reached restarts on the primary, but **only before the
     * first row** — a cursor that has already delivered rows cannot be
     * rerun without delivering them twice, so that loss surfaces to the
     * consumer instead. */
    async function* routedWalk(): AsyncGenerator<Rec, void, undefined> {
      const router = core.readers;
      const node = router === undefined ? null : router.pick();
      if (node !== null) {
        let delivered = false;
        try {
          for await (
            const row of walk(node.sql, {
              model: model.key,
              verb,
              replica: node.index,
            })
          ) {
            delivered = true;
            yield row;
          }
          return;
        } catch (error) {
          // A cursor that has already handed rows over cannot be restarted
          // without delivering them twice: that loss is the consumer's.
          if (delivered) throw error;
          if (!router!.failed(node, error)) throw error;
        }
      }
      yield* walk(undefined, op(verb));
    }
    return {
      [Symbol.asyncIterator]: () => routedWalk(),
      toSQL: () => sqlOf(compile(rest)),
    };
  };

  /** `lock` (specs/row-locking.md) for untyped callers: the type layer
   * confines it to a transaction's clients and never-blocks `subscribe`
   * beside it. Checked at construction — a batch adoption onto a
   * transaction does not rescue a lock the plain client was handed. */
  const lockGuard = (verb: string, query: Rec) => {
    if (query.lock === undefined) return;
    if (core.transaction !== true) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key}.${verb}: \`lock\` needs a transaction — a row lock outside one is released when the statement ends (docs/transactions/row-locks.md)`,
      });
    }
    if (isSubscribeQuery(query)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key}.${verb}: \`lock\` cannot be combined with \`subscribe\` — a live query never locks`,
      });
    }
  };

  /** A live query never runs inside `$transaction` (docs/live-queries.md):
   * its first read would see the transaction's uncommitted state and it
   * would outlive the transaction (B373). */
  const subscribe = (
    query: Rec,
    kind: Parameters<typeof createSubscription>[3],
  ) => {
    if (core.transaction === true) {
      throw new CosmoError({
        reason: 'invalid-state',
        message:
          `cosmo: ${model.key}.${kind}: \`subscribe\` on a transaction's client — a live query never runs inside \`$transaction\`; open it on the root client (\`client.${model.key}.${kind}({ …, subscribe: true })\`)`,
      });
    }
    return createSubscription(live, model, query, kind);
  };

  /** Prisma's names for `findOne` (B430): a call says what to write, where
   * it was `TypeError: … is not a function`. */
  const notAVerb = (name: string, why: string) => () => {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model.key}.${name} does not exist — use ${model.key}.findOne, which ${why} (docs/querying/verbs.md)`,
    });
  };
  const client: Rec = {
    cursorOf: (values: unknown) => cursorToken(model, values),
    findFirst: notAVerb('findFirst', 'takes any where'),
    findUnique: notAVerb('findUnique', 'takes a unique where too'),
    findFirstOrThrow: notAVerb('findFirstOrThrow', 'returns null for no row'),
    findUniqueOrThrow: notAVerb('findUniqueOrThrow', 'returns null for no row'),
    findOne: (raw: Rec = {}) => {
      const query = scoped(intake(model, 'findOne', raw));
      lockGuard('findOne', query);
      if (isSubscribeQuery(query)) {
        return subscribe(query, 'findOne');
      }
      const compile = (sql?: Sql) =>
        compiled(
          'findOne',
          query,
          sql,
          (ctx) => compileFindOne(ctx, model, query),
        );
      return queryPromise(
        (sql?: Sql, _adopted?: SelfWriteContext, signal?: AbortSignal) =>
          cached(
            'findOne',
            query,
            sql,
            (ctx) => compileFindOne(ctx, model, query),
            (raw, read) =>
              shapeRows(raw, read.plan, bytesReader(core)).then((rows) =>
                rows[0] ?? null
              ),
            signal,
          ) ??
            routed('findOne', sql, async (target, on) => {
              const read = compile(target);
              const rows = await fetchRows(
                core,
                on,
                read.statement,
                read.plan,
                signal,
                readerFor(sql, target),
              );
              return rows[0] ?? null;
            }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    findMany: (raw: Rec = {}) => {
      const query = untoken(scoped(intake(model, 'findMany', raw)));
      lockGuard('findMany', query);
      // `stream` owns the pagination keys before the mode rule does: a
      // streamed read paginates with none of them, so "`take` needs a
      // `cursor`" would send the caller to add one and fail again on the
      // cursor. `rowStream` names `stream` as the conflict and ends it.
      if (query.stream !== undefined) {
        return rowStream(
          'findMany',
          query,
          [
            'subscribe',
            'page',
            'pageSize',
            'offset',
            'cursor',
            'take',
            'skip',
          ],
          (rest, sql) =>
            compiled(
              'findMany',
              rest,
              sql,
              (ctx) => compileFindMany(ctx, model, rest),
            ),
        );
      }
      pageMode(model, query);
      if (isSubscribeQuery(query)) {
        return subscribe(query, 'findMany');
      }
      const compile = (sql?: Sql) =>
        compiled(
          'findMany',
          query,
          sql,
          (ctx) => compileFindMany(ctx, model, query),
        );
      return queryPromise(
        (sql?: Sql, _adopted?: SelfWriteContext, signal?: AbortSignal) =>
          cached(
            'findMany',
            query,
            sql,
            (ctx) => compileFindMany(ctx, model, query),
            async (raw, read) => {
              const rows = await shapeRows(raw, read.plan, bytesReader(core));
              if (read.reversed) rows.reverse();
              return rows;
            },
            signal,
          ) ??
            routed('findMany', sql, async (target, on) => {
              const read = compile(target);
              const rows = await fetchRows(
                core,
                on,
                read.statement,
                read.plan,
                signal,
                readerFor(sql, target),
              );
              if (read.reversed) rows.reverse();
              return rows;
            }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    // A raw row source (specs/raw-sql.md). Not routed through the statement
    // cache: the source is not part of the query object the shape key sees.
    $raw: (source: (sql: Sql) => Fragment, raw: Rec = {}) => {
      const query = scoped(intake(model, '$raw', raw));
      if (typeof source !== 'function') {
        throw new CosmoError({
          reason: 'invalid-query',
          message:
            `cosmo: ${model.key}.$raw: the source must be a function taking the driver's \`sql\`, got ${
              showValue(source)
            } (docs/raw-sql.md)`,
        });
      }
      const compileWith = (rest: Rec, sql?: Sql) => {
        const ctx = ctxFor(core, rest, sql);
        return compileRaw(
          ctx,
          model,
          userFragment(ctx.sql, source(ctx.sql), `${model.key}.$raw`),
          rest,
        );
      };
      const remap = (read: CompiledRead) => (raised: unknown) =>
        rawSourceError(model.key, read.source!, raised);
      if (query.stream !== undefined) {
        return rowStream(
          '$raw',
          query,
          ['page', 'pageSize'],
          compileWith,
          remap,
        );
      }
      const compile = (sql?: Sql) => compileWith(query, sql);
      return queryPromise(
        (sql?: Sql, _adopted?: SelfWriteContext, signal?: AbortSignal) =>
          routed('$raw', sql, async (target, on) => {
            const read = compile(target);
            return await fetchRows(
              core,
              on,
              read.statement,
              read.plan,
              signal,
              readerFor(sql, target),
              remap(read),
            );
          }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    count: (raw: Rec = {}) => {
      const query = scoped(intake(model, 'count', raw));
      if (isSubscribeQuery(query)) {
        return subscribe(query, 'count');
      }
      const compile = (sql?: Sql) =>
        compiled(
          'count',
          query,
          sql,
          (ctx) => ({ statement: compileCount(ctx, model, query) }),
        );
      return queryPromise(
        (sql?: Sql, _adopted?: SelfWriteContext, signal?: AbortSignal) =>
          cached(
            'count',
            query,
            sql,
            (ctx) => ({ statement: compileCount(ctx, model, query) }),
            (raw) => Number(raw[0].n),
            signal,
          ) ??
            routed('count', sql, async (target, on) => {
              const [row] = await runStatement<Rec[]>(
                core,
                on,
                compile(target).statement,
                signal,
              );
              return Number(row.n);
            }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    aggregate: (raw: Rec = {}) => {
      const query = scoped(intake(model, 'aggregate', raw));
      if (isSubscribeQuery(query)) {
        return subscribe(query, 'aggregate');
      }
      const compile = (sql?: Sql) =>
        compiled(
          'aggregate',
          query,
          sql,
          (ctx) => compileAggregate(ctx, model, query),
        );
      return queryPromise(
        (sql?: Sql, _adopted?: SelfWriteContext, signal?: AbortSignal) =>
          cached(
            'aggregate',
            query,
            sql,
            (ctx) => compileAggregate(ctx, model, query),
            (raw, agg) => agg.assemble(raw[0]),
            signal,
          ) ??
            routed('aggregate', sql, async (target, on) => {
              const agg = compile(target);
              const [row] = await runStatement<Rec[]>(
                core,
                on,
                agg.statement,
                signal,
              );
              return agg.assemble(row);
            }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    groupBy: (raw: Rec) => {
      const query = scoped(intake(model, 'groupBy', raw));
      if (isSubscribeQuery(query)) {
        return subscribe(query, 'groupBy');
      }
      const compile = (sql?: Sql) =>
        compiled(
          'groupBy',
          query,
          sql,
          (ctx) => compileGroupBy(ctx, model, query),
        );
      return queryPromise(
        (sql?: Sql, _adopted?: SelfWriteContext, signal?: AbortSignal) =>
          cached(
            'groupBy',
            query,
            sql,
            (ctx) => compileGroupBy(ctx, model, query),
            (raw, grouped) => raw.map(grouped.assemble),
            signal,
          ) ??
            routed('groupBy', sql, async (target, on) => {
              const grouped = compile(target);
              const rows = await runStatement<Rec[]>(
                core,
                on,
                grouped.statement,
                signal,
              );
              return rows.map(grouped.assemble);
            }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    create: (raw: Rec) => {
      const query = scoped(intake(model, 'create', raw));
      const streams = byteSources(model, query.data as Rec);
      if (streams.length > 0) return streamedWrite('create', query, streams);
      return singular(
        'create',
        (ctx) => compileCreate(ctx, model, query),
        query,
      );
    },
    update: (raw: Rec) => {
      const query = scoped(intake(model, 'update', raw));
      const streams = byteSources(model, query.data as Rec);
      if (streams.length > 0) return streamedWrite('update', query, streams);
      return singular(
        'update',
        (ctx) => compileUpdate(ctx, model, query),
        query,
      );
    },
    upsert: (raw: Rec) => {
      const query = scoped(intake(model, 'upsert', raw));
      return singular(
        'upsert',
        (ctx) => compileUpsert(ctx, model, query),
        query,
      );
    },
    delete: (raw: Rec) => {
      const query = scoped(intake(model, 'delete', raw));
      return singular(
        'delete',
        (ctx) => compileDelete(ctx, model, query),
        query,
      );
    },

    createMany: (raw: Rec) => {
      const query = scoped(bulkIntake(model, 'createMany', raw));
      if (query.onConflict !== undefined) {
        // An upsert is one batch statement (B255): a stream writes row by
        // row, and a skipped duplicate is the other answer to a conflict.
        for (const key of ['skipDuplicates', 'stream']) {
          if (query[key] !== undefined) {
            throw new CosmoError({
              reason: 'invalid-query',
              message:
                `cosmo: ${model.key}.createMany: \`onConflict\` cannot be combined with \`${key}\` (docs/querying/bulk-writes.md "Bulk upsert")`,
            });
          }
        }
      }
      if (query.stream !== true) {
        const chunks = createManyChunks(model, query.data as Rec[]);
        if (chunks.length > 1) return chunkedCreateMany(query, chunks);
      }
      return bulk(
        'create',
        (ctx) => compileCreateMany(ctx, model, query),
        query,
      );
    },
    updateMany: (raw: Rec) => {
      const query = scoped(bulkIntake(model, 'updateMany', raw));
      return bulk(
        'update',
        (ctx) => compileUpdateMany(ctx, model, query),
        query,
      );
    },
    deleteMany: (raw: Rec) => {
      const query = scoped(bulkIntake(model, 'deleteMany', raw));
      return bulk(
        'delete',
        (ctx) => compileDeleteMany(ctx, model, query),
        query,
      );
    },
  };

  if (model.meta.deletedAt !== undefined) {
    client.restore = (raw: Rec) => {
      const query = scoped(intake(model, 'restore', raw));
      return singular(
        'restore',
        (ctx) => compileRestore(ctx, model, query),
        query,
      );
    };
    client.restoreMany = (raw: Rec) => {
      const query = scoped(bulkIntake(model, 'restoreMany', raw));
      return bulk(
        'restore',
        (ctx) => compileRestoreMany(ctx, model, query),
        query,
      );
    };
  }
  if (model.meta.i18n !== undefined) {
    client.$translations = (raw: Rec) => {
      const query = scoped(intake(model, '$translations', raw));
      const compile = (sql?: Sql) =>
        compiled(
          '$translations',
          query,
          sql,
          (ctx) => ({
            statement: compileTranslations(ctx, model, query.where as Rec),
          }),
        );
      return queryPromise(
        async (
          sql?: Sql,
          _adopted?: SelfWriteContext,
          signal?: AbortSignal,
        ) => {
          const rows = await runStatement<Rec[]>(
            core,
            op('$translations'),
            compile(sql).statement,
            signal,
          );
          return rows[0].langs;
        },
        () => sqlOf(compile()),
        signalOf(query),
      );
    };
    client.$deleteTranslation = (raw: Rec) => {
      const query = scoped(intake(model, '$deleteTranslation', raw));
      const compile = (sql?: Sql) =>
        compiled(
          '$deleteTranslation',
          query,
          sql,
          (ctx) => ({
            statement: compileDeleteTranslation(
              ctx,
              model,
              query.where as Rec,
              query.lang as string,
            ),
          }),
        );
      return queryPromise(
        async (
          sql?: Sql,
          _adopted?: SelfWriteContext,
          signal?: AbortSignal,
        ) => {
          const rows = await runStatement<Rec[]>(
            core,
            { ...op('$deleteTranslation'), write: true },
            compile(sql).statement,
            signal,
          );
          const row = rows[0] as {
            parent_found: boolean;
            existed: boolean;
            deleted: unknown;
            remaining: string[];
          };
          if (!row.parent_found || !row.existed) {
            throw new NotFoundError({
              message:
                `cosmo: ${model.key}.$deleteTranslation matched no translation row for lang '${query.lang}'`,
              model: model.key,
              verb: '$deleteTranslation',
            });
          }
          if (Number(row.deleted) === 0) {
            throw new CosmoError({
              reason: 'invalid-query',
              message:
                `cosmo: cannot delete the last remaining translation of a ${model.key} row — remove the parent instead (docs/i18n.md)`,
            });
          }
          return row.remaining;
        },
        () => sqlOf(compile()),
      );
    };
  }
  if (model.meta.kind === 'materializedView') {
    // REFRESH MATERIALIZED VIEW is its own statement by nature — enumerated
    // exception 2 in specs/query-compilation.md.
    client.$refresh = async (options?: { concurrently?: boolean }) => {
      const { sql } = core;
      const view = sql(`${model.meta.schema}.${model.meta.table}`);
      await runStatement(
        core,
        { ...op('$refresh'), untimed: true },
        options?.concurrently === true
          ? sql`refresh materialized view concurrently ${view}`
          : sql`refresh materialized view ${view}`,
      );
      // Replication does not cover matviews: a $refresh through this client
      // is their one invalidation source (specs/subscriptions.md).
      live.engine.markTableStale(model.meta.schema, model.meta.table);
    };
  }
  // The outer scope, from inside one of its client's `$transaction`
  // callbacks, is refused at the call (B213) — before a lazy query, a
  // stream or a live query is even built.
  if (core.transaction !== true) {
    // Every member is a verb.
    for (const [verb, member] of Object.entries(client)) {
      const call = `client.${model.key}.${verb}()`;
      client[verb] = (...args: unknown[]) => {
        refuseOuterScope(core, call);
        return (member as (...a: unknown[]) => unknown)(...args);
      };
    }
  }
  return client;
}

/** The client's own core and live context, read by the model getters. */
const CORE = Symbol('cosmo.core');
const LIVE = Symbol('cosmo.live');

interface Held {
  [CORE]: ClientCore;
  [LIVE]: LiveContext;
}

/** Assemble the model clients + $execute over one connection — the shape
 * shared by the top-level client and both transaction clients
 * (specs/transactions.md: `$execute` lives on BaseClient itself). Each model
 * client is built on first read (`modelsOf`). */
export function buildBaseClient(core: ClientCore, live: LiveContext): Rec {
  const client: Rec & Held = Object.create(modelsOf(core));
  client[CORE] = core;
  client[LIVE] = live;
  client.$execute = core.ended === undefined
    ? outerExecute(core)
    : scopedExecute(core.sql, core.ended);
  return new Proxy(client, { get: missingModel });
}

/** Per schema, the prototype of every client over it: one getter per model
 * that builds the model client on first read and keeps it on the client.
 * A transaction client and a `$scope` client are built per transaction and
 * per request, and a request reaches a few of the schema's models; built
 * eagerly, every model client was paid each time (B260's bench,
 * bench/tenant_bench.ts). The root prototype of a schema with tenant-scoped
 * models refuses them instead (specs/tenant-scopes.md). */
const prototypes = new WeakMap<
  ClientCore['schema'],
  { root: object; every: object }
>();

function modelsOf(core: ClientCore): object {
  let found = prototypes.get(core.schema);
  if (found === undefined) {
    const root: Rec = {};
    const every: Rec = {};
    for (const model of Object.values(core.schema.models)) {
      define(every, model);
      if (model.meta.tenant !== undefined) refuseOnRoot(root, model);
      else define(root, model);
    }
    found = { root, every };
    prototypes.set(core.schema, found);
  }
  return core.tenant === undefined ? found.root : found.every;
}

function define(prototype: Rec, model: RuntimeModel): void {
  Object.defineProperty(prototype, model.key, {
    configurable: true,
    enumerable: true,
    get(this: Held) {
      const value = buildModelClient(this[CORE], model, this[LIVE]);
      Object.defineProperty(this, model.key, {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      return value;
    },
  });
}

/** A transaction client's `$execute` (B186): the driver's tagged template
 * over the transaction's connection, refusing once the transaction ended.
 * Unguarded, a statement sent through it after `$rollback` — or through a
 * callback's client that escaped the callback — ran in whichever session
 * held the pooled connection by then: `` $execute`rollback` `` ended another
 * request's transaction. The driver refuses the same (fork v3.8.8); this
 * says it in cosmo's words, before anything is built. */
/** The members of the driver's `sql` that run a statement themselves. */
const RUNS: ReadonlySet<string | symbol> = new Set(['unsafe', 'file']);

function scopedExecute(sql: ClientCore['sql'], ended: Ended): unknown {
  return guardedExecute(sql, () => {
    const reason = endedAs(ended);
    if (reason === undefined) return;
    throw new CosmoError({
      reason: 'invalid-state',
      message:
        `cosmo: $execute on a $transaction client that has already ${reason} — the transaction is over and its connection back in the pool; run the statement on the client, or inside another $transaction (docs/transactions/manual-form.md)`,
    });
  });
}

/** The client's own `$execute`, refused from inside one of its callbacks
 * (B213). */
function outerExecute(core: ClientCore): unknown {
  return guardedExecute(
    core.sql,
    () => refuseOuterScope(core, 'client.$execute'),
  );
}

/** The driver's tagged template with `refuse` run before every statement
 * it would send. */
function guardedExecute(sql: ClientCore['sql'], refuse: () => void): unknown {
  return new Proxy(sql, {
    apply(target, self, args) {
      refuse();
      return Reflect.apply(target, self, args);
    },
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (!RUNS.has(prop)) return value;
      return (...args: unknown[]) => {
        refuse();
        return Reflect.apply(
          value as (...a: unknown[]) => unknown,
          target,
          args,
        );
      };
    },
  });
}

/** Names a probe asks any object for — a thenable check, JSON, inspectors
 * and test matchers — which must stay `undefined`, not become a model. */
const PROBES: ReadonlySet<string> = new Set([
  'then',
  'catch',
  'finally',
  'toJSON',
  'inspect',
  'nodeType',
  'asymmetricMatch',
]);

/** A model the artifact lacks (B162): the type said it existed — a table
 * pulled but not registered in `Models`, or registered after the last
 * `cosmo generate` — and `client.task.findMany` died as
 * `Cannot read properties of undefined (reading 'findMany')`. The name
 * now answers with a stand-in whose every member says what to do. */
function missingModel(target: Rec, prop: string | symbol, receiver: unknown) {
  if (
    typeof prop !== 'string' || prop in target || PROBES.has(prop) ||
    !/^[a-z][A-Za-z0-9_]*$/.test(prop)
  ) {
    return Reflect.get(target, prop, receiver);
  }
  const refusal = () => {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: no model '${prop}' in the metadata artifact — if its table is in the database, register it in the entry file's \`Models\` and re-run \`cosmo generate\` (the client reads the artifact, not the types)`,
    });
  };
  return new Proxy({}, {
    get: (_stand, member) =>
      typeof member === 'string' && !PROBES.has(member) ? refusal() : undefined,
  });
}
