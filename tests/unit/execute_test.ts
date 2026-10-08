// Mutation execution unit suite (src/client/execute.ts): how a raised check
// marker maps back to its error (B121), and which failures count as a lost
// race (B122). No Postgres — a statement is a thenable that rejects with the
// wire error the server would send.
import { test } from '../runtime.ts';
import type { Fragment } from 'postgres';
import { assert, assertEq, SCHEMA, sql } from './util.ts';
import {
  type ClientCore,
  executeCount,
  executeSingular,
  lostRace,
  raceError,
  runStatement,
  WRITE_GRACE_MS,
} from '../../src/client/execute.ts';
import type { CompiledMutation } from '../../src/client/mutate.ts';
import {
  ConcurrencyError,
  ConnectionError,
  CosmoError,
  DatabaseError,
  NotFoundError,
  QueryTimeoutError,
  UniqueViolationError,
  VersionConflictError,
} from '../../src/client/errors.ts';
import { newCounters } from '../../src/client/metrics.ts';

const core: ClientCore = {
  sql,
  schema: SCHEMA,
  defaultLang: undefined,
  counters: newCounters(),
  warn: () => {},
};

/** A statement the server answers with `wire`. */
function failing(wire: Record<string, unknown>): Fragment {
  const error = Object.assign(new Error(wire.message as string), {
    name: 'PostgresError',
    ...wire,
  });
  return {
    then: (_ok: unknown, fail: (reason: unknown) => unknown) => fail(error),
  } as unknown as Fragment;
}

const marker = (text: string) => ({
  code: '22P02',
  message: `invalid input syntax for type integer: "${text}"`,
});

function compiled(
  statement: Fragment,
  extra: Partial<CompiledMutation> = {},
): CompiledMutation {
  return {
    statement,
    checks: [],
    images: [],
    cap: 0,
    tables: [],
    races: [],
    raising: true,
    ...extra,
  };
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

const op = { model: 'post', verb: 'update' };

test('execute: a root marker maps to the stale unique, the conflict, or the miss', async () => {
  const stale = await rejection(() =>
    executeSingular(
      core,
      op,
      compiled(failing(marker('cosmo:check:root:2:')), { unique: ['slug'] }),
    )
  );
  assert(stale instanceof CosmoError, 'stale unique');
  assert(
    (stale as Error).message.includes('addressed 2 rows through `slug`'),
    (stale as Error).message,
  );
  const conflict = await rejection(() =>
    executeSingular(
      core,
      op,
      compiled(failing(marker('cosmo:check:root:1:true'))),
      4,
    )
  );
  assert(conflict instanceof VersionConflictError, 'version conflict');
  const miss = await rejection(() =>
    executeSingular(core, op, compiled(failing(marker('cosmo:check:root:0:'))))
  );
  assert(miss instanceof NotFoundError, 'plain miss');
  assertEq(
    (miss as Error).message,
    'cosmo: post.update matched no row (missing, or hidden by soft-delete visibility)',
    'the message the runtime path gives',
  );
});

test('execute: a check marker maps to its check, an overlap with its key', async () => {
  const checks: CompiledMutation['checks'] = [
    {
      kind: 'connect',
      cte: 'w1',
      expected: 1,
      label: 'post.author',
      alias: '__chk0',
    },
    {
      kind: 'overlap',
      cte: 'w2',
      expected: 0,
      label: 'Posts.update',
      alias: '__chk1',
      flag: true,
      ops: ['Posts.update', 'Posts.delete'],
      model: 'post',
      key: ['id'],
    },
  ];
  const connect = await rejection(() =>
    executeCount(
      core,
      op,
      compiled(failing(marker('cosmo:check:0')), { checks }),
    )
  );
  assert(connect instanceof NotFoundError, 'connect');
  assertEq((connect as NotFoundError).verb, 'connect', 'verb');
  const overlap = await rejection(() =>
    executeCount(
      core,
      op,
      compiled(failing(marker('cosmo:check:1:7')), { checks }),
    )
  );
  assertEq(
    (overlap as Error).message,
    'cosmo: `Posts.update` and `Posts.delete` both reach post id 7; one statement can apply only one of them — split the call, in a `$transaction` if they must commit together',
    'overlap message',
  );
});

test('execute: a 22P02 that is no marker takes the ordinary mapping', async () => {
  const other = await rejection(() =>
    executeCount(
      core,
      op,
      compiled(failing({
        code: '22P02',
        message: 'invalid input syntax for type uuid: "x"',
      })),
    )
  );
  assertEq((other as Error).name, 'DataError', 'mapped as data');
  // A statement that is not raising never reads a marker as one.
  const quiet = await rejection(() =>
    executeCount(
      core,
      op,
      compiled(failing(marker('cosmo:check:0')), { raising: undefined }),
    )
  );
  assertEq((quiet as Error).name, 'DataError', 'not raising');
  const drift = await rejection(() =>
    executeCount(
      core,
      op,
      compiled(
        failing({ code: '42P01', message: 'relation "x" does not exist' }),
      ),
    )
  );
  assert(!(drift instanceof NotFoundError), 'another code passes on');
});

test('execute: which failures are a lost race (B122)', () => {
  const unique = (model: string, props: string[]) =>
    new UniqueViolationError({
      message: 'dup',
      code: '23505',
      model,
      schema: 'public',
      table: 't',
      constraint: 'c',
      cause: new Error('dup'),
      columns: props,
      props,
      group: undefined,
      primaryKey: false,
    });
  const races = compiled(failing({}), {
    races: [
      { model: 'tag', props: ['label'], certain: true },
      { model: 'post', props: ['slug'], certain: false },
    ],
  });
  assertEq(lostRace(races, unique('tag', ['label'])), 'certain', 'selector');
  assertEq(lostRace(races, unique('post', ['slug'])), 'maybe', 'soft-delete');
  assertEq(lostRace(races, unique('tag', ['id'])), false, 'another unique');
  assertEq(lostRace(races, unique('tag', ['label', 'id'])), false, 'wider');
  assertEq(
    lostRace(
      races,
      new NotFoundError({ message: 'x', model: 'tag', verb: 'upsert' }),
    ),
    'certain',
    "an upsert's changed row",
  );
  assertEq(
    lostRace(
      races,
      new NotFoundError({ message: 'x', model: 'tag', verb: 'connect' }),
    ),
    false,
    'a connect miss',
  );
  assertEq(lostRace(races, new Error('x')), false, 'anything else');

  const fromUnique = raceError(
    { model: 'tag', verb: 'upsert' },
    unique('tag', ['label']),
  );
  assert(fromUnique instanceof ConcurrencyError, 'class');
  assertEq(
    [fromUnique.message, (fromUnique as ConcurrencyError).code],
    [
      'cosmo: tag.upsert lost a race to a concurrent transaction (an insert on tag.label) — retry the transaction',
      '23505',
    ],
    'from a unique violation',
  );
  const fromMiss = raceError(
    { model: 'tag', verb: 'upsert' },
    new NotFoundError({ message: 'x', model: 'tag', verb: 'upsert' }),
  );
  assertEq(
    [fromMiss.message, (fromMiss as ConcurrencyError).code],
    [
      'cosmo: tag.upsert lost a race to a concurrent transaction (its row changed while the statement waited for it) — retry the transaction',
      '40001',
    ],
    'from a changed row',
  );
});

/** A statement on a connection that stopped answering (B196): it never
 * settles unless `settle` is called, and records the driver calls cosmo
 * makes on it. */
function hanging() {
  let settle: (rows: unknown[]) => void = () => {};
  const promise = new Promise<unknown[]>((resolve) => settle = resolve);
  const calls: string[] = [];
  const statement = {
    then: promise.then.bind(promise),
    cancellable: () => calls.push('cancellable'),
    cancel: () => {
      calls.push('cancel');
      return Promise.resolve();
    },
  } as unknown as Fragment;
  return { statement, calls, settle: (rows: unknown[]) => settle(rows) };
}

const read = { model: 'post', verb: 'findMany' };

test('execute: an aborted read rejects at the abort, settled or not (B196)', async () => {
  const { statement, calls } = hanging();
  const controller = new AbortController();
  const reason = new Error('gave up');
  const pending = runStatement(core, read, statement, controller.signal);
  const started = Date.now();
  controller.abort(reason);
  assertEq(await rejection(() => pending), reason, 'the reason, at once');
  assert(Date.now() - started < 500, 'without waiting for the statement');
  assertEq(calls, ['cancellable', 'cancel'], 'and the statement cancelled');
});

test('execute: an aborted write waits the grace for its real outcome (B196)', async () => {
  // Committed within the grace: resolves — a write is never reported as
  // cancelled once it committed.
  const late = hanging();
  const controller = new AbortController();
  const pending = runStatement(
    core,
    { ...read, write: true },
    late.statement,
    controller.signal,
  );
  controller.abort(new Error('gave up'));
  setTimeout(() => late.settle([{ n: 1 }]), 50);
  assertEq(await pending, [{ n: 1 }], 'the late success resolves');
  // Never settled: the reason, once the grace is out.
  const dead = hanging();
  const second = new AbortController();
  const reason = new Error('gave up again');
  const started = Date.now();
  const stuck = runStatement(
    core,
    { ...read, write: true },
    dead.statement,
    second.signal,
  );
  second.abort(reason);
  assertEq(await rejection(() => stuck), reason, 'the reason');
  assert(
    Date.now() - started >= WRITE_GRACE_MS - 1,
    'after the grace, not before',
  );
});

test('execute: queryTimeout bounds a statement without a signal (B196)', async () => {
  const timed: ClientCore = { ...core, queryTimeout: 30 };
  const { statement, calls } = hanging();
  // The deadline's timer is unref'd (it never holds a process open); a real
  // statement's socket would hold this one.
  const alive = setTimeout(() => {}, 5000);
  const error = await rejection(() => runStatement(timed, read, statement));
  clearTimeout(alive);
  assert(error instanceof QueryTimeoutError, `the class (${error})`);
  assertEq((error as QueryTimeoutError).timeoutMs, 30, 'the deadline');
  assert(
    (error as Error).message.includes('post.findMany'),
    'names the query',
  );
  assertEq(calls, ['cancellable', 'cancel'], 'cancelled like an abort');
  // A statement's own signal replaces the deadline; `untimed` is outside it.
  const own = hanging();
  const controller = new AbortController();
  const mine = runStatement(timed, read, own.statement, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 60));
  own.settle([]);
  assertEq(await mine, [], 'its own signal, not the deadline');
  const refresh = hanging();
  const untimed = runStatement(
    timed,
    { ...read, untimed: true },
    refresh.statement,
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  refresh.settle([]);
  assertEq(await untimed, [], 'untimed runs past it');
  assertEq(refresh.calls, [], 'and never becomes cancellable');
});

test('execute: a connection failure becomes a ConnectionError at the call (B298)', async () => {
  /** A statement whose connection fails with `raised`. */
  const lost = (raised: unknown): Fragment =>
    ({
      then: (_ok: unknown, fail: (reason: unknown) => unknown) => fail(raised),
    }) as unknown as Fragment;
  async function signUpHandler(raised: unknown) {
    return await runStatement(core, op, lost(raised));
  }
  const socket = Object.assign(
    new Error('connect ECONNREFUSED 127.0.0.1:5499'),
    { code: 'ECONNREFUSED', syscall: 'connect' },
  );
  const refused = await rejection(() => signUpHandler(socket));
  assert(refused instanceof ConnectionError, 'the class');
  assert(refused instanceof DatabaseError, 'a DatabaseError');
  const error = refused as ConnectionError;
  assertEq(error.code, 'ECONNREFUSED', 'the errno kept');
  assertEq(error.cause, socket, 'the driver error as cause');
  assertEq(error.model, 'post', 'the model');
  assertEq(
    error.message,
    'cosmo: post.update: the connection failed — connect ECONNREFUSED 127.0.0.1:5499 (ECONNREFUSED)',
    'the message',
  );
  assert(
    error.stack!.includes('signUpHandler'),
    `the call site: ${error.stack}`,
  );
  // A bare errno object (upstream Deno's EPIPE), the driver's own codes and
  // the server's "node going" SQLSTATEs.
  const bare = await rejection(() => signUpHandler({ code: 'EPIPE' }));
  assertEq(
    (bare as Error).message,
    'cosmo: post.update: the connection failed — EPIPE (EPIPE)',
    'no message',
  );
  for (
    const code of ['CONNECTION_ENDED', 'CONNECT_TIMEOUT', '57P01', '08006']
  ) {
    const wrapped = await rejection(() =>
      signUpHandler(Object.assign(new Error(code), { code }))
    );
    assertEq((wrapped as ConnectionError).code, code, code);
  }
  // Anything else is untouched.
  const other = new Error('boom');
  assertEq(await rejection(() => signUpHandler(other)), other, 'not a socket');
});

test("cosmo's own transaction runs a stale plan again, a bounded number of times (B383)", async () => {
  const { ownTransaction } = await import('../../src/client/model-client.ts');
  // What the driver rejects with when a plan an `ALTER COLUMN … TYPE` made
  // stale fails inside a transaction: the aborted block, the stale plan its
  // cause.
  const stale = () =>
    Object.assign(new Error('current transaction is aborted'), {
      name: 'PostgresError',
      code: '25P02',
      cause: Object.assign(
        new Error('cached plan must not change result type'),
        {
          name: 'PostgresError',
          code: '0A000',
          routine: 'RevalidateCachedQuery',
        },
      ),
    });
  const beginning = (failures: number) => {
    let calls = 0;
    const begin = (body: (tx: unknown) => Promise<unknown>) => {
      calls++;
      return calls <= failures ? Promise.reject(stale()) : body({});
    };
    return {
      core: { ...core, sql: { begin } as unknown as ClientCore['sql'] },
      calls: () => calls,
    };
  };
  // A write and its re-read: two stale statements, two more attempts.
  const two = beginning(2);
  assertEq(
    await ownTransaction(two.core, () => Promise.resolve('done')),
    'done',
    'resolved',
  );
  assertEq(two.calls(), 3, 'three attempts');
  // Still stale past the budget: the failure surfaces, mapped.
  const always = beginning(Infinity);
  const error = await ownTransaction(always.core, () => Promise.resolve(1))
    .then(() => undefined, (raised: unknown) => raised);
  assertEq((error as { code?: string }).code, '25P02', 'the failure');
  assertEq(always.calls(), 4, 'one attempt and three more');
  // Any other failure is not run again.
  const once = beginning(0);
  const other = await ownTransaction(
    once.core,
    () => Promise.reject(new Error('boom')),
  ).then(() => undefined, (raised: unknown) => raised);
  assertEq((other as Error).message, 'boom', 'passed through');
  assertEq(once.calls(), 1, 'one attempt');
});
