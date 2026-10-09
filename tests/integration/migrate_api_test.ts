// `cosmo/migrate` e2e (specs/migrations.md "Programmatic API"): the runner as
// functions — option checks, status on an unmigrated database, dry run,
// apply with the result and the log, a failing statement as a
// `MigrationError` carrying its file, statement, line and driver error, the
// integrity states and `allowOutOfOrder`, a missing file, a custom ledger
// table, and the defaults (`migrations/` under the working directory,
// `cosmo_migrations`). The formatting side is `migrate_test.ts`'s.
import { test } from '../runtime.ts';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import postgres from 'postgres';
import { migrate, MigrationError, migrationStatus } from '../../src/migrate.ts';
import { assert, makeProjectDir, withDatabase } from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

const USERS = '20260101000000_users.sql';
const POSTS = '20260101000200_posts.sql';
const EARLY = '20260101000050_early.sql';
const BROKEN = '20260101000300_broken.sql';

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection, got none');
}

async function tables(url: string): Promise<string[]> {
  const sql = postgres(url, { prepare: false });
  try {
    const rows = await sql.unsafe(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
    );
    return rows.map((row) => row.tablename as string);
  } finally {
    await sql.end();
  }
}

test('cosmo/migrate: options are checked before anything connects', async () => {
  const cases: [unknown, string][] = [
    [null, 'options must be an object'],
    [{}, '`url` is required'],
    [{ url: '' }, '`url` is required'],
    [{ url: 'postgres://x/y', dir: 3 }, '`dir` must be a string'],
    [{ url: 'postgres://x/y', table: 'no-dash' }, '`table` must be an'],
    [{ url: 'postgres://x/y', table: 7 }, '`table` must be an'],
    [
      { url: 'postgres://x/y', lockTimeout: -5 },
      '`lockTimeout` must be a whole number of milliseconds',
    ],
    [
      { url: 'postgres://x/y', lockTimeout: 1.5 },
      '`lockTimeout` must be a whole number of milliseconds',
    ],
    [
      { url: 'postgres://x/y', statementTimeout: -1 },
      '`statementTimeout` must be a whole number of milliseconds (0 runs as long as it takes)',
    ],
  ];
  for (const [options, fragment] of cases) {
    // deno-lint-ignore no-explicit-any
    const error = await rejection(() => migrate(options as any));
    assert(error instanceof MigrationError, `${fragment}: a MigrationError`);
    assert(
      (error as Error).message.includes(fragment),
      `expected ${fragment}, got ${(error as Error).message}`,
    );
    assert((error as Error).cause === undefined, 'no cause on a check');
  }
  await assertThrows(
    // deno-lint-ignore no-explicit-any
    () => migrationStatus({} as any),
    'cosmo migrate status: `url` is required',
    'status names its own verb',
  );
});

test('cosmo/migrate: apply, status, failures, integrity', async (t) => {
  await withDatabase('migrate_api', undefined, async (url) => {
    const dir = join(makeProjectDir(), 'db');
    mkdirSync(dir);
    const write = (name: string, text: string): void =>
      writeFileSync(join(dir, name), text);
    write(USERS, 'CREATE TABLE users (id int PRIMARY KEY);\n');
    write(
      POSTS,
      'CREATE TABLE posts (id int PRIMARY KEY);\n' +
        'INSERT INTO posts VALUES (1);\n',
    );

    await t.step('status on a database never migrated', async () => {
      const status = await migrationStatus({ url, dir });
      assertSame(status.pending, [USERS, POSTS], 'every file pending');
      assertSame(status.applied, [], 'nothing applied');
      assertSame(status.current, false, 'not current');
    });

    await t.step('a dry run reports and applies nothing', async () => {
      const lines: string[] = [];
      const result = await migrate({
        url,
        dir,
        dryRun: true,
        log: (line) => lines.push(line),
      });
      assertSame(result.applied, [], 'nothing applied');
      assertSame(result.pending, [USERS, POSTS], 'the files a run would apply');
      assertSame(await tables(url), ['cosmo_migrations'], 'only the ledger');
      assert(
        lines.at(-1) === 'cosmo migrate --dry-run: 2 pending',
        `log: ${lines.join(' | ')}`,
      );
    });

    await t.step('apply resolves with what ran', async () => {
      const lines: string[] = [];
      const result = await migrate({ url, dir, log: (l) => lines.push(l) });
      assertSame(
        result.applied.map(({ name, statements }) => [name, statements]),
        [[USERS, 1], [POSTS, 2]],
        'applied, in order, with statement counts',
      );
      assert(
        result.applied.every((file) => typeof file.ms === 'number'),
        'a duration per file',
      );
      assertSame(result.pending, [], 'pending is the dry run field');
      assertSame(result.missing, [], 'no missing files');
      assert(lines.at(-1) === 'cosmo migrate: 2 applied', lines.join(' | '));

      const again = await migrate({ url, dir, lockTimeout: 2000 });
      assertSame(again.applied, [], 'a second run applies nothing');

      const status = await migrationStatus({ url, dir });
      assertSame(status.current, true, 'current after apply');
      assertSame(status.pending, [], 'nothing pending');
      assertSame(
        status.applied.map((entry) => entry.name),
        [USERS, POSTS],
        'applied entries',
      );
      assert(
        status.applied.every((entry) => entry.appliedAt instanceof Date),
        'appliedAt is a Date',
      );
    });

    await t.step(
      'a failing statement names its file, statement and line',
      async () => {
        write(
          BROKEN,
          'CREATE TABLE broken (id int);\n\nINSERT INTO nowhere VALUES (1);\n',
        );
        const error = await rejection(() => migrate({ url, dir }));
        assert(error instanceof MigrationError, 'a MigrationError');
        assert(error instanceof Error, 'an Error');
        assertSame(error.name, 'MigrationError', 'its name');
        assertSame(error.file, BROKEN, 'file');
        assertSame(error.statement, 2, 'statement, 1-based');
        assertSame(error.line, 3, 'line');
        assertSame(
          (error.cause as { code?: string }).code,
          '42P01',
          'the driver error rides as cause',
        );
        assert(
          error.message.includes('rolled back; the file stays pending'),
          error.message,
        );
        assert(!(await tables(url)).includes('broken'), 'rolled back');
        const status = await migrationStatus({ url, dir });
        assertSame(status.pending, [BROKEN], 'the file stays pending');
        rmSync(join(dir, BROKEN));
      },
    );

    await t.step('integrity: modified and out-of-order', async () => {
      write(USERS, 'CREATE TABLE users (id int PRIMARY KEY); -- edited\n');
      write(EARLY, 'CREATE TABLE early (id int);\n');
      const status = await migrationStatus({ url, dir });
      assertSame(
        status.modified.map((entry) => entry.name),
        [USERS],
        'modified',
      );
      assertSame(status.outOfOrder, [EARLY], 'out of order');
      assertSame(status.current, false, 'not current');
      const error = await rejection(() => migrate({ url, dir }));
      assert(error instanceof MigrationError, 'a MigrationError');
      assert(error.file === undefined, 'integrity names no single file');
      assert(
        error.message.includes('integrity check failed'),
        error.message,
      );

      write(USERS, 'CREATE TABLE users (id int PRIMARY KEY);\n');
      const result = await migrate({ url, dir, allowOutOfOrder: true });
      assertSame(
        result.applied.map((file) => file.name),
        [EARLY],
        'allowOutOfOrder applies it',
      );
    });

    await t.step('a missing file is reported, not refused', async () => {
      rmSync(join(dir, EARLY));
      const lines: string[] = [];
      const result = await migrate({ url, dir, log: (l) => lines.push(l) });
      assertSame(result.missing, [EARLY], 'missing');
      assert(
        lines.some((line) => line.includes(`missing: ${EARLY}`)),
        lines.join(' | '),
      );
      const status = await migrationStatus({ url, dir });
      assertSame(
        status.missing.map((entry) => entry.name),
        [EARLY],
        'status lists it',
      );
      assert(status.missing[0].appliedAt instanceof Date, 'with its date');
      assertSame(status.current, true, 'a missing file does not block');
    });

    await t.step('a renamed file is re-recorded (B293)', async () => {
      const LATE = '20260101000900_early.sql';
      write(LATE, 'CREATE TABLE early (id int);\n');
      const status = await migrationStatus({ url, dir });
      assertSame(status.renamed, [{ from: EARLY, to: LATE }], 'status');
      assertSame(status.missing, [], 'not missing');
      assertSame(status.current, false, 'a rename to record blocks');
      const result = await migrate({ url, dir });
      assertSame(result.renamed, [{ from: EARLY, to: LATE }], 'recorded');
      assertSame(result.applied, [], 'nothing ran');
      assertSame((await migrationStatus({ url, dir })).current, true, 'done');
      rmSync(join(dir, LATE));
    });

    await t.step('a custom ledger table keeps its own ledger', async () => {
      const other = join(makeProjectDir(), 'other');
      mkdirSync(other);
      writeFileSync(join(other, USERS), 'CREATE TABLE audit (id int);\n');
      const result = await migrate({ url, dir: other, table: 'schema_log' });
      assertSame(
        result.applied.map((file) => file.name),
        [USERS],
        'the default ledger already holds this name; this one does not',
      );
      assert((await tables(url)).includes('schema_log'), 'its own table');
      const status = await migrationStatus({
        url,
        dir: other,
        table: 'schema_log',
      });
      assertSame(status.applied.length, 1, 'read back from it');
    });

    await t.step('defaults: ./migrations and cosmo_migrations', async () => {
      const project = makeProjectDir();
      mkdirSync(join(project, 'migrations'));
      writeFileSync(
        join(project, 'migrations', USERS),
        'CREATE TABLE users (id int PRIMARY KEY);\n',
      );
      const cwd = process.cwd();
      process.chdir(project);
      try {
        const status = await migrationStatus({ url });
        assertSame(
          status.applied.map((entry) => entry.name),
          [USERS],
          'the default ledger, read through the default directory',
        );
        assertSame(
          status.missing.length,
          2,
          'the other two files are not here',
        );
      } finally {
        process.chdir(cwd);
      }
    });
  });
});
