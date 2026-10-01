// cosmo's own processes, run twice or stopped (backlog B176, B178, B179,
// B180, B184): `migrate` and `subscription-setup` wait for a second run of
// themselves, stop the server's work on SIGINT / SIGTERM and exit 130, and
// neither records nor reuses an index a concurrent build left INVALID. The
// signals are real, sent to this process while the command runs in-process.
import { test } from '../runtime.ts';
import process from 'node:process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import {
  assert,
  assertContains,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';
import { LOCK_CLASS } from '../../src/cli/session.ts';
import { checksum } from '../../src/cli/migrate/split.ts';

const LEDGER_KEY = '"public"."cosmo_migrations"';

/** Poll `pg_stat_activity` (another session's view) until some backend
 * other than the caller's runs a statement matching `pattern`. */
async function untilRunning(
  admin: Sql,
  pattern: string,
  extra = 'true',
): Promise<void> {
  for (let tries = 0; tries < 1000; tries++) {
    const [{ n }] = await admin.unsafe(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND query LIKE $1 AND (${extra})`,
      [pattern],
    );
    if (n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`nothing ever ran ${pattern}`);
}

/** A transaction holding a snapshot open on a connection of its own: every
 * `CREATE INDEX CONCURRENTLY` started after it waits for it to end. */
async function openSnapshot(url: string) {
  const holder = postgres(url, { prepare: false, max: 1 });
  const reserved = await holder.reserve();
  await reserved.unsafe('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await reserved.unsafe('SELECT 1');
  return async () => {
    await reserved.unsafe('COMMIT');
    reserved.release();
    await holder.end();
  };
}

/** A session holding cosmo's advisory lock on `key`, and its pid. */
async function holdLock(url: string, key: string) {
  const holder = postgres(url, { prepare: false, max: 1 });
  const [{ pid }] = await holder.unsafe(
    `SELECT pg_backend_pid() AS pid, pg_advisory_lock(${LOCK_CLASS}, hashtext($1))`,
    [key],
  );
  return {
    pid: pid as number,
    holder,
    release: async () => {
      await holder.unsafe(
        `SELECT pg_advisory_unlock(${LOCK_CLASS}, hashtext($1))`,
        [key],
      );
      await holder.end();
    },
  };
}

const TRY_LOCK = '%pg_try_advisory_lock%';

/** Wait until a waiter has looked up the lock's holders: its first failed
 * `pg_try_advisory_lock` is followed by the `pg_locks` lookup, then the next
 * attempt — so a try-lock that started after the first one seen is past the
 * lookup. Releasing on the first sighting races the lookup (the waiter then
 * reports `pid unknown`). */
async function untilWaiting(admin: Sql): Promise<void> {
  const started = async (): Promise<string | undefined> => {
    const rows = await admin.unsafe(
      `SELECT query_start::text AS at FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND query LIKE $1`,
      [TRY_LOCK],
    );
    return rows[0]?.at as string | undefined;
  };
  let first: string | undefined;
  for (let tries = 0; tries < 1000; tries++) {
    const at = await started();
    if (at !== undefined && first === undefined) first = at;
    else if (at !== undefined && at !== first) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the waiter never polled the lock a second time');
}

test('cosmo migrate: a second run waits, a signal stops it, invalid indexes are refused', async (t) => {
  await withDatabase('process_migrate', undefined, async (url) => {
    const dir = makeProjectDir();
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations, { recursive: true });
    const base = ['migrate', '--url', url, '--dir', migrations, '--no-pull'];
    const write = (name: string, text: string): void =>
      writeFileSync(join(migrations, name), text);
    const remove = (name: string): void => rmSync(join(migrations, name));
    const admin = postgres(url, { prepare: false, max: 2, onnotice: () => {} });
    const exists = async (relation: string): Promise<boolean> => {
      const [{ r }] = await admin.unsafe('SELECT to_regclass($1) AS r', [
        relation,
      ]);
      return r !== null;
    };
    const valid = async (index: string): Promise<boolean | null> => {
      const rows = await admin.unsafe(
        'SELECT indisvalid AS v FROM pg_index WHERE indexrelid = to_regclass($1)',
        [index],
      );
      return rows.length === 0 ? null : rows[0].v as boolean;
    };
    try {
      await t.step(
        'B178: a second run waits for the lock, then finds the work done',
        async () => {
          const A = '20260401000000_widgets.sql';
          const text = 'CREATE TABLE widgets (id int);';
          write(A, text);
          const lock = await holdLock(url, LEDGER_KEY);
          const running = runCli(base);
          await untilWaiting(admin);
          // The run holding the lock applies the file meanwhile.
          await lock.holder.unsafe(text);
          await lock.holder.unsafe(`CREATE TABLE cosmo_migrations (
            name text PRIMARY KEY, checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT now(),
            duration_ms integer NOT NULL)`);
          await lock.holder.unsafe(
            'INSERT INTO cosmo_migrations (name, checksum, duration_ms) VALUES ($1, $2, 0)',
            [A, checksum(text)],
          );
          await lock.release();
          const result = await running;
          assert(result.code === 0, `the waiter exits 0: ${result.err}`);
          assertContains(
            result.out,
            `cosmo migrate: waiting for another migrate run (pid ${lock.pid})`,
          );
          assertContains(result.out, 'cosmo migrate: nothing to apply');
        },
      );

      await t.step(
        'B179: a signal cancels the statement, rolls the file back, exit 130',
        async () => {
          const B = '20260401000100_slow.sql';
          write(B, 'CREATE TABLE sig_t (id int);\nSELECT pg_sleep(30);');
          const started = Date.now();
          const running = runCli(base);
          await untilRunning(admin, 'SELECT pg_sleep(30)%', "state = 'active'");
          process.kill(process.pid, 'SIGTERM');
          const result = await running;
          assert(result.code === 130, `exit 130: ${result.code} ${result.err}`);
          assert(
            Date.now() - started < 10_000,
            'it did not wait the sleep out',
          );
          assertContains(
            result.err,
            `cosmo migrate: SIGTERM — cancelled ${B} statement 2 (line 2)\n  SELECT pg_sleep(30)\n  rolled back; the file stays pending`,
          );
          assert(!await exists('sig_t'), 'rolled back');
          const [{ n }] = await admin.unsafe(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE query LIKE 'SELECT pg_sleep(30)%' AND state = 'active'`,
          );
          assert(n === 0, 'nothing left running on the server');
          remove(B);

          const C = '20260401000200_slow_nt.sql';
          write(
            C,
            '-- cosmo: no-transaction\nCREATE TABLE sig_nt (id int);\nSELECT pg_sleep(30);',
          );
          const second = runCli(base);
          await untilRunning(admin, 'SELECT pg_sleep(30)%', "state = 'active'");
          process.kill(process.pid, 'SIGTERM');
          const stopped = await second;
          assert(stopped.code === 130, `exit 130: ${stopped.err}`);
          assertContains(
            stopped.err,
            `cosmo migrate: SIGTERM — cancelled ${C} statement 2 (line 3)`,
          );
          assertContains(
            stopped.err,
            'statements 1–1 stayed applied and the file stays pending',
          );
          assert(await exists('sig_nt'), 'the first statement stayed');
          remove(C);

          // Stopped while it waits for the lock: nothing ran. (Deno's test
          // runner claims SIGINT for itself; the unit suite sends that one.)
          const lock = await holdLock(url, LEDGER_KEY);
          const waiting = runCli(base);
          await untilRunning(admin, TRY_LOCK);
          process.kill(process.pid, 'SIGTERM');
          const refused = await waiting;
          await lock.release();
          assert(refused.code === 130, `exit 130: ${refused.err}`);
          assertContains(
            refused.err,
            'cosmo migrate: SIGTERM — stopped; no file was running, and every file reported applied above stays applied',
          );
        },
      );

      await t.step(
        'B179: a signal while the ledger row waits on another runner',
        async () => {
          // Another runner holds the row uncommitted: the insert waits on it,
          // and the signal lands there, after the file's statements.
          for (
            const [name, text, stays] of [
              [
                '20260401000250_rec.sql',
                'CREATE TABLE rec_t (id int);',
                'rolled back, the file stays pending',
              ],
              [
                '20260401000260_rec_nt.sql',
                '-- cosmo: no-transaction\nCREATE TABLE rec_nt (id int);',
                'its statements ran but the ledger row was not written, so the file stays pending',
              ],
            ]
          ) {
            write(name, text);
            const holder = await admin.reserve();
            try {
              await holder.unsafe('BEGIN');
              await holder.unsafe(
                'INSERT INTO cosmo_migrations (name, checksum, duration_ms) VALUES ($1, $2, 0)',
                [name, checksum(text)],
              );
              const running = runCli(base);
              await untilRunning(
                admin,
                'INSERT INTO%cosmo_migrations%',
                "wait_event_type = 'Lock'",
              );
              process.kill(process.pid, 'SIGTERM');
              const stopped = await running;
              assert(stopped.code === 130, `exit 130: ${stopped.err}`);
              assertContains(
                stopped.err,
                `cosmo migrate: SIGTERM — stopped while recording ${name}; ${stays}`,
              );
              await holder.unsafe('ROLLBACK');
            } finally {
              holder.release();
            }
            remove(name);
          }
          await admin.unsafe('DROP TABLE rec_nt');
        },
      );

      await t.step(
        'B179: every file runs with the orphan check on (Postgres 14+)',
        async () => {
          const [{ version }] = await admin.unsafe(
            `SELECT current_setting('server_version_num')::int AS version`,
          );
          const read =
            `SELECT current_setting('client_connection_check_interval', true) AS v`;
          // The second file runs after the first one's RESET ALL.
          write('20260401000300_cci_a.sql', `CREATE TABLE cci_a AS ${read};`);
          write('20260401000400_cci_b.sql', `CREATE TABLE cci_b AS ${read};`);
          const result = await runCli(base);
          assert(result.code === 0, `apply: ${result.err}`);
          // Nothing left: a dry run plans nothing.
          const idle = await runCli([...base, '--dry-run']);
          assertContains(idle.out, 'cosmo migrate --dry-run: 0 pending');
          const expected = version >= 140000 ? '1s' : null;
          for (const table of ['cci_a', 'cci_b']) {
            const [{ v }] = await admin.unsafe(`SELECT v FROM ${table}`);
            assert(v === expected, `${table}: ${v}`);
          }
        },
      );

      await t.step(
        'B176: a failed concurrent build is named, refused on re-run, warned about',
        async () => {
          await admin.unsafe(`
            CREATE TABLE accounts (id int, email text);
            INSERT INTO accounts VALUES (1, 'a@x'), (2, 'b@x'), (3, 'b@x');
          `);
          const F = '20260401000500_uniq.sql';
          write(
            F,
            '-- cosmo: no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS accounts_email_key ON accounts (email);',
          );
          const failed = await runCli(base);
          assert(failed.code === 4, `the duplicate fails it: ${failed.out}`);
          assertContains(failed.err, 'could not create unique index');
          assertContains(
            failed.err,
            'it left index public.accounts_email_key INVALID — run DROP INDEX CONCURRENTLY public.accounts_email_key; before re-running',
          );
          assert(await valid('accounts_email_key') === false, 'left invalid');

          // The duplicate fixed, the re-run meets the leftover: IF NOT
          // EXISTS would skip it and record the file.
          await admin.unsafe(`DELETE FROM accounts WHERE id = 3`);
          const refused = await runCli(base);
          assert(refused.code === 4, `refused: ${refused.out}`);
          assertContains(
            refused.err,
            `cosmo migrate: ${F}: index public.accounts_email_key is INVALID (left by an earlier failed or interrupted build); IF NOT EXISTS would skip it — run DROP INDEX CONCURRENTLY public.accounts_email_key; then re-run`,
          );
          assert(
            !refused.err.includes('warning: index public.accounts_email_key'),
            'the file refusing it is the one report',
          );
          assert(await valid('accounts_email_key') === false, 'still there');
          const planned = await runCli([...base, '--dry-run']);
          assertContains(
            planned.out,
            `would apply ${F} (1 statements, no-transaction)`,
          );

          // A file that drops the leftover itself is not refused.
          write(
            F,
            '-- cosmo: no-transaction\nDROP INDEX CONCURRENTLY IF EXISTS accounts_email_key;\nCREATE UNIQUE INDEX CONCURRENTLY accounts_email_key ON accounts (email);',
          );
          const fixed = await runCli(base);
          assert(
            fixed.code === 0,
            `the drop-and-build file applies: ${fixed.err}`,
          );
          assertContains(fixed.out, `applied ${F}`);
          assert(await valid('accounts_email_key') === true, 'valid now');

          // A file whose statements succeed but leave an index invalid is
          // not recorded.
          const G = '20260401000600_invalidate.sql';
          write(
            G,
            "-- cosmo: no-transaction\nUPDATE pg_index SET indisvalid = false WHERE indexrelid = 'accounts_email_key'::regclass;",
          );
          const left = await runCli(base);
          assert(left.code === 4, `left invalid: ${left.out}`);
          assertContains(
            left.err,
            `cosmo migrate: ${G} left index public.accounts_email_key INVALID; nothing recorded, the file stays pending — run DROP INDEX CONCURRENTLY public.accounts_email_key; then re-run`,
          );
          remove(G);

          // Any other invalid index is one warning line, dry run included;
          // a transactional file is not checked (its build would roll back
          // whole).
          const H = '20260401000700_comment.sql';
          write(H, `COMMENT ON INDEX accounts_email_key IS 'checked';`);
          const warning =
            'cosmo migrate: warning: index public.accounts_email_key on public.accounts is INVALID (left by a failed or interrupted concurrent build) — DROP INDEX CONCURRENTLY public.accounts_email_key; clears it';
          const dry = await runCli([...base, '--dry-run']);
          assert(dry.code === 0, `dry run: ${dry.err}`);
          assertContains(dry.err, warning);
          const warned = await runCli(base);
          assert(warned.code === 0, `warned, applied: ${warned.err}`);
          assertContains(warned.err, warning);
          assertContains(warned.out, `applied ${H}`);
          await admin.unsafe('DROP INDEX accounts_email_key');

          // A build stopped by a signal names what it left.
          const I = '20260401000800_cic.sql';
          write(
            I,
            '-- cosmo: no-transaction\nCREATE INDEX CONCURRENTLY accounts_id_idx ON accounts (id);',
          );
          const endSnapshot = await openSnapshot(url);
          try {
            const running = runCli(base);
            await untilRunning(
              admin,
              'CREATE INDEX CONCURRENTLY%',
              "wait_event_type = 'Lock'",
            );
            process.kill(process.pid, 'SIGTERM');
            const stopped = await running;
            assert(stopped.code === 130, `exit 130: ${stopped.err}`);
            assertContains(
              stopped.err,
              `cosmo migrate: SIGTERM — cancelled ${I} statement 1 (line 2)`,
            );
            assertContains(
              stopped.err,
              'it left index public.accounts_id_idx INVALID — run DROP INDEX CONCURRENTLY public.accounts_id_idx; before re-running',
            );
          } finally {
            await endSnapshot();
          }
          assert(await valid('accounts_id_idx') === false, 'left invalid');
          await admin.unsafe('DROP INDEX accounts_id_idx');
          remove(I);
        },
      );
    } finally {
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('cosmo subscription-setup: a second run waits, a signal stops it, the tenant-key build is concurrent', async (t) => {
  await withDatabase(
    'process_subscription',
    `CREATE TABLE tenants_a (id serial PRIMARY KEY, org_id int NOT NULL);
     CREATE TABLE tenants_b (id serial PRIMARY KEY, org_id int NOT NULL);`,
    async (url) => {
      const admin = postgres(url, { prepare: false, max: 2 });
      const valid = async (index: string): Promise<boolean | null> => {
        const rows = await admin.unsafe(
          'SELECT indisvalid AS v FROM pg_index WHERE indexrelid = to_regclass($1)',
          [index],
        );
        return rows.length === 0 ? null : rows[0].v as boolean;
      };
      const setup = ['subscription-setup', '--url', url, '--all-tables'];
      try {
        await t.step(
          'B180: a second run waits for the lock, then finds it up to date',
          async () => {
            const lock = await holdLock(url, 'publication:cosmo');
            const running = runCli(setup);
            await untilWaiting(admin);
            // The run holding the lock creates the publication meanwhile.
            await lock.holder.unsafe('CREATE PUBLICATION cosmo FOR ALL TABLES');
            await lock.release();
            const result = await running;
            assert(result.code === 0, `the waiter exits 0: ${result.err}`);
            assertContains(
              result.out,
              `cosmo subscription-setup: waiting for another run on publication "cosmo" (pid ${lock.pid})`,
            );
            assertContains(
              result.out,
              'publication "cosmo" exists — --all-tables applies only when creating',
            );

            const again = await holdLock(url, 'publication:cosmo');
            const waiting = runCli(setup);
            await untilRunning(admin, TRY_LOCK);
            process.kill(process.pid, 'SIGTERM');
            const stopped = await waiting;
            await again.release();
            assert(stopped.code === 130, `exit 130: ${stopped.err}`);
            assertContains(
              stopped.err,
              'cosmo subscription-setup: SIGTERM — stopped; every change logged above stays applied, and a re-run finishes the rest',
            );
          },
        );

        await t.step(
          'B184: a failed build is dropped and reported, the others go on, exit 4',
          async () => {
            const endSnapshot = await openSnapshot(url);
            let result;
            try {
              result = await runCli([
                'subscription-setup',
                '--url',
                `${url}?statement_timeout=1500`,
                '--all-tables',
                '--tenant-key',
                'org_id',
              ]);
            } finally {
              await endSnapshot();
            }
            assert(result.code === 4, `exit 4: ${result.out}`);
            for (const table of ['tenants_a', 'tenants_b']) {
              assertContains(
                result.out,
                `cosmo subscription-setup: public.${table}: failed — building ${table}_cosmo_ri: canceling statement due to statement timeout (any INVALID index it left was dropped)`,
              );
              assert(
                await valid(`${table}_cosmo_ri`) === null,
                `${table}: nothing left`,
              );
            }
            assertContains(
              result.err,
              'cosmo subscription-setup: the tenant-key identity failed on public.tenants_a, public.tenants_b — see above; a re-run retries each',
            );
          },
        );

        await t.step(
          'B184: a build stopped by a signal is dropped and rebuilt by the next run',
          async () => {
            const tenant = [...setup, '--tenant-key', 'org_id'];
            const endSnapshot = await openSnapshot(url);
            try {
              const running = runCli(tenant);
              await untilRunning(
                admin,
                'CREATE UNIQUE INDEX CONCURRENTLY%',
                "wait_event_type = 'Lock'",
              );
              process.kill(process.pid, 'SIGTERM');
              const stopped = await running;
              assert(stopped.code === 130, `exit 130: ${stopped.err}`);
              assertContains(
                stopped.err,
                'cosmo subscription-setup: SIGTERM — cancelled building tenants_a_cosmo_ri on public.tenants_a; the next run drops the INVALID index it left and rebuilds it',
              );
            } finally {
              await endSnapshot();
            }
            assert(await valid('tenants_a_cosmo_ri') === false, 'left invalid');
            const rerun = await runCli(tenant);
            assert(rerun.code === 0, `re-run: ${rerun.err}`);
            assertContains(
              rerun.out,
              'cosmo subscription-setup: public.tenants_a: dropped INVALID index tenants_a_cosmo_ri (an earlier build failed or was killed) to rebuild it',
            );
            assertContains(
              rerun.out,
              'cosmo subscription-setup: public.tenants_a → REPLICA IDENTITY USING INDEX tenants_a_cosmo_ri (created on (id, org_id))',
            );
            assert(await valid('tenants_a_cosmo_ri') === true, 'rebuilt');
          },
        );
      } finally {
        await admin.end();
      }
    },
  );
});
