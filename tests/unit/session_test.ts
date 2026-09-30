// The CLI session guard's unit suite (src/cli/session.ts, backlog B179):
// what the first and second signal do, the grace timer, and the unguarded
// session the programmatic API uses. The signal source, the exit and the
// statements are stand-ins; the e2e suite sends real signals.
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  guardSignals,
  Interrupted,
  interruption,
  NotSent,
  unguarded,
} from '../../src/cli/session.ts';

type Signal = 'SIGINT' | 'SIGTERM';

/** A statement that settles when told, recording its cancels. */
function statement(cancel: () => unknown = () => undefined) {
  let settle!: (value: string) => void;
  const promise = new Promise<string>((resolve) => settle = resolve);
  const query = {
    cancels: 0,
    then: promise.then.bind(promise),
    cancel() {
      query.cancels++;
      return cancel();
    },
  };
  return { query, settle };
}

function harness(graceMs = 60_000) {
  let fire!: (signal: Signal) => void;
  const lines: string[] = [];
  const exits: number[] = [];
  let ends = 0;
  let uninstalled = 0;
  const guard = guardSignals(
    'test',
    (line) => lines.push(line),
    {
      end: (options: { timeout: number }) => {
        assertEq(options, { timeout: 0 }, 'ended at once');
        ends++;
        return Promise.resolve();
      },
    },
    {
      watch: (handler) => {
        fire = handler;
        return () => uninstalled++;
      },
      exit: (code) => void exits.push(code),
      graceMs,
    },
  );
  return {
    guard,
    fire: (signal: Signal) => fire(signal),
    lines,
    exits,
    ends: () => ends,
    uninstalled: () => uninstalled,
  };
}

test('session: the unguarded session only awaits', async () => {
  const { query, settle } = statement();
  const running = unguarded.run(query);
  settle('rows');
  assertEq(await running, 'rows', 'the result');
  assertEq(unguarded.signal, undefined, 'no signal');
  unguarded.dispose();
});

test('session: the first signal cancels the statement in flight and stops the next', async () => {
  const h = harness();
  const { query, settle } = statement();
  const running = h.guard.run(query);
  h.fire('SIGINT');
  assertEq(h.guard.signal, 'SIGINT', 'recorded');
  assertEq(query.cancels, 1, 'cancelled through the driver');
  settle('cancelled');
  assertEq(await running, 'cancelled', 'the statement settles as it does');
  let refused: unknown;
  const next = statement();
  try {
    await h.guard.run(next.query);
  } catch (error) {
    refused = error;
  }
  assert(refused instanceof NotSent, "the guard's own refusal");
  assertEq((refused as Interrupted).exitCode, 130, 'exit 130');
  assertEq(
    (refused as Error).message,
    'cosmo test: SIGINT — stopped before the next statement',
    'message',
  );
  assertEq(next.query.cancels, 0, 'the next one is never sent');
  // A second signal exits at once.
  h.fire('SIGTERM');
  assertEq(h.lines, ['cosmo test: SIGTERM again — exiting now'], 'said');
  assertEq(h.exits, [130], 'exited');
  h.guard.dispose();
  assertEq(h.uninstalled(), 1, 'uninstalled');
});

test('session: a signal between statements, and a cancel that cannot be sent', async () => {
  const h = harness();
  h.fire('SIGTERM');
  assertEq(h.guard.signal, 'SIGTERM', 'nothing in flight to cancel');
  h.guard.dispose();

  const failing = harness();
  const { query, settle } = statement(() =>
    Promise.reject(new Error('no second connection'))
  );
  const running = failing.guard.run(query);
  failing.fire('SIGINT');
  settle('done');
  await running;
  // The rejected CancelRequest was swallowed: nothing unhandled.
  await new Promise((resolve) => setTimeout(resolve, 10));
  failing.guard.dispose();
});

test('session: a statement that does not stop within the grace period', async () => {
  const h = harness(20);
  const { query, settle } = statement();
  const running = h.guard.run(query);
  h.fire('SIGINT');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assertEq(
    h.lines,
    [
      'cosmo test: the statement in flight did not stop within 0.02 s — exiting; the server rolls it back once it sees the connection close',
    ],
    'said',
  );
  assertEq(h.ends(), 1, 'the session ended');
  assertEq(h.exits, [130], 'exited');
  settle('late');
  await running;
  h.guard.dispose();

  // Disposed in time, the timer never fires.
  const quick = harness(20);
  quick.fire('SIGINT');
  quick.guard.dispose();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assertEq(quick.exits, [], 'no exit after dispose');
});

test('session: a command words the interruption, unless it already did', () => {
  const summary = (signal: string) => `stopped by ${signal}`;
  const plain = new Error('boom');
  assertEq(interruption(unguarded, plain, summary), plain, 'no signal');
  const h = harness();
  h.fire('SIGTERM');
  const told = new Interrupted('the command said it');
  assertEq(interruption(h.guard, told, summary), told, 'already worded');
  for (const error of [new NotSent('placeholder'), plain]) {
    const worded = interruption(h.guard, error, summary) as Interrupted;
    assert(worded instanceof Interrupted, 'an interruption');
    assertEq(worded.message, 'stopped by SIGTERM', 'worded');
    assertEq(worded.cause, error, 'the cause kept');
  }
  h.guard.dispose();
});
