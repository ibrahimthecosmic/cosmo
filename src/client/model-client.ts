// The per-model runtime surface: the M2 read path (findOne / findMany /
// count / aggregate / groupBy, matview $refresh), the M3 mutations
// (create/update/upsert/delete + bulk forms, restore, streams, translation
// management), and the M4 live queries — a `subscribe` knob on any read
// returns the reactive surface instead of a lazy promise. Every statement
// runs through `runStatement` (timing, error mapping, the query hook) and
// every lazy query supplies its `toSQL()` describer
// (specs/observability.md).
import type { Fragment, Sql } from 'postgres';
import type { RuntimeModel } from './schema.ts';
import type { RowStream } from '../types/results.ts';
import {
  compileCount,
  compileFindMany,
  compileFindOne,
  compileRaw,
} from './compile.ts';
import { compileAggregate, compileGroupBy } from './agg.ts';
import { decodeRow, type RowPlan, runCustoms } from './decode.ts';
import { queryPromise } from './query-promise.ts';
import {
  anySignal,
  type ClientCore,
  ctxFor,
  executeCount,
  executeSingular,
  mutationEnv,
  notFound,
  type Op,
  runCursor,
  runStatement,
  type SelfWriteContext,
} from './execute.ts';
import { type Compiled, compileThrough, describe } from './cache.ts';
import type { Ctx } from './context.ts';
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
} from './mutate.ts';
import { runMutationStream, type StreamKind } from './stream.ts';
import { CosmoError, NotFoundError } from './errors.ts';
import {
  createSubscription,
  isSubscribeQuery,
  type LiveContext,
} from './subscription.ts';

type Rec = Record<string, unknown>;

export type { ClientCore };

/** Rows per cursor fetch when `stream: true` (specs/streaming-reads.md). */
const DEFAULT_CHUNK = 100;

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
): Promise<Rec[]> {
  const raw = await runStatement<Rec[]>(core, op, statement, signal);
  const rows = raw.map((row) => decodeRow(plan, row));
  await runCustoms(plan, rows);
  return rows;
}

export function buildModelClient(
  core: ClientCore,
  model: RuntimeModel,
  live: LiveContext,
): Rec {
  const op = (verb: string): Op => ({ model: model.key, verb });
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

  /** One read, routed (specs/read-replicas.md "Routing"). Inside a
   * transaction the scope's connection is the only choice; outside one the
   * router picks a replica, and a connection-level failure there parks that
   * node and retries the read once on the primary. `run` receives the node's
   * connection (undefined for the primary) and the `Op` naming it. */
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
  ) =>
    queryPromise(
      async (sql?: Sql, adopted?: SelfWriteContext, signal?: AbortSignal) => {
        const selfWrite = sql === undefined ? core.selfWrite : adopted;
        const { row, images } = await executeSingular(
          core,
          op(verb),
          mutation(verb, query, sql, compile, selfWrite),
          query.ifVersion as number | undefined,
          signal,
        );
        selfWrite?.push(images);
        if (row === null) notFound(model, verb);
        return row;
      },
      () => sqlOf(mutation(verb, query, undefined, compile, core.selfWrite)),
      signalOf(query),
    );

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
          op(verb),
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

  /** Mutations key on the watched written tables too (`mutationEnv`). */
  const mutation = (
    verb: string,
    query: Rec,
    sql: Sql | undefined,
    compile: (ctx: Ctx) => CompiledMutation,
    selfWrite: SelfWriteContext | undefined,
  ): CompiledMutation =>
    compileThrough(
      core.cache,
      `${model.key}.${verb}`,
      query,
      sql ?? core.sql,
      () => ctxFor(core, query, sql, selfWrite),
      compile,
      mutationEnv,
    );

  /** `findMany({ stream })` (specs/streaming-reads.md): the array form's
   * statement — compiled without the `stream` key, so both forms share a
   * cache entry — walked through the driver's cursor. The knobs the type
   * layer never-blocks beside `stream` are rejected here for untyped
   * callers. */
  const rowStream = (query: Rec): RowStream<Rec> => {
    const { stream, ...rest } = query;
    const chunk = stream === true ? DEFAULT_CHUNK : streamChunk(stream);
    if (chunk === undefined) {
      throw new CosmoError(
        `cosmo: ${model.key}.findMany: \`stream\` takes true or { chunk: <positive integer> }`,
      );
    }
    for (
      const key of ['subscribe', 'page', 'pageSize', 'cursor', 'take', 'skip']
    ) {
      if (rest[key] !== undefined) {
        throw new CosmoError(
          `cosmo: ${model.key}.findMany: \`stream\` cannot be combined with \`${key}\``,
        );
      }
    }
    const compile = (sql?: Sql) =>
      compiled(
        'findMany',
        rest,
        sql,
        (ctx) => compileFindMany(ctx, model, rest),
      );
    const walk = (sql: Sql | undefined, on: Op) => {
      const read = compile(sql);
      return runCursor(
        core,
        on,
        read.statement,
        read.plan,
        chunk,
        signalOf(query),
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
              verb: 'findMany',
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
      yield* walk(undefined, op('findMany'));
    }
    return {
      [Symbol.asyncIterator]: () => routedWalk(),
      toSQL: () => sqlOf(compile()),
    };
  };

  /** `lock` (specs/row-locking.md) for untyped callers: the type layer
   * confines it to a transaction's clients and never-blocks `subscribe`
   * beside it. Checked at construction — a batch adoption onto a
   * transaction does not rescue a lock the plain client was handed. */
  const lockGuard = (verb: string, query: Rec) => {
    if (query.lock === undefined) return;
    if (core.transaction !== true) {
      throw new CosmoError(
        `cosmo: ${model.key}.${verb}: \`lock\` needs a transaction — a row lock outside one is released when the statement ends (specs/row-locking.md)`,
      );
    }
    if (isSubscribeQuery(query)) {
      throw new CosmoError(
        `cosmo: ${model.key}.${verb}: \`lock\` cannot be combined with \`subscribe\` — a live query never locks`,
      );
    }
  };

  const client: Rec = {
    findOne: (query: Rec = {}) => {
      lockGuard('findOne', query);
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'findOne');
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
          routed('findOne', sql, async (target, on) => {
            const read = compile(target);
            const rows = await fetchRows(
              core,
              on,
              read.statement,
              read.plan,
              signal,
            );
            return rows[0] ?? null;
          }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    findMany: (query: Rec = {}) => {
      lockGuard('findMany', query);
      if (query.stream !== undefined) return rowStream(query);
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'findMany');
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
          routed('findMany', sql, async (target, on) => {
            const read = compile(target);
            const rows = await fetchRows(
              core,
              on,
              read.statement,
              read.plan,
              signal,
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
    $raw: (source: (sql: Sql) => Fragment, query: Rec = {}) => {
      const compile = (sql?: Sql) => {
        const ctx = ctxFor(core, query, sql);
        return compileRaw(ctx, model, source(ctx.sql), query);
      };
      return queryPromise(
        (sql?: Sql, _adopted?: SelfWriteContext, signal?: AbortSignal) =>
          routed('$raw', sql, async (target, on) => {
            const read = compile(target);
            return await fetchRows(core, on, read.statement, read.plan, signal);
          }),
        () => sqlOf(compile()),
        signalOf(query),
      );
    },

    count: (query: Rec = {}) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'count');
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

    aggregate: (query: Rec = {}) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'aggregate');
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

    groupBy: (query: Rec) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'groupBy');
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

    create: (query: Rec) =>
      singular('create', (ctx) => compileCreate(ctx, model, query), query),
    update: (query: Rec) =>
      singular('update', (ctx) => compileUpdate(ctx, model, query), query),
    upsert: (query: Rec) =>
      singular('upsert', (ctx) => compileUpsert(ctx, model, query), query),
    delete: (query: Rec) =>
      singular('delete', (ctx) => compileDelete(ctx, model, query), query),

    createMany: (query: Rec) =>
      bulk('create', (ctx) => compileCreateMany(ctx, model, query), query),
    updateMany: (query: Rec) =>
      bulk('update', (ctx) => compileUpdateMany(ctx, model, query), query),
    deleteMany: (query: Rec) =>
      bulk('delete', (ctx) => compileDeleteMany(ctx, model, query), query),
  };

  if (model.meta.deletedAt !== undefined) {
    client.restore = (query: Rec) =>
      singular('restore', (ctx) => compileRestore(ctx, model, query), query);
    client.restoreMany = (query: Rec) =>
      bulk('restore', (ctx) => compileRestoreMany(ctx, model, query), query);
  }
  if (model.meta.i18n !== undefined) {
    client.$translations = (query: Rec) => {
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
    client.$deleteTranslation = (query: Rec) => {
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
            op('$deleteTranslation'),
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
            throw new NotFoundError(
              `cosmo: ${model.key}.$deleteTranslation matched no translation row for lang '${query.lang}'`,
              model.key,
              '$deleteTranslation',
            );
          }
          if (Number(row.deleted) === 0) {
            throw new CosmoError(
              `cosmo: cannot delete the last remaining translation of a ${model.key} row — remove the parent instead (specs/i18n.md)`,
            );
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
        op('$refresh'),
        options?.concurrently === true
          ? sql`refresh materialized view concurrently ${view}`
          : sql`refresh materialized view ${view}`,
      );
      // Replication does not cover matviews: a $refresh through this client
      // is their one invalidation source (specs/subscriptions.md).
      live.engine.markTableStale(model.meta.schema, model.meta.table);
    };
  }
  return client;
}

/** Assemble the model clients + $execute over one connection — the shape
 * shared by the top-level client and both transaction clients
 * (specs/transactions.md: `$execute` lives on BaseClient itself). */
export function buildBaseClient(core: ClientCore, live: LiveContext): Rec {
  const client: Rec = { $execute: core.sql };
  for (const model of Object.values(core.schema.models)) {
    client[model.key] = buildModelClient(core, model, live);
  }
  return client;
}
