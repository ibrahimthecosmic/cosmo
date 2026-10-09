// MutationStream (specs/mutations.md): `stream: true` bulk mutations execute
// inside ONE transaction — enumerated exception 3 of
// specs/query-compilation.md — emitting each applied row.
// Default mode is all-or-nothing (first failure → rollback → finish(0,
// false)) and runs in slices of a statement each (B256 for creates, B285
// for the rest); `continueOnError: true` wraps each row in a savepoint and
// commits the survivors. On a transaction client the stream runs on the
// transaction's own connection inside a savepoint instead (B329), and its
// rows commit with the enclosing transaction.
import type { Sql, TransactionSql } from 'postgres';
import { EventEmitter } from 'tseep/lib/ee-safe.js'; // B193, see subscription.ts
import { CosmoError } from './errors.ts';
import type { RuntimeModel } from './schema.ts';
import {
  anySignal,
  type ClientCore,
  ctxFor,
  executeRows,
  executeSingular,
  mutationEnv,
  rereadSingular,
  runStatement,
  type SelfWriteImages,
} from './execute.ts';
import { compileThrough } from './cache.ts';
import {
  batchable,
  checkClaim,
  compileCreate,
  compileCreateRows,
  compileDelete,
  compileRestore,
  compileStreamRows,
  compileUpdate,
} from './mutate.ts';
import { compileFindMany } from './compile.ts';
import { decodeRows } from './decode.ts';

type Rec = Record<string, unknown>;

export type StreamKind = 'create' | 'update' | 'delete' | 'restore';

/** Rows per statement of a batched create stream (B256). */
const BATCH_ROWS = 1_000;

/** Thrown inside a batch's savepoint to undo it: the slice runs row by row
 * instead. */
class RowByRow extends Error {}

/** Thrown to roll the transaction back after a row failure was already
 * emitted with its index (default, non-continueOnError mode). */
class StreamAbort extends Error {}

let savepoints = 0;

/** `fn` inside a savepoint on `sql` (B329). A callback transaction's scope
 * has the driver's own, which keeps a failure inside it the savepoint's —
 * the scope otherwise counts every failed statement as the transaction's,
 * caught or not. A manual transaction's reserved connection has none, and
 * nothing to count: plain statements do. */
async function inSavepoint<R>(
  sql: Sql,
  fn: (sp: Sql) => Promise<R>,
): Promise<R> {
  const own = (sql as Partial<TransactionSql>).savepoint;
  if (own !== undefined) {
    return await own((sp) => fn(sp as unknown as Sql)) as R;
  }
  const name = `cosmo_stream_${savepoints++}`;
  await sql.unsafe(`savepoint ${name}`);
  let result: R;
  try {
    result = await fn(sql);
  } catch (error) {
    await sql.unsafe(`rollback to savepoint ${name}`);
    throw error;
  }
  await sql.unsafe(`release savepoint ${name}`);
  return result;
}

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
    // The client's tenancy (specs/tenant-scopes.md): the pick is scoped.
    $scope: query.$scope,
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
  return decodeRows(compiled.plan, rows);
}

/** The per-row singular query for one stream element. */
function rowQuery(query: Rec, kind: StreamKind, item: Rec): Rec {
  const projection = {
    select: query.select,
    omit: query.omit,
    include: query.include,
    lang: query.lang,
    // Every row statement compiles under the stream's tenancy
    // (specs/tenant-scopes.md).
    $scope: query.$scope,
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
    const on = { model: model.key, verb: `${kind}Many` };
    const { row, images, image } = await executeSingular(
      core,
      on,
      compiled,
      undefined,
      signal,
      kind !== 'create',
    );
    selfWrite?.push(images);
    // A foreign-key action the row's write set off (B320).
    return row === null || image === undefined
      ? row
      : await rereadSingular(
        core,
        on,
        model,
        rowQ,
        sql,
        image,
        signal,
        kind === 'delete' ? row : undefined,
      );
  };

  /** A create slice's statement: its rows, each with its position in the
   * slice (B256). */
  const createSlice = async (
    on: Sql,
    slice: Rec[],
  ): Promise<[number, Rec][]> => {
    const sliceQ = { ...query, data: slice };
    const compiled = compileThrough(
      undefined,
      `${model.key}.createMany`,
      sliceQ,
      on,
      () => ctxFor(core, sliceQ, on, selfWrite),
      (ctx) => compileCreateRows(ctx, model, sliceQ),
    );
    const { rows, images } = await executeRows(
      core,
      { model: model.key, verb: 'createMany' },
      compiled,
      signal,
    );
    if (rows.length !== slice.length) throw new RowByRow();
    selfWrite?.push(images);
    return rows.map((row, index) => [compiled.order[index], row]);
  };

  /** An update / delete / restore slice's statement (B285): the picked keys
   * written at once and each returned row paired with its key. A key with
   * no row (this stream's own earlier write removed it) is the row-by-row
   * path's skip, so the slice runs that way instead. */
  const keyedSlice = async (
    on: Sql,
    slice: Rec[],
  ): Promise<[number, Rec][]> => {
    const sliceQ = {
      ...rowQuery(query, kind, {}),
      keys: slice,
      data: query.data,
      force: query.force,
    };
    delete (sliceQ as Rec).where;
    const verb = `${kind}Many`;
    const compiled = compileThrough(
      undefined,
      `${model.key}.${verb}`,
      sliceQ,
      on,
      () => ctxFor(core, sliceQ, on, selfWrite),
      (ctx) =>
        compileStreamRows(
          ctx,
          model,
          sliceQ,
          kind as 'update' | 'delete' | 'restore',
        ),
    );
    if (!compiled.batched) throw new RowByRow();
    const { rows, images } = await executeRows(
      core,
      { model: model.key, verb },
      compiled,
      signal,
    );
    const keyOf = (row: Rec) =>
      model.meta.primaryKey.map((prop) => String(row[prop])).join('\0');
    const byKey = new Map(rows.map((row) => [keyOf(row), row]));
    const paired = slice.map((key) => byKey.get(keyOf(key)));
    if (rows.length !== slice.length || paired.includes(undefined)) {
      throw new RowByRow();
    }
    selfWrite?.push(images);
    return paired.map((row, index) => {
      for (const prop of compiled.injected) delete row![prop];
      return [index, row!];
    });
  };

  /** One slice as a batch, in its own savepoint: its rows with their
   * positions in the slice, or undefined (undone) when it must run row by
   * row. */
  const batch = async (
    tx: Sql,
    slice: Rec[],
  ): Promise<[number, Rec][] | undefined> => {
    if (kind === 'create' && !batchable(model, slice)) return undefined;
    let result: [number, Rec][] | undefined;
    try {
      await inSavepoint(tx, async (on) => {
        result = kind === 'create'
          ? await createSlice(on, slice)
          : await keyedSlice(on, slice);
      });
    } catch (error) {
      // An abort is the caller's: no slice runs again under it.
      if (signal?.aborted === true) throw error;
      return undefined;
    }
    return result!.sort((a, b) => a[0] - b[0]);
  };

  /** The stream's work on `tx`: its own transaction, or a savepoint of the
   * enclosing one. */
  const run = async (tx: Sql): Promise<void> => {
    const items = kind === 'create'
      ? query.data as Rec[]
      : await matchedKeys(core, tx, model, query, kind, signal);
    // An all-or-nothing stream batches: a statement per BATCH_ROWS rows
    // instead of one per row — 10,000 creates took 4.4 s one at a time,
    // each its own round trip and plan (B256), and a queue's claim of 10
    // jobs was eleven statements (B285). A slice that cannot pair its
    // rows with its input (a skipped duplicate, a trigger that
    // suppressed one, a picked row this stream already removed) or that
    // fails is undone to its savepoint and runs row by row, which emits
    // the failing index; the next slice batches again.
    const batched = !continueOnError && model.meta.primaryKey.length > 0;
    for (let from = 0; from < items.length;) {
      const slice = batched
        ? items.slice(from, from + BATCH_ROWS)
        : items.slice(from);
      const rows = batched ? await batch(tx, slice) : undefined;
      if (rows !== undefined) {
        for (const [position, row] of rows) {
          count++;
          emitter.emit('data', row, from + position);
          // A handler that aborts stops the stream at that row, as the
          // row-by-row path would before its next statement.
          signal?.throwIfAborted();
        }
        from += slice.length;
        continue;
      }
      const end = from + slice.length;
      for (let index = from; index < end; index++) {
        let row: Rec | null;
        if (continueOnError) {
          try {
            row = await inSavepoint(tx, (sp) => runOne(sp, items[index]));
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
            row = await runOne(tx, items[index]);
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
      from = end;
    }
  };

  // Inside a transaction (B329) the stream is a savepoint of it — the
  // driver refuses no nested BEGIN, it hung — so a failure undoes the
  // stream alone, and nothing commits until the enclosing transaction does:
  // `finish` reports `committed: false` there. The self-write marks go to
  // the transaction's own buffer, which flushes at its commit.
  const inside = core.transaction === true;
  let succeeded = false;
  (async () => {
    try {
      if (inside) await inSavepoint(core.sql, run);
      else await core.sql.begin((tx) => run(tx as unknown as Sql));
      succeeded = true;
      core.selfWrite?.push(pending);
    } catch (error) {
      if (!(error instanceof StreamAbort)) {
        // Whole-statement failure (connection loss, failed BEGIN, a broken
        // matcher query): no row index to blame.
        emitter.emit('error', error as Error);
      }
    }
    emitter.emit('finish', succeeded ? count : 0, succeeded && !inside);
  })();
  return consumable(emitter, model.key, () => succeeded);
}

type StreamEmitter = EventEmitter<{
  data(row: Rec, index: number): void;
  error(error: Error, index?: number): void;
  finish(count: number, committed: boolean): void;
}>;

/** The stream as a promise of its rows and an async iterable of them, beside
 * its events (B274): an `insert … returning` port wrapped the emitter in a
 * hand-written promise every time. Nothing is buffered until one of the two
 * is first used — a stream read through its events alone holds no rows — so
 * using either after an event went by refuses, rather than answer with the
 * rows that came after it. The rows are those `data` carried; the outcome is
 * `finish`'s: committed resolves (with `continueOnError`, the survivors),
 * rolled back rejects with the first error. */
function consumable(
  emitter: StreamEmitter,
  model: string,
  succeeded: () => boolean,
): StreamEmitter {
  let seen = false;
  const watch = () => {
    seen = true;
  };
  emitter.once('data', watch);
  emitter.once('finish', watch);
  let collected: Promise<Rec[]> | undefined;
  /** Every row and the outcome, from the first use on. */
  const collect = (onRow?: (row: Rec) => void): Promise<Rec[]> => {
    if (seen) {
      return Promise.reject(
        new CosmoError({
          reason: 'invalid-state',
          message:
            `cosmo: ${model} stream: await it or iterate it before its first event — the rows already emitted are gone`,
        }),
      );
    }
    return new Promise((resolve, reject) => {
      const rows: Rec[] = [];
      let failure: Error | undefined;
      emitter.on('data', (row) => {
        rows.push(row);
        onRow?.(row);
      });
      emitter.on('error', (error) => {
        failure ??= error;
      });
      // Inside a transaction a stream that succeeded has not committed
      // (B329): the outcome is whether it succeeded.
      emitter.once('finish', () => {
        if (succeeded()) resolve(rows);
        else reject(failure);
      });
    });
  };
  const outcome = (): Promise<Rec[]> => (collected ??= collect());
  Object.assign(emitter, {
    then<A = Rec[], B = never>(
      onFulfilled?: ((rows: Rec[]) => A | PromiseLike<A>) | null,
      onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
    ): Promise<A | B> {
      return outcome().then(onFulfilled, onRejected);
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<Rec> {
      const queue: Rec[] = [];
      let wake: (() => void) | undefined;
      let done = false;
      const ended = collect((row) => {
        queue.push(row);
        wake?.();
      }).finally(() => {
        done = true;
        wake?.();
      });
      // The outcome is read below; a stream left mid-iteration still settles.
      ended.catch(() => {});
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (done) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
      await ended;
    },
  });
  return emitter;
}
