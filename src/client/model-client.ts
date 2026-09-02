// The per-model runtime surface: the M2 read path (findOne / findMany /
// count / aggregate / groupBy, matview $refresh), the M3 mutations
// (create/update/upsert/delete + bulk forms, restore, streams, translation
// management), and the M4 live queries — a `subscribe` knob on any read
// returns the reactive surface instead of a lazy promise.
import type { Sql } from 'postgres';
import type { RuntimeModel } from './schema.ts';
import { compileCount, compileFindMany, compileFindOne } from './compile.ts';
import { compileAggregate, compileGroupBy } from './agg.ts';
import { decodeRow, type RowPlan, runCustoms } from './decode.ts';
import { queryPromise } from './query-promise.ts';
import {
  type ClientCore,
  ctxFor,
  executeCount,
  executeSingular,
  mutationEnv,
  notFound,
  type SelfWriteContext,
} from './execute.ts';
import { type Compiled, compileThrough } from './cache.ts';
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
import { CosmoError } from './errors.ts';
import {
  createSubscription,
  isSubscribeQuery,
  type LiveContext,
} from './subscription.ts';

type Rec = Record<string, unknown>;

export type { ClientCore };

async function fetchRows(
  statement: PromiseLike<Rec[]>,
  plan: RowPlan,
): Promise<Rec[]> {
  const raw = await statement;
  const rows = raw.map((row) => decodeRow(plan, row));
  await runCustoms(plan, rows);
  return rows;
}

export function buildModelClient(
  core: ClientCore,
  model: RuntimeModel,
  live: LiveContext,
): Rec {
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
    queryPromise(async (sql?: Sql, adopted?: SelfWriteContext) => {
      const selfWrite = sql === undefined ? core.selfWrite : adopted;
      const { row, images } = await executeSingular(
        mutation(verb, query, sql, compile, selfWrite),
      );
      selfWrite?.push(images);
      if (row === null) notFound(model, verb);
      return row;
    });

  const bulk = (
    kind: StreamKind,
    compile: (ctx: Ctx) => CompiledMutation,
    query: Rec,
  ) => {
    if (query.stream === true) {
      return runMutationStream(core, model, query, kind);
    }
    return queryPromise(async (sql?: Sql, adopted?: SelfWriteContext) => {
      const selfWrite = sql === undefined ? core.selfWrite : adopted;
      const { count, images } = await executeCount(
        mutation(`${kind}Many`, query, sql, compile, selfWrite),
      );
      selfWrite?.push(images);
      return count;
    });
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

  const client: Rec = {
    findOne: (query: Rec = {}) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'findOne');
      }
      return queryPromise(async (sql?: Sql) => {
        const read = compiled(
          'findOne',
          query,
          sql,
          (ctx) => compileFindOne(ctx, model, query),
        );
        const rows = await fetchRows(read.statement, read.plan);
        return rows[0] ?? null;
      });
    },

    findMany: (query: Rec = {}) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'findMany');
      }
      return queryPromise(async (sql?: Sql) => {
        const read = compiled(
          'findMany',
          query,
          sql,
          (ctx) => compileFindMany(ctx, model, query),
        );
        const rows = await fetchRows(read.statement, read.plan);
        if (read.reversed) rows.reverse();
        return rows;
      });
    },

    count: (query: Rec = {}) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'count');
      }
      return queryPromise(async (sql?: Sql) => {
        const { statement } = compiled(
          'count',
          query,
          sql,
          (ctx) => ({ statement: compileCount(ctx, model, query) }),
        );
        const [row] = await statement;
        return Number((row as Rec).n);
      });
    },

    aggregate: (query: Rec = {}) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'aggregate');
      }
      return queryPromise(async (sql?: Sql) => {
        const agg = compiled(
          'aggregate',
          query,
          sql,
          (ctx) => compileAggregate(ctx, model, query),
        );
        const [row] = await agg.statement;
        return agg.assemble(row as Rec);
      });
    },

    groupBy: (query: Rec) => {
      if (isSubscribeQuery(query)) {
        return createSubscription(live, model, query, 'groupBy');
      }
      return queryPromise(async (sql?: Sql) => {
        const grouped = compiled(
          'groupBy',
          query,
          sql,
          (ctx) => compileGroupBy(ctx, model, query),
        );
        const rows = await grouped.statement;
        return (rows as unknown as Rec[]).map(grouped.assemble);
      });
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
    client.$translations = (query: Rec) =>
      queryPromise(async (sql?: Sql) => {
        const { statement } = compiled(
          '$translations',
          query,
          sql,
          (ctx) => ({
            statement: compileTranslations(ctx, model, query.where as Rec),
          }),
        );
        const rows = await (statement as unknown as PromiseLike<Rec[]>);
        return rows[0].langs;
      });
    client.$deleteTranslation = (query: Rec) =>
      queryPromise(async (sql?: Sql) => {
        const { statement } = compiled(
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
        const rows = await (statement as unknown as PromiseLike<Rec[]>);
        const row = rows[0] as {
          parent_found: boolean;
          existed: boolean;
          deleted: unknown;
          remaining: string[];
        };
        if (!row.parent_found || !row.existed) {
          throw new CosmoError(
            `cosmo: ${model.key}.$deleteTranslation matched no translation row for lang '${query.lang}'`,
          );
        }
        if (Number(row.deleted) === 0) {
          throw new CosmoError(
            `cosmo: cannot delete the last remaining translation of a ${model.key} row — remove the parent instead (specs/i18n.md)`,
          );
        }
        return row.remaining;
      });
  }
  if (model.meta.kind === 'materializedView') {
    // REFRESH MATERIALIZED VIEW is its own statement by nature — enumerated
    // exception 2 in specs/query-compilation.md.
    client.$refresh = async (options?: { concurrently?: boolean }) => {
      const { sql } = core;
      const view = sql(`${model.meta.schema}.${model.meta.table}`);
      if (options?.concurrently === true) {
        await sql`refresh materialized view concurrently ${view}`;
      } else {
        await sql`refresh materialized view ${view}`;
      }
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
