// Shared mutation execution: run a compiled mutation statement, validate its
// connect checks, and decode the read-back row / count. Used by the
// model-client verbs and the MutationStream row loop.
import type { Sql } from 'postgres';
import type { Ctx } from './context.ts';
import { CosmoError } from './errors.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';
import type { CompiledMutation, ImageColumn } from './mutate.ts';
import { decodeRow, runCustoms } from './decode.ts';

type Rec = Record<string, unknown>;

/** The row images one committed mutation statement produced for one
 * written table and kind (specs/subscription-selfwrite.md): the decoded
 * jsonb rows, or 'over' when more than the cap came back. */
export interface SelfWriteImages extends Omit<ImageColumn, 'alias'> {
  rows: Rec[] | 'over';
}

/** The self-write fast path as one connection scope sees it: which tables
 * to image (the engine's registration index), the row cap, and where
 * finished statements' images go — straight to the engine outside a
 * transaction, into a buffer flushed at COMMIT inside one. */
export interface SelfWriteContext {
  watched(schema: string, table: string): boolean;
  cap: number;
  push(images: SelfWriteImages[]): void;
}

export interface ClientCore {
  sql: Sql;
  schema: RuntimeSchema;
  defaultLang: string | undefined;
  /** Unset when the fast path is off (`subscribe: { selfWrite: false }`). */
  selfWrite?: SelfWriteContext;
}

export function ctxFor(
  core: ClientCore,
  query: Rec,
  sql?: Sql,
  selfWrite: SelfWriteContext | undefined = core.selfWrite,
): Ctx {
  const ctx: Ctx = {
    sql: sql ?? core.sql,
    schema: core.schema,
    defaultLang: core.defaultLang,
    // Omitted lang means defaultLang (specs/i18n.md); untranslated models
    // never consult it.
    lang: (query.lang as string | undefined) ?? core.defaultLang,
    aliases: { count: 0 },
  };
  if (selfWrite !== undefined) {
    ctx.selfWrite = { watched: selfWrite.watched, cap: selfWrite.cap };
  }
  return ctx;
}

/** Read the image columns off a mutation's result row; `cap + 1` rows in a
 * column means the table is over the cap. */
function imagesOf(compiled: CompiledMutation, row: Rec): SelfWriteImages[] {
  return compiled.images.map(({ alias, ...image }) => {
    const rows = row[alias] as Rec[];
    return { ...image, rows: rows.length > compiled.cap ? 'over' : rows };
  });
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
): Promise<{ row: Rec | null; images: SelfWriteImages[] }> {
  const rows = await (compiled.statement as unknown as PromiseLike<Rec[]>);
  const row = rows[0];
  validateChecks(compiled, row);
  const images = imagesOf(compiled, row);
  if (row.__found !== true) return { row: null, images };
  const plan = compiled.plan!;
  const decoded = decodeRow(plan, row);
  await runCustoms(plan, [decoded]);
  return { row: decoded, images };
}

/** Run a bulk (count-returning) mutation. */
export async function executeCount(
  compiled: CompiledMutation,
): Promise<{ count: number; images: SelfWriteImages[] }> {
  const rows = await (compiled.statement as unknown as PromiseLike<Rec[]>);
  const row = rows[0];
  validateChecks(compiled, row);
  return { count: Number(row.n), images: imagesOf(compiled, row) };
}

export function notFound(model: RuntimeModel, verb: string): never {
  throw new CosmoError(
    `cosmo: ${model.key}.${verb} matched no row (missing, or hidden by soft-delete visibility)`,
  );
}
