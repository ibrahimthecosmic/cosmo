// Shared mutation execution: run a compiled mutation statement, validate its
// connect checks, and decode the read-back row / count. Used by the
// model-client verbs and the MutationStream row loop.
import type { Sql } from 'postgres';
import type { Ctx } from './context.ts';
import { CosmoError } from './errors.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';
import type { CompiledMutation } from './mutate.ts';
import { decodeRow, runCustoms } from './decode.ts';

type Rec = Record<string, unknown>;

export interface ClientCore {
  sql: Sql;
  schema: RuntimeSchema;
  defaultLang: string | undefined;
}

export function ctxFor(core: ClientCore, query: Rec, sql?: Sql): Ctx {
  return {
    sql: sql ?? core.sql,
    schema: core.schema,
    defaultLang: core.defaultLang,
    // Omitted lang means defaultLang (specs/i18n.md); untranslated models
    // never consult it.
    lang: (query.lang as string | undefined) ?? core.defaultLang,
    aliases: { count: 0 },
  };
}

function validateChecks(compiled: CompiledMutation, row: Rec): void {
  for (const check of compiled.checks) {
    if (Number(row[check.alias]) !== check.expected) {
      throw new CosmoError(
        `cosmo: \`connect\` on ${check.label} matched no row (missing, or soft-deleted)`,
      );
    }
  }
}

/** Run a singular mutation. Returns the decoded, projected row — or null
 * when the mutation matched/affected nothing (the caller decides between
 * not-found and skip semantics). */
export async function executeSingular(
  compiled: CompiledMutation,
): Promise<Rec | null> {
  const rows = await (compiled.statement as unknown as PromiseLike<Rec[]>);
  const row = rows[0];
  validateChecks(compiled, row);
  if (row.__found !== true) return null;
  const plan = compiled.plan!;
  const decoded = decodeRow(plan, row);
  await runCustoms(plan, [decoded]);
  return decoded;
}

/** Run a bulk (count-returning) mutation. */
export async function executeCount(
  compiled: CompiledMutation,
): Promise<number> {
  const rows = await (compiled.statement as unknown as PromiseLike<Rec[]>);
  const row = rows[0];
  validateChecks(compiled, row);
  return Number(row.n);
}

export function notFound(model: RuntimeModel, verb: string): never {
  throw new CosmoError(
    `cosmo: ${model.key}.${verb} matched no row (missing, or hidden by soft-delete visibility)`,
  );
}
