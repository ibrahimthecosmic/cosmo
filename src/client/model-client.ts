// The per-model runtime surface. M2 ships the read path (findOne / findMany
// / count / aggregate / groupBy) plus matview $refresh; mutations land in
// M3 and live queries in M4 — those members throw a clear not-implemented
// error rather than silently mis-executing (plans/implementation-state.md).
import type { Sql } from 'postgres';
import type { Ctx } from './context.ts';
import { notImplemented } from './errors.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';
import { compileCount, compileFindMany, compileFindOne } from './compile.ts';
import { compileAggregate, compileGroupBy } from './agg.ts';
import { decodeRow, type RowPlan, runCustoms } from './decode.ts';
import { queryPromise } from './query-promise.ts';

type Rec = Record<string, unknown>;

export interface ClientCore {
  sql: Sql;
  schema: RuntimeSchema;
  defaultLang: string | undefined;
}

function ctxFor(core: ClientCore, query: Rec): Ctx {
  return {
    sql: core.sql,
    schema: core.schema,
    defaultLang: core.defaultLang,
    // Omitted lang means defaultLang (specs/i18n.md); untranslated models
    // never consult it.
    lang: (query.lang as string | undefined) ?? core.defaultLang,
    aliases: { count: 0 },
  };
}

function guardSubscribe(query: Rec): void {
  if (query.subscribe === true) {
    notImplemented('subscribe (live queries)', 'M4');
  }
}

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
): Rec {
  const { sql } = core;

  const client: Rec = {
    findOne: (query: Rec = {}) => {
      guardSubscribe(query);
      return queryPromise(async () => {
        const compiled = compileFindOne(ctxFor(core, query), model, query);
        const rows = await fetchRows(compiled.statement, compiled.plan);
        return rows[0] ?? null;
      });
    },

    findMany: (query: Rec = {}) => {
      guardSubscribe(query);
      return queryPromise(async () => {
        const compiled = compileFindMany(ctxFor(core, query), model, query);
        const rows = await fetchRows(compiled.statement, compiled.plan);
        if (compiled.reversed) rows.reverse();
        return rows;
      });
    },

    count: (query: Rec = {}) => {
      guardSubscribe(query);
      return queryPromise(async () => {
        const statement = compileCount(ctxFor(core, query), model, query);
        const [row] = await statement;
        return Number((row as Rec).n);
      });
    },

    aggregate: (query: Rec = {}) => {
      guardSubscribe(query);
      return queryPromise(async () => {
        const compiled = compileAggregate(ctxFor(core, query), model, query);
        const [row] = await compiled.statement;
        return compiled.assemble(row as Rec);
      });
    },

    groupBy: (query: Rec) => {
      guardSubscribe(query);
      return queryPromise(async () => {
        const compiled = compileGroupBy(ctxFor(core, query), model, query);
        const rows = await compiled.statement;
        return (rows as unknown as Rec[]).map(compiled.assemble);
      });
    },

    create: () => notImplemented('create', 'M3'),
    createMany: () => notImplemented('createMany', 'M3'),
    update: () => notImplemented('update', 'M3'),
    updateMany: () => notImplemented('updateMany', 'M3'),
    upsert: () => notImplemented('upsert', 'M3'),
    delete: () => notImplemented('delete', 'M3'),
    deleteMany: () => notImplemented('deleteMany', 'M3'),
  };

  if (model.meta.deletedAt !== undefined) {
    client.restore = () => notImplemented('restore', 'M3');
    client.restoreMany = () => notImplemented('restoreMany', 'M3');
  }
  if (model.meta.i18n !== undefined) {
    client.$translations = () => notImplemented('$translations', 'M3');
    client.$deleteTranslation = () =>
      notImplemented('$deleteTranslation', 'M3');
  }
  if (model.meta.kind === 'materializedView') {
    // REFRESH MATERIALIZED VIEW is its own statement by nature — enumerated
    // exception 2 in specs/query-compilation.md.
    client.$refresh = async (options?: { concurrently?: boolean }) => {
      const view = sql(`${model.meta.schema}.${model.meta.table}`);
      if (options?.concurrently === true) {
        await sql`refresh materialized view concurrently ${view}`;
      } else {
        await sql`refresh materialized view ${view}`;
      }
    };
  }
  return client;
}
