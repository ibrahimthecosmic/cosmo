// Transaction option compilation (specs/transactions.md): the BEGIN suffix,
// the SET LOCAL timeout statements and their validation, and the retry plan
// — all pure, so no Postgres. Plus `anySignal`, the one place a query's
// signal and a transaction scope's combine (specs/cancellation.md).
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import {
  beginOptions,
  retryPlan,
  timeoutStatements,
} from '../../src/client/transaction.ts';
import { anySignal } from '../../src/client/execute.ts';
import { ConcurrencyError } from '../../src/client/errors.ts';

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
  assertEq(defaults.attempts, 3, 'default budget');
  assertEq(defaults.delay(1), 0, 'default delay: none');
  assertEq(defaults.delay(9), 0, '…at every attempt');
  const info = {
    code: '40001',
    model: undefined,
    schema: undefined,
    table: undefined,
    constraint: undefined,
    cause: new Error('wire'),
  };
  assert(
    defaults.on(new ConcurrencyError('x', info), 1),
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
