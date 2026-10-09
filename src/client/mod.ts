// createClient (specs/metadata.md "Runtime intake"): validate the generated
// metadata artifact once, build the cached lookup structures, and hand back
// the typed client. M2 shipped the read path, M3 the mutations and
// $transaction, M4 the live queries (`subscribe` on any read).
import postgres from 'postgres';
import type { Sql } from 'postgres';
import type {
  Client,
  CodecsOption,
  CosmoMetadata,
  CustomOption,
  IfStrictNullChecks,
  LangConfig,
  Metrics,
  ModelsCombined,
  QueryEvent,
  RequireStrictNullChecks,
  ScalarsOption,
} from '../types/mod.ts';
import {
  buildSchema,
  type RuntimeCodecsConfig,
  type RuntimeCustomConfig,
  type RuntimeScalarsConfig,
} from './schema.ts';
import { buildBaseClient } from './model-client.ts';
import { makeTransaction, type OpenTransactions } from './transaction.ts';
import { LIVE_DEFAULTS, LiveEngine } from './live.ts';
import { ShareRegistry } from './share.ts';
import type { LiveContext } from './subscription.ts';
import type { ClientCore, Ended, SelfWriteContext } from './execute.ts';
import { tableKey } from './footprint.ts';
import { MARKS_TABLE } from './wire.ts';
import {
  attachCache,
  DEFAULT_MAX_BYTES,
  DEFAULT_PREPARED_SHAPES,
  StatementCache,
} from './cache.ts';
import {
  ReadCache,
  type ReadCacheClientOptions,
  resolveReadCache,
} from './read-cache.ts';
import { CosmoError } from './errors.ts';
import { validateClientOptions } from './options.ts';
import { newCounters, poolMetrics, snapshot } from './metrics.ts';
import { type ReplicaOptions, ReplicaRouter } from './replicas.ts';
import { settingsCheck, STARTUP_PARAMETERS } from './settings.ts';
import { getEnv } from '../runtime/env.ts';
import {
  DirectTransport,
  isPublicationName,
  PUBLICATION_RULE,
} from './transport.ts';
import { closedOption, showValue, type TenantScope } from './context.ts';
import { scopeValue } from './tenancy.ts';
import {
  type RelayClientOptions,
  RelayTransport,
  validateRelayOptions,
} from './relay.ts';
import {
  startVerification,
  type Verification,
  verifySchema,
} from './verify.ts';

import { type CosmoWarning, prefixOf, type Warn, warner } from './warnings.ts';
import {
  clearTimeout,
  MAX_TIMER_MS,
  setTimeout,
  TIMER_BOUND,
} from '../runtime/timers.ts';
export {
  BytesChangedError,
  CheckViolationError,
  ConcurrencyError,
  ConnectionError,
  CosmoError,
  DatabaseError,
  DataError,
  ExclusionViolationError,
  ForeignKeyError,
  LockTimeoutError,
  NotFoundError,
  NotNullViolationError,
  QueryCancelledError,
  QueryTimeoutError,
  ReadOnlyError,
  SchemaDriftError,
  SchemaMismatchError,
  TransactionAbortedError,
  UniqueViolationError,
  ValidationError,
  VersionConflictError,
  ViewNotPopulatedError,
} from './errors.ts';
export type { CosmoWarning, CosmoWarningCode } from './warnings.ts';
export type {
  CosmoErrorOptions,
  CosmoErrorReason,
  DatabaseErrorOptions,
} from './errors.ts';
export { customFrom, defineCustom } from './custom.ts';
export { defineSeed } from './seed.ts';
export type { SeedClientOptions, SeedModule } from './seed.ts';
export { createValidators } from './validate.ts';
export { JsonNull } from './json-null.ts';

/** Statement-cache knobs (specs/statement-cache.md). */
export interface CacheClientOptions {
  /** Most compiled shapes kept per client (LRU), default 512; `false`
   * disables the cache — every query compiles and executes as a tagged
   * fragment. */
  statements?: number | false;
  /** Ceiling on what the kept shapes are estimated to hold, in bytes
   * (LRU), default 64 MiB: a count alone let 512 heavy shapes hold ~350 MB
   * (B158). */
  maxBytes?: number;
  /** Most distinct shapes the client dispatches as prepared statements,
   * default 512 (B158). A shape prepares from its second use; past the
   * budget, new shapes run unprepared — the driver and the server keep a
   * prepared statement for the connection's life, so request-shaped
   * queries (a new shape per call) grew both without bound. */
  preparedShapes?: number;
  /** Differential mode: every cache hit also compiles fresh and throws
   * `CosmoError` on any difference in text, parameters or plan. For
   * staging and the test corpus; default off. */
  shadow?: boolean;
  /** The read cache (specs/read-cache.md): results of non-live reads held
   * per client and evicted by the marks the live index produces. Off unless
   * configured, and then only for the models it names. */
  reads?: ReadCacheClientOptions;
}

/** `createClient`'s options. `scalars` (specs/extensible-scalars.md) is
 * required exactly when a model narrows an `Opaque` column past `string` —
 * see `ScalarsOption` — and `custom` (app resolvers and SQL expressions,
 * specs/custom-columns.md) exactly when a model declares a Custom or
 * CustomSql column — see `CustomOption`; every other member is optional or
 * documented below. */
export type ClientOptions<
  M extends ModelsCombined = ModelsCombined,
  L extends LangConfig = LangConfig,
> =
  & ClientOptionsBase<M, L>
  & ScalarsOption<M>
  & CodecsOption<M>
  & CustomOption<M>;

export interface ClientOptionsBase<
  M extends ModelsCombined = ModelsCombined,
  L extends LangConfig = LangConfig,
> {
  /** Connection URL, or an existing postgres.js `Sql` instance to reuse.
   * Live queries ride the fork's replication stream on this instance — an
   * instance you construct yourself must carry
   * `publications: '<publication>'` before its first `subscribe`.
   *
   * The `{ primary, replicas }` form routes reads to standbys
   * (specs/read-replicas.md): every mutation, every `$transaction` and the
   * replication stream stay on `primary`, ordinary reads round-robin across
   * `replicas`, and a live refresh reads a standby only once that node is
   * proven to have replayed past the commit that marked it. */
  connection: string | Sql | ReplicaConnection;
  /** The artifact `cosmo generate` emitted. Its module types it with the
   * project's `Models`, which the call infers when no generic is given. */
  metadata: CosmoMetadata<M>;
  /** What an omitted `lang` resolves to on translated models
   * (specs/i18n.md); the fallback chain's second step. */
  defaultLang?: L['defaultLang'];
  /** Live-query knobs (specs/subscriptions.md). `publication` names the one
   * `cosmo subscription-setup` provisioned, and is normally left unset:
   * `cosmo generate` carries `cosmo.json#publication` into the artifact, so
   * the name is configured once. Set it only to override the artifact; with
   * neither, it is 'cosmo'. Then the
   * client-default trailing-edge throttle window (default 1000ms), the
   * refresh concurrency cap (default 8), `emitUnchanged` — opt out of
   * emit suppression so every refresh emits `data` even when the payload
   * is unchanged (specs/subscription-index.md "Emit suppression") — and the
   * dynamic-membership knobs (specs/subscription-membership.md):
   * `membership` (default true) registers each include hop's parent keys as
   * equality conjuncts on the child table after every refresh, and
   * `membershipCap` (default 256) is the most keys one such registration
   * may hold before the hop falls back to table level.
   * `keyedRefreshCap` (default 1000) is the most rows a subscription holds
   * for a keyed refresh — one that re-reads only the rows a change touched
   * and splices them, instead of re-running the whole statement
   * (specs/subscriptions.md "Keyed refresh"); a result over the cap is not
   * held and always refreshes in full, and `0` turns the path off.
   * `selfWrite` (default
   * true) marks this client's own subscriptions at each mutation's commit
   * from the statement's row images, independent of replication
   * (specs/subscription-selfwrite.md); `selfWriteCap` (default 256) is the
   * most images per written table a statement ships before that table is
   * marked wholesale. `publicationCheck` (default 30000 ms; `0` never) is
   * how often the client reads the publication's coverage of the tables
   * it watches again (B263): a table dropped from it since — another app's
   * `subscription-setup` on a shared publication — is an outage on that
   * table instead of silently frozen live queries and cached reads.
   * `slot` names a durable replication slot
   * (specs/durable-slots.md): delivery becomes at-least-once and a
   * reconnect no longer resets every subscription; the slot survives the
   * process and is removed with `cosmo subscription-setup --drop-slot`.
   * Default: the fork's temporary slot. `relay` (specs/relay.md) takes the
   * transactions from a `cosmo relay` process over WebSocket instead — the
   * client then holds no slot, needs no `REPLICATION` privilege, and
   * `slot` may not be set. */
  subscribe?: {
    publication?: string;
    slot?: string;
    relay?: RelayClientOptions;
    throttle?: number;
    concurrency?: number;
    emitUnchanged?: boolean;
    membership?: boolean;
    membershipCap?: number;
    keyedRefreshCap?: number;
    selfWrite?: boolean;
    selfWriteCap?: number;
    publicationCheck?: number;
  };
  /** The compiled-statement cache (specs/statement-cache.md): on by default
   * with 512 entries; `{ statements: false }` turns it off, `shadow: true`
   * verifies every hit against a fresh compile. */
  cache?: CacheClientOptions;
  /** Check the artifact against the database at connect
   * (specs/metadata.md "Schema verification"): one `pg_catalog` statement
   * for the tables the artifact declares, and every statement of this
   * client waits for its answer. A mismatch rejects them all with
   * `SchemaMismatchError` naming every difference, instead of letting the
   * first query that happens to touch a moved column report a SQL alias.
   * Off by default, and never turned on by an environment: reading one
   * means a runtime API, `src/client` holds none by design (they live in
   * `src/runtime/`), and workerd has no ambient environment at all — so a
   * check that appeared in some deployments and not others would be worse
   * than none.
   * `client.$verify()` is the same check, on demand — what a boot sequence
   * or a readiness probe awaits. */
  verifySchema?: boolean;
  /** A deadline in milliseconds for every statement that has no `signal`
   * of its own (specs/cancellation.md "A client-wide deadline", B196): past
   * it, the statement is cancelled like an aborted one and the query
   * rejects with `QueryTimeoutError` — a read at the deadline, a write
   * after a short grace for its real outcome. It covers live refreshes,
   * which take no signal; not `stream: true` walks (a walk is as long as
   * its consumer makes it — give it a signal), transaction control
   * statements, or `$refresh`. Off by default. What it bounds is a
   * connection that stopped answering without closing (a partition, a NAT
   * dropping state): without a deadline a statement on it waits until TCP
   * gives up, a quarter of an hour on Linux defaults. A statement under a
   * deadline waits in the pool queue rather than pipelining behind a busy
   * connection, as a signalled one does. */
  queryTimeout?: number;
  /** The query hook (specs/observability.md): called once per statement
   * cosmo dispatches, after it settles, with model, verb, SQL text,
   * parameters, duration, row count and the (mapped) error. Read-only — it
   * cannot alter a query. */
  onQuery?: (event: QueryEvent) => void;
  /** Where the server's `NOTICE` / `WARNING` messages go
   * (specs/observability.md "Server notices") — a `drop … if exists`, a
   * trigger's `RAISE NOTICE`, a `ROLLBACK` outside a transaction. By default
   * each is one line on stderr, `cosmo: server NOTICE: <message>`; pass a
   * function to route them (a logger) or `() => {}` to drop them. Applies to
   * every pool cosmo builds from a URL; an instance you construct carries
   * its own `onnotice`. */
  onNotice?: (notice: ServerNotice) => void;
  /** The client's name (B269): it heads every line the client prints
   * (`cosmo [orders]: read cache disabled — …`) and rides on every
   * `QueryEvent` as `client`, so a process holding several clients — one
   * per database, per tenant — can tell which one spoke. */
  name?: string;
  /** Where the client's own warnings go (specs/observability.md "Client
   * warnings"): a read cache that switched itself off, a replica identity
   * that drifted from the artifact, a membership cap, a live query's error
   * with no listener, `$disconnect` waiting on a transaction, a relay
   * declining registrations. Each has a stable `code`. By default each is
   * one line on stderr; pass a function to route them (a logger) or
   * `() => {}` to drop them. */
  onWarning?: (warning: CosmoWarning) => void;
}

/** A server `NOTICE` / `WARNING` as the driver parses it: the message's
 * fields by name, as Postgres sends them (`severity`, `code` — the
 * SQLSTATE —, `message`, and `detail`, `hint`, `where`, … when present). */
export interface ServerNotice {
  severity: string;
  code: string;
  message: string;
  detail?: string;
  hint?: string;
  [field: string]: string | undefined;
}

/** The default `onNotice`: one line on stderr, as `cosmo subscription-setup`
 * prints them (B187). The driver's own default printed the parsed object —
 * nine lines, on stdout, into an app's log stream. */
function printNotice(
  name: string | undefined,
): (notice: ServerNotice) => void {
  const prefix = prefixOf(name);
  return (notice) =>
    console.error(`${prefix}: server ${notice.severity}: ${notice.message}`);
}

/** How long `$disconnect` waits on an open manual transaction before it says
 * so (B188). The wait itself is unchanged: the pool ends once each is
 * committed or rolled back (specs/client-lifecycle.md). */
export const DISCONNECT_REPORT_MS = 3000;

/** `connection: { primary, replicas }` (specs/read-replicas.md). */
export interface ReplicaConnection extends ReplicaOptions {
  /** The writable node: every mutation, every transaction, the replication
   * stream. */
  primary: string | Sql;
  /** Standbys reads round-robin across; an empty array is the same as no
   * replicas at all. */
  replicas: readonly (string | Sql)[];
}

/** A URL is a string and a driver instance is a function, so an object is
 * the replica form — and intake has already established that it carries
 * `primary` and `replicas` (backlog B70). */
function isReplicaConnection(
  connection: string | Sql | ReplicaConnection,
): connection is ReplicaConnection {
  return typeof connection === 'object';
}

/** The fork's own rule for slot names — they are interpolated into
 * replication commands, which take no parameters. */
const SLOT_NAME = /^[a-z0-9_]{1,63}$/;

/** The effective replication slot: `subscribe.slot`, else the slot a
 * hand-constructed postgres() instance carries, else none (temporary).
 * Validated here, synchronously — the fork would refuse the same things,
 * but only once the transport starts (specs/durable-slots.md
 * "Configuration"). */
function resolveSlot(
  configured: string | undefined,
  sql: Sql,
): string | null {
  const instance = (sql.options as unknown as { slot?: unknown }).slot;
  const inherited = typeof instance === 'string' ? instance : null;
  if (configured === undefined) return inherited;
  if (!SLOT_NAME.test(configured)) {
    throw new CosmoError({
      reason: 'invalid-option',
      message:
        `cosmo: subscribe.slot "${configured}" is not a valid replication slot name — use lowercase letters, digits and underscores, 1–63 characters (specs/durable-slots.md)`,
    });
  }
  if (inherited !== null && inherited !== configured) {
    throw new CosmoError({
      reason: 'invalid-option',
      message:
        `cosmo: subscribe.slot "${configured}" disagrees with the postgres() instance's slot "${inherited}" — configure the slot in one place`,
    });
  }
  return configured;
}

/** The effective publication: `subscribe.publication`, else the name
 * `cosmo generate` recorded from `cosmo.json#publication` (backlog B48),
 * else 'cosmo'. Both sources are checked, before any pool is built: the
 * stream reads the name unquoted (transport.ts `isPublicationName`), and the
 * artifact is hand-editable like any member of it. */
function resolvePublication(
  configured: string | undefined,
  recorded: unknown,
): string {
  if (recorded !== undefined && !isPublicationName(recorded)) {
    throw new CosmoError({
      reason: 'invalid-metadata',
      message: `cosmo: invalid metadata — publication ${
        showValue(recorded)
      } ${PUBLICATION_RULE} (set cosmo.json#publication and re-run \`cosmo generate\`)`,
    });
  }
  if (configured !== undefined && !isPublicationName(configured)) {
    throw new CosmoError({
      reason: 'invalid-option',
      message: `cosmo: createClient: subscribe.publication ${
        showValue(configured)
      } ${PUBLICATION_RULE}`,
    });
  }
  return configured ?? recorded ?? 'cosmo';
}

function buildCache(
  options: CacheClientOptions | undefined,
): StatementCache | undefined {
  const statements = options?.statements ?? 512;
  if (statements === false) return undefined;
  const count = (name: string, value: unknown, floor: number): number => {
    if (!Number.isInteger(value) || (value as number) < floor) {
      throw new CosmoError({
        reason: 'invalid-option',
        message: `cosmo: cache.${name} must be ${
          floor === 1 ? 'a positive' : 'a non-negative'
        } integer${name === 'statements' ? ' or false' : ''}, got ${
          String(value)
        }`,
      });
    }
    return value as number;
  };
  return new StatementCache({
    statements: count('statements', statements, 1),
    maxBytes: count(
      'maxBytes',
      options?.maxBytes ?? DEFAULT_MAX_BYTES,
      1,
    ),
    preparedShapes: count(
      'preparedShapes',
      options?.preparedShapes ?? DEFAULT_PREPARED_SHAPES,
      0,
    ),
    shadow: options?.shadow ?? false,
  });
}

/** `$disconnect`'s report of the manual transactions holding the pool's end
 * (B188): how many, and where each was opened — the caller's frames. */
function reportOpen(open: OpenTransactions, warn: Warn): void {
  // A statement still running holds the end too; that is not this report.
  if (open.size === 0) return;
  const sites = [...open].map((opened) =>
    String(opened.stack).split('\n')
      .filter((line) => /^\s+at /.test(line)).slice(0, 3)
      .map((line) => `  ${line.trim()}`).join('\n')
  );
  warn(
    'open-transactions',
    `$disconnect is waiting for ${open.size} manual $transaction(s) not committed or rolled back — each needs $commit() or $rollback() (in a finally), and the pool ends once they are. Opened at:\n${
      sites.join('\n  --\n')
    }`,
  );
}

export function createClient<
  M extends ModelsCombined,
  L extends LangConfig = LangConfig,
>(
  options: ClientOptions<M, L> & RequireStrictNullChecks,
): IfStrictNullChecks<Client<M, L>> {
  // The options are read once, here, before a pool is opened or the
  // artifact is walked (specs/metadata.md "Runtime intake"): every member
  // below is then known to exist and known to be the kind its key means.
  validateClientOptions(options);
  // One configured name: `cosmo generate` carries `cosmo.json#publication`
  // into the artifact, so an app whose publication is not called 'cosmo'
  // needs no second declaration here (backlog B48). The explicit option
  // still wins, for a deployment that overrides it.
  const publication = resolvePublication(
    options.subscribe?.publication,
    options.metadata.publication,
  );
  const relay = options.subscribe?.relay;
  if (relay !== undefined) validateRelayOptions(relay, options.subscribe?.slot);
  // Pools cosmo opens are the only ones it ever ends
  // (specs/client-lifecycle.md); a caller's instance is theirs.
  const owned: Sql[] = [];
  // The engine fills this in below — before anything can subscribe, which is
  // the only thing that ever asks the predicate.
  const transport: { engine?: LiveEngine } = {};
  // The driver types a notice as a bag of strings; Postgres always sends
  // these three.
  const warn = warner(options.name, options.onWarning);
  const onnotice = (options.onNotice ?? printNotice(options.name)) as (
    notice: postgres.Notice,
  ) => void;
  // A session cosmo opens names itself `cosmo` in `pg_stat_activity` (B239),
  // where every client read `postgres.js`: below the URL's own
  // `?application_name=`, which the driver ranks above this, and below
  // `PGAPPNAME`, which the driver reads when no name is passed.
  const startup = getEnv('PGAPPNAME') === undefined
    ? { application_name: 'cosmo', ...STARTUP_PARAMETERS }
    : { ...STARTUP_PARAMETERS };
  const open = (target: string | Sql, primary: boolean): Sql => {
    if (typeof target !== 'string') return target;
    // Only the primary ever subscribes — and in relay mode not even it: the
    // relay holds the slot, so the instance carries no publication.
    // `connection`: the output formats cosmo's readers need (B140), which
    // the replication connection the driver derives inherits.
    const built = postgres(
      target,
      primary && relay === undefined
        ? {
          connection: startup,
          publications: publication,
          // The transport decodes only what the trie watches
          // (specs/subscriptions.md "Transport filtering"): exactly the
          // test consume() applies to every change, moved ahead of tuple
          // decoding. The fork asks a predicate per change, so a table
          // registered later is honored from its next change on. An
          // instance cosmo did not build is left alone — it may carry
          // subscribers of its own, and this narrows the whole stream.
          // A marks table (B247) is always decoded: it says which table to
          // mark, not itself.
          subscribe_tables: (schema: string, table: string) =>
            table === MARKS_TABLE ||
            transport.engine!.watches(tableKey(schema, table)),
          // Text in, parsed by the transport through this instance's own
          // parsers: level 2 compares the wire text (backlog B101).
          subscribe_raw: true,
          onnotice,
        }
        : { connection: startup, onnotice },
    );
    owned.push(built);
    return built;
  };
  const configured = options.connection;
  const replicated = isReplicaConnection(configured);
  const sql: Sql = open(
    replicated ? configured.primary : configured,
    true,
  );
  const nodes = replicated
    ? configured.replicas.map((target) => {
      const before = owned.length;
      const node = open(target, false);
      return { sql: node, owned: owned.length > before };
    })
    : [];
  const readers = nodes.length === 0
    ? undefined
    : new ReplicaRouter(nodes, configured as ReplicaConnection, {
      primary: sql,
      warn,
    });
  const schema = buildSchema(
    options.metadata,
    (options.custom ?? {}) as unknown as RuntimeCustomConfig,
    (options.scalars ?? {}) as unknown as RuntimeScalarsConfig,
    (options.codecs ?? {}) as unknown as RuntimeCodecsConfig,
  );
  const defaultLang = options.defaultLang;
  // The one check, started here and awaited by every statement
  // (specs/metadata.md "Schema verification"). On the primary: a standby is
  // a copy of it, and DDL reaches one through the same WAL.
  const verify: Verification | undefined = options.verifySchema === true
    ? startVerification(sql, schema, publication)
    : undefined;
  // Every node the client reads through, owned or not (settings.ts).
  const settings = settingsCheck([sql, ...nodes.map((node) => node.sql)]);
  const counters = newCounters();
  const onQuery = options.onQuery;
  const queryTimeout = options.queryTimeout;
  const engine = new LiveEngine(sql, schema, {
    publication,
    transport: relay === undefined
      ? new DirectTransport(
        sql,
        publication,
        resolveSlot(options.subscribe?.slot, sql),
      )
      : new RelayTransport(relay, sql, counters.live, warn),
    concurrency: options.subscribe?.concurrency ?? LIVE_DEFAULTS.concurrency,
    counters,
    warn,
    publicationCheck: options.subscribe?.publicationCheck ??
      LIVE_DEFAULTS.publicationCheck,
  });
  transport.engine = engine;
  // The read cache (specs/read-cache.md): registrations go into the same
  // tries the engine already owns, so it needs nothing but the engine.
  const reads = options.cache?.reads;
  let readCache: ReadCache | undefined;
  if (reads !== undefined) {
    readCache = new ReadCache(
      resolveReadCache(reads, Object.keys(schema.models)),
      {
        registerCache: (tables, evict) => engine.registerCache(tables, evict),
        deregisterCache: (id) => engine.deregisterCache(id),
        admits: () => engine.admits(),
        warn,
      },
    );
    engine.attachReadCache(readCache);
    // Entries are only admitted while the stream is live, so the stream
    // opens with the client rather than on the first miss
    // (specs/read-cache.md "Transport start").
    // A stream that ends because `$disconnect` ended it is no fault, and no
    // warning (B270): it read `read cache disabled — write
    // CONNECTION_ENDED` after every graceful close soon after a read.
    engine.warm((error) => {
      if (!engine.closed) readCache!.fault(error);
    });
  }
  // The client scope's self-write sink: images of a committed statement go
  // straight to the engine (specs/subscription-selfwrite.md).
  const selfWrite: SelfWriteContext | undefined =
    (options.subscribe?.selfWrite ?? true)
      ? {
        watched: (schema, table) => engine.watches(tableKey(schema, table)),
        cap: options.subscribe?.selfWriteCap ?? LIVE_DEFAULTS.selfWriteCap,
        push: (images) => engine.selfWrite(images),
      }
      : undefined;
  const cache = buildCache(options.cache);
  const core: ClientCore = {
    sql,
    schema,
    defaultLang,
    selfWrite,
    cache,
    counters,
    onQuery,
    queryTimeout,
    readers,
    verify,
    settings,
    name: options.name,
    catalog: sql,
    warn,
  };
  const live: LiveContext = {
    engine,
    core,
    throttle: options.subscribe?.throttle ?? LIVE_DEFAULTS.throttle,
    shares: new ShareRegistry(),
    emitUnchanged: options.subscribe?.emitUnchanged ?? false,
    membership: options.subscribe?.membership ?? true,
    membershipCap: options.subscribe?.membershipCap ??
      LIVE_DEFAULTS.membershipCap,
    keyedCap: options.subscribe?.keyedRefreshCap ??
      LIVE_DEFAULTS.keyedRefreshCap,
    subscriptions: new Set(),
  };
  // Every connection scope (transactions included) shares the client's
  // cache: extraction is connection-independent, only the dispatch target
  // changes (specs/statement-cache.md edge cases). A transaction's scope
  // also carries its `signal` option, which every statement of that scope
  // honors beside the query's own (specs/cancellation.md).
  // `readers` is deliberately *not* threaded here: a transaction is one
  // connection and may write, so every scope this builds stays on the
  // primary (specs/read-replicas.md "Routing").
  // Whether the artifact has tenant-scoped models (specs/tenant-scopes.md):
  // then the root client leaves them out, and every root-flavored client
  // — the client itself and its transactions' — offers `$scope` and
  // `$unscoped`.
  const tenancy = schema.metadata.tenantKey !== undefined;
  const base = (
    connection: Sql,
    scope: SelfWriteContext | undefined,
    signal?: AbortSignal,
    route?: ReplicaRouter,
    transaction?: boolean,
    ended?: Ended,
    tenant?: TenantScope | 'unscoped',
  ): Record<string, unknown> => {
    const built = buildBaseClient(
      {
        sql: connection,
        schema,
        defaultLang,
        selfWrite: scope,
        cache,
        counters,
        onQuery,
        queryTimeout,
        signal,
        readers: route,
        transaction,
        readCache,
        verify,
        settings,
        name: options.name,
        catalog: sql,
        warn,
        ...(ended === undefined ? {} : { ended }),
        ...(tenant === undefined ? {} : { tenant }),
      },
      live,
    );
    // A root transaction's `$scope` / `$unscoped`: the same connection,
    // another tenancy. The client's own are attached below, with the
    // members a client has beyond its models.
    if (tenancy && tenant === undefined && transaction === true) {
      built.$scope = (value: unknown) =>
        base(
          connection,
          scope,
          signal,
          route,
          true,
          ended,
          scopeValue(schema, value),
        );
      lazily(
        built,
        '$unscoped',
        () => base(connection, scope, signal, route, true, ended, 'unscoped'),
      );
    }
    return built;
  };
  // A transaction's scopes are marked (specs/row-locking.md): `lock` on a
  // read is accepted there and nowhere else.
  const openTransactions: OpenTransactions = new Set();
  /** A client over the pool with its `$primary` and `$transaction`, under
   * one tenancy (specs/tenant-scopes.md): the root client, a `$scope`
   * client, `$unscoped`. `route` is the replica router; `$primary` is the
   * same client built without one, so it carries every member its type
   * names — with replicas it was a bare model client, and
   * `db.$primary.$scope` / `db.$scope(…).$primary.$transaction` were
   * undefined. */
  const withMembers = (
    tenant: TenantScope | 'unscoped' | undefined,
    route: ReplicaRouter | undefined,
  ): Record<string, unknown> => {
    const built = base(
      sql,
      selfWrite,
      undefined,
      route,
      undefined,
      undefined,
      tenant,
    );
    // $primary (specs/read-replicas.md): the same models on the primary, for
    // read-your-writes. Without replicas every read is already on the
    // primary, so the client is its own.
    built.$primary = route === undefined
      ? built
      : withMembers(tenant, undefined);
    built.$transaction = makeTransaction(
      sql,
      schema,
      (connection, scope, signal, ended) =>
        base(connection, scope, signal, undefined, true, ended, tenant),
      selfWrite,
      counters,
      openTransactions,
    );
    if (tenancy && tenant === undefined) {
      // `$scope` builds one client per call — a request's — whose model
      // clients compile with the tenant bound (specs/tenant-scopes.md).
      built.$scope = (value: unknown) =>
        withMembers(scopeValue(schema, value), route);
      // `$unscoped` is every model with no tenant filter: models,
      // `$execute`, `$transaction` and `$primary`, as a scoped client has.
      // The lifecycle members are the root's, reached as `db.…` — on
      // `$unscoped` they read as its own, and `db.$unscoped.$disconnect()`
      // ended the app's pool (B321).
      lazily(built, '$unscoped', () => withMembers('unscoped', route));
    }
    return built;
  };
  const client = withMembers(undefined, readers);
  // $verify (specs/metadata.md "Schema verification"): the same check
  // `verifySchema` makes, run on demand and reported to the caller. Always
  // present — whether it is worth asking is the caller's call, not a
  // function of how the client was configured — and always a fresh read: it
  // is what a readiness probe calls, and the answer is a fact about the
  // database right now.
  client.$verify = (): Promise<void> => verifySchema(sql, schema, publication);
  // $ready (B268): the stream is live, so the read cache admits.
  client.$ready = (): Promise<void> => engine.ready();
  // $metrics (specs/observability.md): a fresh snapshot of the shared
  // counters, the cache's stats and the live registration count.
  client.$metrics = (): Metrics =>
    snapshot(
      counters,
      poolMetrics(sql),
      cache?.stats,
      live.subscriptions.size,
      readers?.metrics(),
      readCache?.stats,
      engine.quietMs(),
    );
  // $cache (specs/read-cache.md): the one escape hatch — empty the store.
  // Present whether or not the read cache is configured, so calling it is
  // never a type error that depends on configuration.
  client.$cache = { clear: () => readCache?.clear() };
  // $disconnect (specs/client-lifecycle.md): end what cosmo created — every
  // live subscription, the engine's consumer, and every pool built here from
  // a URL (the primary's and the replicas'); a caller's instance is theirs to
  // end. Idempotent through one shared promise.
  let disconnected: Promise<void> | undefined;
  client.$disconnect = (opts?: { timeout?: number }): Promise<void> => {
    // Closed like every other option object (B319): `{ timout: 5000 }`
    // waited without a bound.
    try {
      if (opts !== undefined) disconnectOptions(opts);
    } catch (error) {
      return Promise.reject(error);
    }
    disconnected ??= (async () => {
      for (const subscription of [...live.subscriptions]) {
        subscription.destroy();
      }
      engine.stop();
      // The driver's timeout is in seconds; every cosmo knob is ms.
      const ending = opts?.timeout === undefined
        ? undefined
        : { timeout: opts.timeout / 1000 };
      // The primary's end waits for every manual transaction still open — a
      // test that failed before its `$rollback` hung here, silently (B188).
      const report = owned.includes(sql)
        ? setTimeout(
          () => reportOpen(openTransactions, warn),
          DISCONNECT_REPORT_MS,
        )
        : undefined;
      try {
        await Promise.all(owned.map((pool) => pool.end(ending)));
      } finally {
        clearTimeout(report);
      }
    })();
    return disconnected;
  };
  if (cache !== undefined) attachCache(client, cache);
  return client as unknown as Client<M, L>;
}

/** `$disconnect`'s options: `{ timeout }`, a non-negative number of ms. */
function disconnectOptions(opts: unknown): void {
  const timeout = (opts as { timeout?: unknown } | null)?.timeout;
  if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: $disconnect takes { timeout? }, got ${showValue(opts)}`,
    });
  }
  closedOption('$disconnect', 'options', opts, ['timeout']);
  if (
    timeout !== undefined &&
    !(typeof timeout === 'number' && Number.isFinite(timeout) &&
      timeout >= 0 && timeout <= MAX_TIMER_MS)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: $disconnect: \`timeout\` is milliseconds, a non-negative number ${TIMER_BOUND} — leave it out to wait without limit — got ${
          showValue(timeout)
        }`,
    });
  }
}

/** `target[key]`, built on first read and kept: `$unscoped` costs a client
 * build only for the code that uses it. */
function lazily(
  target: Record<string, unknown>,
  key: string,
  build: () => unknown,
): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      const value = build();
      Object.defineProperty(target, key, { value, enumerable: true });
      return value;
    },
  });
}
