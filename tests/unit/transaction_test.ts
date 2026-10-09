// Transaction option compilation (specs/transactions.md): the BEGIN suffix,
// the SET LOCAL timeout statements and their validation, and the retry plan
// — all pure, so no Postgres. Plus `anySignal`, the one place a query's
// signal and a transaction scope's combine (specs/cancellation.md), and the
// intake every form runs before it reserves or begins anything (backlog
// B72), over a driver stand-in that records what reached it.
import type { Sql } from 'postgres';
import { test } from '../runtime.ts';
import {
  asyncContext,
  captureContext,
} from '../../src/runtime/async-context.ts';
import { callbackScope, type Mark } from '../../src/client/callback-scope.ts';
import { assert, assertEq, assertThrowsMessage, SCHEMA } from './util.ts';
import {
  beginOptions,
  checkOptions,
  makeTransaction,
  retryPlan,
  timeoutStatements,
} from '../../src/client/transaction.ts';
import { anySignal } from '../../src/client/execute.ts';
import { ConcurrencyError } from '../../src/client/errors.ts';
import { newCounters } from '../../src/client/metrics.ts';

test('transaction: BEGIN suffix, lowercase SQL spellings', () => {
  assertEq(beginOptions(undefined), '', 'no options');
  assertEq(beginOptions({}), '', 'empty options');
  assertEq(
    beginOptions({ isolationLevel: 'repeatable read' }),
    'isolation level repeatable read',
    'isolation level',
  );
  assertEq(
    beginOptions({
      isolationLevel: 'serializable',
      readOnly: true,
      deferrable: true,
    }),
    'isolation level serializable read only deferrable',
    'the deferrable combination',
  );
  assertEq(
    beginOptions({ readOnly: false, deferrable: false }),
    '',
    'false is not a spelling',
  );
  // The timeouts are their own statements, never part of BEGIN.
  assertEq(beginOptions({ statementTimeout: 5000 }), '', 'timeouts stay out');
});

test('transaction: SET LOCAL timeouts, in writing order, validated', () => {
  assertEq(timeoutStatements(undefined), [], 'no options');
  assertEq(timeoutStatements({}), [], 'nothing asked for');
  assertEq(
    timeoutStatements({ statementTimeout: 5000, lockTimeout: 1000 }),
    ['set local statement_timeout = 5000', 'set local lock_timeout = 1000'],
    'both, statement first',
  );
  assertEq(
    timeoutStatements({ lockTimeout: 250 }),
    ['set local lock_timeout = 250'],
    'lock timeout alone',
  );
  // 0 is Postgres's own spelling for "no limit": emitted, so it can override
  // a session or role default (specs/transactions.md edge cases).
  assertEq(
    timeoutStatements({ statementTimeout: 0 }),
    ['set local statement_timeout = 0'],
    'zero is a value, not an omission',
  );
  // Interpolated, so validated first.
  for (const value of [5.5, -1, Number.NaN, '5s' as unknown as number]) {
    assertThrowsMessage(
      () => timeoutStatements({ statementTimeout: value }),
      'statementTimeout must be a non-negative integer',
      `rejects ${String(value)}`,
    );
  }
  assertThrowsMessage(
    () => timeoutStatements({ lockTimeout: -1 }),
    'lockTimeout must be a non-negative integer',
    'names the knob it rejected',
  );
});

test('transaction: the retry plan and its defaults', () => {
  const off = retryPlan(undefined);
  assertEq(off.attempts, 1, 'no retry means one attempt');
  const defaults = retryPlan(true);
  assertEq(defaults.attempts, 10, 'default budget (B210)');
  // Full jitter: anywhere in [0, min(1000, 10 · 2^attempt)).
  for (const [attempt, ceiling] of [[1, 20], [4, 160], [9, 1000], [20, 1000]]) {
    for (let draw = 0; draw < 50; draw++) {
      const wait = defaults.delay(attempt);
      assert(
        wait >= 0 && wait < ceiling,
        `default delay after attempt ${attempt}: ${wait} not in [0, ${ceiling})`,
      );
    }
  }
  // The object form takes the same defaults for what it leaves out.
  const partial = retryPlan({ on: () => true });
  assertEq(partial.attempts, 10, 'object-form budget');
  assertEq(partial.delay, defaults.delay, 'object-form delay: the jitter');
  assertEq(retryPlan({ delay: () => 0 }).delay(3), 0, 'the old no-delay');
  const info = {
    code: '40001',
    model: undefined,
    schema: undefined,
    table: undefined,
    constraint: undefined,
    cause: new Error('wire'),
  };
  assert(
    defaults.on(new ConcurrencyError({ message: 'x', ...info }), 1),
    'default predicate: a ConcurrencyError retries',
  );
  assert(
    !defaults.on(new Error('nope'), 1),
    '…and nothing else does',
  );
  // A cached plan invalidated by an `ALTER COLUMN … TYPE`: the body never
  // ran, and re-running it re-prepares the statement.
  const stalePlan = Object.assign(new Error('cached plan must not change'), {
    name: 'PostgresError',
    code: '0A000',
    routine: 'RevalidateCachedQuery',
  });
  assert(defaults.on(stalePlan, 1), 'default predicate: a stale plan retries');
  assert(
    !defaults.on(
      Object.assign(new Error('x'), { code: '0A000', routine: 'other' }),
      1,
    ),
    '…only from RevalidateCachedQuery',
  );
  assert(!defaults.on(null, 1), '…and a non-object is not one');
  // Inside a transaction the driver's own retry is what fails, and from
  // fork 3.8.3 a failed retry reports the error it hit and keeps the
  // trigger as `cause` — the same condition, one level down.
  assert(
    defaults.on(
      Object.assign(new Error('current transaction is aborted'), {
        code: '25P02',
        routine: 'exec_parse_message',
        cause: stalePlan,
      }),
      1,
    ),
    '…or as the cause of the error the driver\u2019s retry hit',
  );
  assert(
    !defaults.on(
      Object.assign(new Error('x'), { code: '25P02', cause: new Error('y') }),
      1,
    ),
    '…but any cause will not do',
  );
  const fixed = retryPlan({ delay: 25 });
  assertEq(fixed.delay(1), 25, 'a number delay is constant');
  assertEq(fixed.delay(4), 25, '…at every attempt');
  const backoff = retryPlan({
    attempts: 5,
    delay: (attempt) => 2 ** attempt * 10,
    on: (_error, attempt) => attempt < 2,
  });
  assertEq(backoff.attempts, 5, 'budget');
  assertEq(backoff.delay(3), 80, 'backoff of the attempt number');
  assert(backoff.on(new Error('x'), 1), 'the caller predicate decides');
  assert(!backoff.on(new Error('x'), 2), '…and sees the attempt number');
  for (const attempts of [0, -1, 1.5, '3' as unknown as number]) {
    assertThrowsMessage(
      () => retryPlan({ attempts }),
      'retry.attempts must be an integer of at least 1',
      `rejects ${String(attempts)}`,
    );
  }
});

test('cancellation: anySignal combines a query and a scope signal', () => {
  const own = new AbortController();
  const scope = new AbortController();
  assertEq(anySignal(undefined, undefined), undefined, 'neither');
  assertEq(anySignal(own.signal, undefined), own.signal, 'the query alone');
  assertEq(anySignal(undefined, scope.signal), scope.signal, 'the scope alone');
  const both = anySignal(own.signal, scope.signal)!;
  assert(both !== own.signal && both !== scope.signal, 'both: a new signal');
  assert(!both.aborted, 'not aborted yet');
  const reason = new Error('scope went away');
  scope.abort(reason);
  assert(both.aborted, 'either one aborts it');
  assertEq(both.reason, reason, 'and its reason is that one’s');
});

// ---------------------- intake (backlog B72) ----------------------

/** The rejection's message must carry `fragment`. */
async function rejects(
  run: Promise<unknown>,
  fragment: string,
  label: string,
): Promise<void> {
  try {
    await run;
  } catch (error) {
    const message = (error as Error).message;
    assert(
      message.includes(fragment),
      `${label}: expected an error containing ${
        JSON.stringify(fragment)
      }, got: ${message}`,
    );
    return;
  }
  throw new Error(`${label}: expected a rejection, got none`);
}

/** A driver stand-in: records every statement and reservation, and fails
 * the statements `fail` picks — enough to reach the two failure paths of the
 * manual form's opening, which a real server no longer can once the level is
 * checked (a BEGIN that fails is a connection that failed). */
function fakeSql(fail?: (text: string) => Error | undefined) {
  const calls: string[] = [];
  let released = 0;
  const reserved = {
    unsafe(text: string): Promise<unknown[]> & { execute(): unknown } {
      calls.push(text);
      const error = fail?.(text);
      const answer = error === undefined
        ? Promise.resolve([])
        : Promise.reject(error);
      // The driver's pending query dispatches on `execute()` (B203).
      return Object.assign(answer, { execute: () => answer });
    },
    release(): void {
      released++;
    },
  };
  const sql = {
    reserve(): Promise<typeof reserved> {
      calls.push('reserve');
      return Promise.resolve(reserved);
    },
    begin(): Promise<unknown> {
      calls.push('begin (driver)');
      return Promise.resolve([]);
    },
  };
  const counters = newCounters();
  const $transaction = makeTransaction(
    sql as unknown as Sql,
    SCHEMA,
    () => ({}),
    undefined,
    counters,
    new Set(),
  );
  return { $transaction, calls, counters, released: () => released };
}

test('transaction intake: the level is one of three spellings, checked before it is written', () => {
  const rule =
    "cosmo: $transaction isolationLevel must be 'read committed', 'repeatable read' or 'serializable'";
  // The manual form sends BEGIN over the simple protocol, where this was a
  // second statement: it dropped the table and committed (probed).
  assertThrowsMessage(
    () =>
      beginOptions({
        isolationLevel: 'serializable; drop table users; commit',
      }),
    `${rule}, got "serializable; drop table users; commit"`,
    'a semicolon is refused, not stripped',
  );
  assertThrowsMessage(
    () => beginOptions({ isolationLevel: 'bogus level' }),
    `${rule}, got "bogus level"`,
    'a raw 42601 from the server before',
  );
  assertThrowsMessage(
    () => beginOptions({ isolationLevel: 5 as unknown as string }),
    `${rule}, got 5`,
    'not a string',
  );
  assertThrowsMessage(
    () => beginOptions({ isolationLevel: 'SERIALIZABLE' }),
    `${rule}, got "SERIALIZABLE" (did you mean 'serializable'?)`,
    'the SQL keyword casing is the near miss it is',
  );
  assertThrowsMessage(
    () => beginOptions({ isolationLevel: 'serialisable' }),
    "(did you mean 'serializable'?)",
    'a spelling',
  );
  // Postgres accepts the spelling and runs it as read committed — the reason
  // the type layer never offered it (specs/transactions.md non-goals).
  assertThrowsMessage(
    () => beginOptions({ isolationLevel: 'read uncommitted' }),
    `${rule}, got "read uncommitted" — Postgres runs 'read uncommitted' as 'read committed', so that is the level to ask for`,
    'read uncommitted says why',
  );
});

test('transaction intake: readOnly and deferrable are booleans, and deferrable asks for its one transaction', () => {
  // `readOnly: 'yes'` was not read only, and the write went through.
  assertThrowsMessage(
    () => beginOptions({ readOnly: 'yes' as unknown as boolean }),
    'cosmo: $transaction readOnly must be true or false, got "yes"',
    'readOnly',
  );
  assertThrowsMessage(
    () => beginOptions({ deferrable: 1 as unknown as boolean }),
    'cosmo: $transaction deferrable must be true or false, got 1',
    'deferrable',
  );
  // Postgres ignores DEFERRABLE anywhere else, so each of these ran as if it
  // had not been asked for.
  for (
    const options of [
      { deferrable: true },
      { deferrable: true, readOnly: true },
      { deferrable: true, isolationLevel: 'serializable' },
      {
        deferrable: true,
        isolationLevel: 'repeatable read',
        readOnly: true,
      },
    ]
  ) {
    assertThrowsMessage(
      () => beginOptions(options),
      "cosmo: $transaction deferrable needs isolationLevel 'serializable' and readOnly: true — Postgres ignores DEFERRABLE on any other transaction (docs/transactions/retry.md)",
      JSON.stringify(options),
    );
  }
});

test('transaction intake: the options object, its key set, its signal, and retry by form', () => {
  assertEq(checkOptions(undefined, 'manual'), undefined, 'absent');
  for (
    const [value, shown] of [
      [null, 'null'],
      [5, '5'],
      ['serializable', '"serializable"'],
      [[], 'an array'],
      [() => 1, 'a function'],
      [new Date(0), 'a Date'],
    ] as const
  ) {
    assertThrowsMessage(
      () => checkOptions(value, 'callback'),
      `cosmo: $transaction options must be an object, got ${shown}`,
      `options ${shown}`,
    );
  }
  // A typo'd key ran at the session's default level without a word.
  assertThrowsMessage(
    () => checkOptions({ isolationLevl: 'serializable' }, 'callback'),
    "cosmo: $transaction: unknown option 'isolationLevl' (did you mean 'isolationLevel'?)",
    'a near miss',
  );
  assertThrowsMessage(
    () => checkOptions({ timeout: 5000 }, 'manual'),
    "cosmo: $transaction: unknown option 'timeout'",
    'Prisma’s whole-transaction timeout is not an option here',
  );
  assertThrowsMessage(
    () => checkOptions({ constructor: 1 }, 'batch'),
    "cosmo: $transaction: unknown option 'constructor'",
    'a prototype name is a name like any other',
  );
  // It died in `throwIfAborted is not a function`.
  assertThrowsMessage(
    () => checkOptions({ signal: 'x' }, 'batch'),
    'cosmo: $transaction signal must be an AbortSignal, got "x"',
    'signal',
  );
  assertThrowsMessage(
    () => checkOptions({ signal: {} }, 'callback'),
    'cosmo: $transaction signal must be an AbortSignal, got an object',
    'an object is not a signal',
  );
  const signal = new AbortController().signal;
  const options = checkOptions({ signal, retry: true }, 'callback');
  assert(options?.signal === signal, 'the options come back as given');
  for (const form of ['batch', 'manual'] as const) {
    assertThrowsMessage(
      () => checkOptions({ retry: true }, form),
      `cosmo: $transaction retry is the callback form's alone — the ${form} form has no callback to re-run (docs/transactions/manual-form.md)`,
      `retry on the ${form} form`,
    );
  }
});

test('transaction intake: retry is true or its object, closed, each member its kind', () => {
  // `false` read as the object form with every default: three attempts.
  assertThrowsMessage(
    () => retryPlan(false as never),
    'cosmo: $transaction retry must be true or { attempts, delay, on }, got false — leave it out, or set attempts: 1, for a single attempt',
    'retry: false',
  );
  assertThrowsMessage(
    () => retryPlan('yes' as never),
    'cosmo: $transaction retry must be true or { attempts, delay, on }, got "yes"',
    'retry: "yes"',
  );
  assertThrowsMessage(
    () => retryPlan({ attemps: 5 } as never),
    "cosmo: $transaction: unknown option 'retry.attemps' (did you mean 'retry.attempts'?)",
    'the typo that retried three times',
  );
  for (
    const [delay, shown] of [
      [-1, '-1'],
      [Number.NaN, 'NaN'],
      [Number.POSITIVE_INFINITY, 'Infinity'],
      ['25', '"25"'],
      // 30 days: past what a timer keeps, it retried at once (B385).
      [2_592_000_000, '2592000000'],
    ] as const
  ) {
    assertThrowsMessage(
      () => retryPlan({ delay: delay as number }),
      `cosmo: $transaction retry.delay must be a non-negative number of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs), or a function of the attempt number, got ${shown}`,
      `delay ${shown}`,
    );
  }
  // A function's answer is held to the same bound, when it is asked (B385).
  const plan = retryPlan({ delay: (attempt) => attempt * 2 ** 30 });
  assertEq(plan.delay(1), 2 ** 30, 'a wait a timer keeps');
  assertThrowsMessage(
    () => plan.delay(2),
    'cosmo: $transaction retry.delay returned a wait for attempt 2 longer than a timer runs (2147483647 ms, about 24.8 days), got 2147483648',
    'a wait past it',
  );
  // It died as `retry.on is not a function`, in place of the error the
  // caller's transaction had actually hit.
  assertThrowsMessage(
    () => retryPlan({ on: 'x' as never }),
    'cosmo: $transaction retry.on must be a function of (error, attempt), got "x"',
    'on',
  );
  assertEq(retryPlan({ delay: 0 }).delay(3), 0, 'zero is a delay');
});

test('transaction intake: the first argument picks the form, and nothing else opens one', async () => {
  const { $transaction, calls, counters } = fakeSql();
  const cases: [unknown[], string][] = [
    [
      [5],
      'cosmo: $transaction takes a callback, an array of queries, or an options object, got 5',
    ],
    [[null], 'got null'],
    [['serializable'], 'got "serializable"'],
    // Options first, the way some drivers spell it: this reserved a
    // connection, began, and never ran the callback.
    [
      [{ isolationLevel: 'serializable' }, () => Promise.resolve(1)],
      'cosmo: $transaction(options) takes one argument, got a second (a function) — the callback form is $transaction(fn, options), callback first',
    ],
    [[undefined, {}], 'got a second (an object)'],
    [
      [() => Promise.resolve(1), null],
      'cosmo: $transaction options must be an object, got null',
    ],
    [[[], 5], 'cosmo: $transaction options must be an object, got 5'],
    [
      [() => Promise.resolve(1), { isolationLevel: 'bogus' }],
      'isolationLevel must be',
    ],
    [[[], { readOnly: 'yes' }], 'readOnly must be true or false'],
    [
      [{ isolationLevel: 'serializable; drop table users; commit' }],
      'isolationLevel must be',
    ],
    [[() => Promise.resolve(1), { retry: false }], 'retry must be true or'],
    [[{ lockTimeout: -1 }], 'lockTimeout must be a non-negative integer'],
    [[[], { retry: true }], "retry is the callback form's alone"],
  ];
  for (const [args, fragment] of cases) {
    await rejects(
      $transaction(...args),
      fragment,
      `$transaction(${args.map((arg) => typeof arg).join(', ')})`,
    );
  }
  assertEq(calls, [], 'no refused call reserved a connection or began');
  assertEq(counters.transactions.count, 0, 'and none was counted');
});

test('transaction: a failed BEGIN only releases; a failed SET LOCAL rolls back first', async () => {
  // The connection dropping under BEGIN: nothing began, so there is nothing
  // to roll back.
  const gone = fakeSql((text) =>
    text.startsWith('begin') ? new Error('connection went away') : undefined
  );
  await rejects(
    gone.$transaction({ statementTimeout: 5 }),
    'connection went away',
    'the BEGIN failure, as it came',
  );
  // The SET LOCAL rode BEGIN's pipeline (B203): sent, and answered — by a
  // connection that was gone — but never rolled back.
  assertEq(
    gone.calls,
    ['reserve', 'begin ', 'set local statement_timeout = 5'],
    'no rollback',
  );
  assertEq(gone.released(), 1, 'released');
  assertEq(gone.counters.transactions.count, 1, 'it reached BEGIN');
  // A timeout past Postgres's range fails after BEGIN, inside an aborted
  // transaction; released without a rollback, the connection answered every
  // later query with 25P02 (probed).
  const refused = fakeSql((text) =>
    text.startsWith('set local')
      ? new Error('invalid value for parameter "statement_timeout"')
      : undefined
  );
  await rejects(
    refused.$transaction({ statementTimeout: 2 ** 31 }),
    'invalid value for parameter',
    'the SET LOCAL failure, as it came',
  );
  assertEq(
    refused.calls,
    [
      'reserve',
      'begin ',
      'set local statement_timeout = 2147483648',
      'rollback',
    ],
    'rolled back before it went home',
  );
  assertEq(refused.released(), 1, 'released once');
});

test('transaction: a savepoint name is a non-empty string, and any string is quoted', async () => {
  const { $transaction, calls } = fakeSql();
  const tx = await $transaction() as {
    $savepoint(name?: unknown): Promise<unknown>;
  };
  await rejects(
    tx.$savepoint(5),
    'cosmo: $savepoint name must be a non-empty string, got 5',
    'it died in `replaceAll`',
  );
  await rejects(
    tx.$savepoint(''),
    'cosmo: $savepoint name must be a non-empty string, got ""',
    'Postgres’s zero-length identifier error, before',
  );
  // Postgres keeps 63 bytes of a name: two sharing those were one savepoint,
  // and rolling back to one rolled back to the other (B384).
  const long = 'a'.repeat(62) + 'é';
  await rejects(
    tx.$savepoint(long),
    `cosmo: $savepoint name is 64 bytes in UTF-8; Postgres keeps 63 of a name, so two that share those would be one savepoint — use a shorter one, got "${long}"`,
    'past 63 bytes',
  );
  await rejects(
    tx.$savepoint('a\0b'),
    'cosmo: $savepoint name must not contain a NUL character, got "a\\u0000b"',
    'a NUL broke the protocol message',
  );
  await tx.$savepoint('a'.repeat(63));
  assertEq(calls.at(-1), `savepoint "${'a'.repeat(63)}"`, '63 bytes is fine');
  await tx.$savepoint('before "import"');
  assertEq(calls.at(-1), 'savepoint "before ""import"""', 'quoted');
  await tx.$savepoint();
  assertEq(calls.at(-1), 'savepoint "cosmo_sp_0"', 'generated');
});

test('live: a context capture without an async context just calls (B292)', () => {
  for (
    const host of [{}, { process: {} }, {
      process: { getBuiltinModule: () => undefined },
    }]
  ) {
    assertEq(captureContext(host)(() => 7), 7, JSON.stringify(host));
  }
});

test('transaction: the callback mark needs an async context (B213)', async () => {
  // workerd without nodejs_compat has no process and no node: modules;
  // the client loads there and simply does not detect.
  assertEq(asyncContext({}), undefined, 'no process');
  assertEq(asyncContext({ process: {} }), undefined, 'no getBuiltinModule');
  assertEq(
    asyncContext({ process: { getBuiltinModule: () => undefined } }),
    undefined,
    'no async_hooks',
  );
  // Unmarked, nothing is refused.
  const unmarked = callbackScope(undefined);
  const counters = {} as Mark['counters'];
  assertEq(
    await unmarked.inside(counters, () => {
      unmarked.refuse({ counters }, 'client.user.count()');
      return Promise.resolve(5);
    }),
    5,
    'the body runs, unrefused',
  );
  assertEq(unmarked.outside(() => 6), 6, 'outside runs it too');
  const context = asyncContext<number>();
  assert(context !== undefined, 'this runtime has one');
  assertEq(context.run(7, () => context.getStore()), 7, 'it carries a store');
});
