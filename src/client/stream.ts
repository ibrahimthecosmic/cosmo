// MutationStream (specs/mutations.md): `stream: true` bulk mutations execute
// row-by-row inside ONE transaction — enumerated exception 3 of
// specs/query-compilation.md — emitting each applied row. Default mode is
// all-or-nothing (first failure → rollback → finish(0, false));
// `continueOnError: true` wraps each row in a savepoint and commits the
// survivors.
import type { Sql, TransactionSql } from 'postgres';
import { EventEmitter } from 'tseep/lib/ee-safe.js'; // B193, see subscription.ts
import { CosmoError } from './errors.ts';
import type { RuntimeModel } from './schema.ts';
import {
  anySignal,
  type ClientCore,
  ctxFor,
  executeSingular,
  mutationEnv,
  runStatement,
  type SelfWriteImages,
} from './execute.ts';
import { compileThrough } from './cache.ts';
import {
  checkClaim,
  compileCreate,
  compileDelete,
  compileRestore,
  compileUpdate,
} from './mutate.ts';
import { compileFindMany } from './compile.ts';
import { decodeRow } from './decode.ts';

type Rec = Record<string, unknown>;

export type StreamKind = 'create' | 'update' | 'delete' | 'restore';

/** Thrown to roll the transaction back after a row failure was already
 * emitted with its index (default, non-continueOnError mode). */
class StreamAbort extends Error {}

/** The matched-row identities for update/delete/restore streams, picked
 * first inside the stream's transaction — the claim form's own pick
 * (specs/row-locking.md): `where`, then `orderBy` and `limit` when the
 * query bounds it (primary-key order otherwise, for deterministic
 * emission), always `for update` with the claim's wait policy. The lock is
 * what makes the stream report exactly the rows it took: a row another
 * writer moved out of `where` before the lock is re-checked and left out,
 * and no later write can move a picked row until the stream commits
 * (B208; before, the pick dropped `limit`, `orderBy` and `lock` and took
 * no lock at all). */
async function matchedKeys(
  core: ClientCore,
  sql: Sql,
  model: RuntimeModel,
  query: Rec,
  kind: StreamKind,
  signal: AbortSignal | undefined,
): Promise<Rec[]> {
  checkClaim(query);
  const keyProps = model.meta.primaryKey;
  const select: Rec = {};
  const byKey: Rec = {};
  for (const prop of keyProps) {
    select[prop] = true;
    byKey[prop] = 'asc';
  }
  const lock = (query.lock ?? {}) as Rec;
  const find: Rec = {
    select,
    orderBy: query.orderBy ?? byKey,
    pageSize: query.limit,
    where: query.where,
    withDeleted: query.withDeleted,
    onlyDeleted: kind === 'restore' ? true : query.onlyDeleted,
    lock: { mode: 'update', skipLocked: lock.skipLocked, nowait: lock.nowait },
  };
  const compiled = compileThrough(
    core.cache,
    `${model.key}.findMany`,
    find,
    sql,
    () => ctxFor(core, query, sql),
    (ctx) => compileFindMany(ctx, model, find),
  );
  const rows = await runStatement<Rec[]>(
    core,
    { model: model.key, verb: 'findMany' },
    compiled.statement,
    signal,
  );
  return rows.map((row) => decodeRow(compiled.plan, row));
}

/** The per-row singular query for one stream element. */
function rowQuery(query: Rec, kind: StreamKind, item: Rec): Rec {
  const projection = {
    select: query.select,
    omit: query.omit,
    include: query.include,
    lang: query.lang,
  };
  if (kind === 'create') {
    return { ...projection, data: item, skipDuplicates: query.skipDuplicates };
  }
  if (kind === 'update') {
    // The row was matched under the query's visibility flags already;
    // address it regardless of visibility.
    return { ...projection, where: item, data: query.data, withDeleted: true };
  }
  if (kind === 'delete') {
    return {
      ...projection,
      where: item,
      force: query.force,
      withDeleted: true,
    };
  }
  return { ...projection, where: item };
}

export function runMutationStream(
  core: ClientCore,
  model: RuntimeModel,
  query: Rec,
  kind: StreamKind,
): unknown {
  if (kind !== 'create' && model.meta.primaryKey.length === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: model '${model.key}' has no primary key — a ${kind} stream cannot address its rows`,
    });
  }
  const emitter = new EventEmitter<{
    data(row: Rec, index: number): void;
    error(error: Error, index?: number): void;
    finish(count: number, committed: boolean): void;
  }>();
  const continueOnError = query.continueOnError === true;
  // The stream's cancellation signal (specs/cancellation.md): the query's
  // own beside the connection scope's.
  const signal = anySignal(
    query.signal as AbortSignal | undefined,
    core.signal,
  );
  let count = 0;
  // Self-write images buffer until the stream's transaction commits
  // (specs/subscription-selfwrite.md); a rolled-back stream marks nothing.
  const pending: SelfWriteImages[] = [];
  const selfWrite = core.selfWrite === undefined ? undefined : {
    ...core.selfWrite,
    push: (images: SelfWriteImages[]) => void pending.push(...images),
  };

  const runOne = async (sql: Sql, item: Rec): Promise<Rec | null> => {
    // Every row of a stream has the same shape: after the first, the
    // statement cache serves the rest (specs/statement-cache.md).
    const rowQ = rowQuery(query, kind, item);
    const compiled = compileThrough(
      core.cache,
      `${model.key}.${kind}`,
      rowQ,
      sql,
      () => ctxFor(core, rowQ, sql, selfWrite),
      (ctx) =>
        kind === 'create'
          ? compileCreate(ctx, model, rowQ)
          : kind === 'update'
          ? compileUpdate(ctx, model, rowQ)
          : kind === 'delete'
          ? compileDelete(ctx, model, rowQ)
          : compileRestore(ctx, model, rowQ),
      mutationEnv,
    );
    // Reported under the bulk verb the caller invoked (specs/observability.md
    // edge cases).
    // A picked row is locked, but this stream's own earlier rows can still
    // remove it (a cascade, a trigger): one the write finds gone is skipped,
    // not emitted, like a skipDuplicates conflict.
    const { row, images } = await executeSingular(
      core,
      { model: model.key, verb: `${kind}Many` },
      compiled,
      undefined,
      signal,
      kind !== 'create',
    );
    selfWrite?.push(images);
    return row;
  };

  (async () => {
    let committed = false;
    try {
      await core.sql.begin(async (tx) => {
        const items = kind === 'create'
          ? query.data as Rec[]
          : await matchedKeys(
            core,
            tx as unknown as Sql,
            model,
            query,
            kind,
            signal,
          );
        for (let index = 0; index < items.length; index++) {
          let row: Rec | null;
          if (continueOnError) {
            try {
              row = await (tx as TransactionSql).savepoint((sp) =>
                runOne(sp as unknown as Sql, items[index])
              ) as Rec | null;
            } catch (error) {
              emitter.emit('error', error as Error, index);
              // An abort ends the loop instead of failing every remaining
              // row against the same signal; this mode's promise is that
              // the survivors commit (specs/cancellation.md).
              if (signal?.aborted === true) break;
              continue;
            }
          } else {
            try {
              row = await runOne(tx as unknown as Sql, items[index]);
            } catch (error) {
              emitter.emit('error', error as Error, index);
              throw new StreamAbort();
            }
          }
          // null = skipped (a skipDuplicates conflict): no data event, not
          // counted, not an error (specs/mutations.md edge cases).
          if (row !== null) {
            count++;
            emitter.emit('data', row, index);
          }
        }
      });
      committed = true;
      core.selfWrite?.push(pending);
    } catch (error) {
      if (!(error instanceof StreamAbort)) {
        // Whole-statement failure (connection loss, failed BEGIN, a broken
        // matcher query): no row index to blame.
        emitter.emit('error', error as Error);
      }
    }
    emitter.emit('finish', committed ? count : 0, committed);
  })();
  return emitter;
}
