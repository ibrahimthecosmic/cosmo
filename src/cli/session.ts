// A CLI command's one database session (backlog B178–B180): the advisory
// lock that makes a second run of the same command wait for the first, the
// signal handling that stops the server's work when the operator stops the
// command, and the server-side check that ends a killed command's backend.
// `migrate` (all but `status`) and `subscription-setup` hold one.
import type { Sql } from 'postgres';
import {
  exit as runtimeExit,
  type Signal,
  watchSignals,
} from '../runtime/env.ts';
import { CliError } from './config.ts';
import { clearTimeout, setTimeout } from '../runtime/timers.ts';

/** cosmo's first key in the two-key advisory-lock form (`'cosm'`): a lock of
 * cosmo's never meets an application's one-key locks, and the second key
 * says what it guards. */
export const LOCK_CLASS = 0x636f736d;

/** A command stopped by SIGINT or SIGTERM: printed like any failure, with
 * what stayed applied, and the process exits 130. */
export class Interrupted extends CliError {
  readonly exitCode = 130;
}

/** The guard's own refusal of a statement once a signal has arrived: a
 * placeholder the command replaces with its account of what stayed. */
export class NotSent extends Interrupted {}

/** A failure after a signal, as the command reports it: an interruption the
 * command already described passes through; anything else — the guard's
 * refusal, a cancelled statement outside the command's own accounting — is
 * `summary`. Without a signal, the error is left as it is. */
export function interruption(
  guard: Interrupts,
  error: unknown,
  summary: (signal: Signal) => string,
): unknown {
  if (guard.signal === undefined) return error;
  if (error instanceof Interrupted && !(error instanceof NotSent)) return error;
  return new Interrupted(summary(guard.signal), { cause: error });
}

/** A statement the session sends: awaited, and cancellable by the driver. */
export type Cancellable<T> = PromiseLike<T> & { cancel(): unknown };

/** The session's statements that a signal must be able to stop. */
export interface Interrupts {
  /** The first signal received, once one has. */
  readonly signal: Signal | undefined;
  /** Await `query` as the statement in flight — the one a signal cancels.
   * Once a signal has arrived, nothing more is sent: the call rejects with
   * `Interrupted` and `query` never executes. */
  run<T>(query: Cancellable<T>): Promise<T>;
  /** Stop watching: the command is done with its session. */
  dispose(): void;
}

/** No signal handling: the programmatic API's session (`cosmo/migrate`). A
 * library leaves its host's SIGINT alone. */
export const unguarded: Interrupts = {
  signal: undefined,
  run: async <T>(query: Cancellable<T>): Promise<T> => await query,
  dispose() {},
};

export interface InterruptOptions {
  /** Installs the signal handler; returns its uninstaller. */
  watch?: (handler: (signal: Signal) => void) => () => void;
  exit?: (code: number) => void;
  /** How long the statement in flight gets to settle after its cancel. */
  graceMs?: number;
}

/** The CLI's session guard (B179). The first SIGINT or SIGTERM cancels the
 * statement in flight through the driver (a CancelRequest) and stops the
 * command from sending another: the command's own error path then reports
 * what was rolled back and what stayed, and exits 130. A statement that has
 * not settled `graceMs` later ends the session and exits; a second signal
 * exits at once. `log` takes the guard's own lines (stderr); `session` is
 * the driver instance the grace timer ends. */
export function guardSignals(
  command: string,
  log: (line: string) => void,
  session: { end(options: { timeout: number }): Promise<unknown> },
  options: InterruptOptions = {},
): Interrupts {
  const {
    watch = watchSignals,
    exit = runtimeExit,
    graceMs = 5000,
  } = options;
  let signal: Signal | undefined;
  let inflight: Cancellable<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = watch((received) => {
    if (signal !== undefined) {
      log(`cosmo ${command}: ${received} again — exiting now`);
      exit(130);
      return;
    }
    signal = received;
    // The CancelRequest's promise rejects when the connection it needs
    // cannot be opened; the grace timer covers that case too.
    Promise.resolve(inflight?.cancel()).catch(() => {});
    timer = setTimeout(() => {
      log(
        `cosmo ${command}: the statement in flight did not stop within ${
          graceMs / 1000
        } s — exiting; the server rolls it back once it sees the connection close`,
      );
      const done = () => exit(130);
      session.end({ timeout: 0 }).then(done, done);
    }, graceMs);
  });
  return {
    get signal() {
      return signal;
    },
    async run<T>(query: Cancellable<T>): Promise<T> {
      if (signal !== undefined) {
        throw new NotSent(
          `cosmo ${command}: ${signal} — stopped before the next statement`,
        );
      }
      inflight = query;
      try {
        return await query;
      } finally {
        inflight = undefined;
      }
    },
    dispose() {
      stop();
      clearTimeout(timer);
    },
  };
}

/** Postgres 14+ probes the client's socket every second while a statement
 * runs, so the backend of a command killed outright (SIGKILL, a lost
 * container) aborts within a second instead of holding its locks until the
 * statement ends. Postgres 13 has no such setting; the query is then a
 * no-op. A `RESET ALL` undoes it, so it is sent again after one. */
export const CHECK_CONNECTION =
  `SELECT set_config('client_connection_check_interval', '1s', false)
   WHERE current_setting('server_version_num')::int >= 140000`;

/** Take the session advisory lock `(LOCK_CLASS, hashtext(key))`, waiting as
 * long as another session holds it (a signal stops the wait). `waiting` is
 * told first, with the holders' pids. The lock is released when the session
 * ends.
 *
 * The wait polls rather than blocking in `pg_advisory_lock`: a statement
 * blocked there holds a snapshot for as long as it waits, and the holder's
 * `CREATE INDEX CONCURRENTLY` (a no-transaction migration, a tenant-key
 * identity) waits for every older snapshot to go away — each would wait on
 * the other, and the deadlock detector would fail one of them. A poll's
 * snapshot lasts one short statement. */
export async function sessionLock(
  sql: Sql,
  guard: Interrupts,
  key: string,
  waiting: (pids: string) => void,
  pollMs = 200,
): Promise<void> {
  const attempt = async (): Promise<boolean> => {
    const [{ locked }] = await guard.run(
      sql.unsafe(
        `SELECT pg_try_advisory_lock(${LOCK_CLASS}, hashtext($1)) AS locked`,
        [key],
      ),
    );
    return locked === true;
  };
  if (await attempt()) return;
  const [{ pids }] = await guard.run(
    sql.unsafe(
      `SELECT coalesce(string_agg(pid::text, ', ' ORDER BY pid), 'unknown') AS pids
       FROM pg_locks
       WHERE locktype = 'advisory' AND granted AND objsubid = 2
         AND database = (SELECT oid FROM pg_database
                         WHERE datname = current_database())
         AND classid = ${LOCK_CLASS} AND objid = hashtext($1)::oid`,
      [key],
    ),
  );
  waiting(pids as string);
  while (!await attempt()) {
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
}
