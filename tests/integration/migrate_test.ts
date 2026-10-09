// `cosmo migrate` e2e (specs/migrations.md): apply with per-file rollback,
// the no-transaction opt-out and its partial-failure contract, the ledger's
// integrity states (modified / out-of-order / missing) and their overrides,
// `status` exit codes, `new`, `baseline` (+ `--force`), the race guard
// through a second connection, the pull hand-off (and `--no-pull`), the
// ledger's exclusion from `pull`, and the config surface.
import { test } from '../runtime.ts';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import {
  assert,
  assertContains,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';
import { checksum } from '../../src/cli/migrate/split.ts';
import {
  applyMigrations,
  localUrl,
  LOCK_ATTEMPTS,
  migrateNew,
  MigrationError,
} from '../../src/cli/migrate/mod.ts';
import { resolveLedger } from '../../src/cli/migrate/ledger.ts';
import { assertSame } from './asserts.ts';

const LEDGER = 'cosmo_migrations';

async function ledgerNames(url: string): Promise<string[]> {
  const sql = postgres(url, { prepare: false });
  try {
    const rows = await sql.unsafe(`SELECT name FROM ${LEDGER} ORDER BY name`);
    return rows.map((row) => row.name as string);
  } finally {
    await sql.end();
  }
}

async function tableExists(url: string, table: string): Promise<boolean> {
  const sql = postgres(url, { prepare: false });
  try {
    const rows = await sql.unsafe(`SELECT to_regclass('${table}') AS r`);
    return rows[0].r !== null;
  } finally {
    await sql.end();
  }
}

test('cosmo migrate: apply, integrity, status, no-transaction, race guard', async (t) => {
  await withDatabase('migrate', undefined, async (url) => {
    const dir = makeProjectDir();
    const migrations = join(dir, 'migrations');
    const base = ['migrate', '--url', url, '--dir', migrations];
    const write = (name: string, text: string): void =>
      writeFileSync(join(migrations, name), text);
    const USERS = '20260101000000_users.sql';
    const SEED = '20260101000100_seed.sql';
    const POSTS = '20260101000200_posts.sql';
    const EARLY = '20260101000050_early.sql';
    const INDEX = '20260101000300_index.sql';

    await t.step(
      'missing directory is an error that names `migrate new`',
      async () => {
        const result = await runCli([...base, '--no-pull']);
        assert(result.code === 4, `expected exit 4, got ${result.code}`);
        assertContains(result.err, `no migrations directory at ${migrations}`);
        assertContains(result.err, 'cosmo migrate new <name>');
      },
    );

    await t.step(
      'new: scaffolds a timestamped file, validates the slug',
      async () => {
        const result = await runCli([...base, 'new', 'users']);
        assert(result.code === 0, `new failed: ${result.err}`);
        const created = readdirSync(migrations);
        assert(created.length === 1, `one file, got ${created.join(',')}`);
        assert(
          /^\d{14}_users\.sql$/.test(created[0]),
          `timestamped name, got ${created[0]}`,
        );
        assertContains(
          result.out,
          `cosmo migrate new: ${join(migrations, created[0])}`,
        );
        const text = readFileSync(join(migrations, created[0]), 'utf8');
        assertContains(text, `-- ${created[0]}`);
        assertContains(text, '-- cosmo: no-transaction');
        rmSync(join(migrations, created[0]));

        // A name the command line got wrong is a usage error (B418).
        for (const name of ['Add-Users', '', '../x', 'a/b', 'add users']) {
          const bad = await runCli([...base, 'new', name]);
          assert(bad.code === 2, `bad slug rejected: '${name}'`);
          assertContains(bad.err, `'${name}' is not a valid name`);
        }
        // Past the file system's name limit it was a raw ENAMETOOLONG.
        const long = await runCli([...base, 'new', 'a'.repeat(300)]);
        assert(long.code === 2, `a long name: ${long.err}`);
        assertContains(
          long.err,
          'cosmo migrate new: the name is 300 characters — at most 200',
        );
        const longest = await runCli([...base, 'new', 'a'.repeat(200)]);
        assert(longest.code === 0, `the longest name: ${longest.err}`);
        for (const file of readdirSync(migrations)) {
          if (file.includes('a'.repeat(200))) rmSync(join(migrations, file));
        }
        const nameless = await runCli([...base, 'new']);
        assert(nameless.code === 2, 'name required');
        assertContains(nameless.err, 'a name is required');

        // The same second twice: the clock is injectable for this one.
        const now = new Date('2026-02-03T04:05:06Z');
        migrateNew({ dir: migrations, name: 'twice', now, log: () => {} });
        assert(
          existsSync(join(migrations, '20260203040506_twice.sql')),
          'UTC stamp',
        );
        let refused = '';
        try {
          migrateNew({ dir: migrations, name: 'twice', now, log: () => {} });
        } catch (error) {
          refused = (error as Error).message;
        }
        assertContains(refused, 'already exists');
        rmSync(join(migrations, '20260203040506_twice.sql'));
      },
    );

    await t.step(
      'empty directory: nothing to apply, ledger created',
      async () => {
        const result = await runCli([...base, '--no-pull']);
        assert(result.code === 0, `expected exit 0: ${result.err}`);
        assertContains(result.out, 'cosmo migrate: nothing to apply');
        assert(await tableExists(url, LEDGER), 'ledger exists');
      },
    );

    await t.step(
      'invalid files are all reported before any connection',
      async () => {
        write('notes.sql', 'select 1;');
        write('20260101000000_Bad-Name.sql', 'select 1;');
        write('20260101000001_unterminated.sql', "select 'open");
        write(
          '20260101000002_late_directive.sql',
          'select 1;\n-- cosmo: no-transaction\n',
        );
        write('20260101000003_copy.sql', 'copy t from stdin;');
        write(
          '20260101000004_begin.sql',
          'begin;\ncreate table x (id int);\ncommit;',
        );
        write('20260101000005_empty.sql', '-- nothing here\n');
        write('20260101000006_unknown.sql', '-- cosmo: turbo\nselect 1;');
        // An unreachable URL in place of the real one — `--url` given twice
        // is refused, so it is not `base` with a second one on the end.
        const result = await runCli([
          'migrate',
          '--dir',
          migrations,
          '--no-pull',
          '--url',
          'postgres://nobody@127.0.0.1:1/none',
        ]);
        assert(result.code === 4, 'invalid files exit 4');
        assertContains(result.err, `invalid migration files in ${migrations}`);
        assertContains(
          result.err,
          'notes.sql: file name must be <YYYYMMDDHHMMSS>_<slug>.sql',
        );
        assertContains(
          result.err,
          '20260101000000_Bad-Name.sql: file name must be',
        );
        assertContains(
          result.err,
          '20260101000001_unterminated.sql (line 1): unterminated string literal',
        );
        assertContains(
          result.err,
          '20260101000002_late_directive.sql (line 2): directives must appear',
        );
        assertContains(
          result.err,
          '20260101000003_copy.sql (line 1): COPY … FROM STDIN is not supported',
        );
        assertContains(
          result.err,
          '20260101000004_begin.sql (line 1): cosmo owns the transaction',
        );
        assertContains(
          result.err,
          '20260101000004_begin.sql (line 3): cosmo owns the transaction',
        );
        assertContains(result.err, '20260101000005_empty.sql: no statements');
        assertContains(
          result.err,
          '20260101000006_unknown.sql (line 1): unknown directive `-- cosmo: turbo`',
        );
        // status validates too
        const status = await runCli([...base, 'status']);
        assert(status.code === 4, 'status exits 4 on invalid files');
        assertContains(status.err, 'invalid migration files');
        for (const name of readdirSync(migrations)) {
          rmSync(join(migrations, name));
        }
        mkdirSync(join(migrations, 'notes'), { recursive: true }); // directories are ignored
        writeFileSync(join(migrations, 'README.md'), 'not sql'); // so are other files
      },
    );

    await t.step(
      'apply: two files, quoting forms, ledger rows, status',
      async () => {
        write(
          USERS,
          `-- users
CREATE TABLE users (id serial PRIMARY KEY, name text NOT NULL);
`,
        );
        write(
          SEED,
          `INSERT INTO users (name) VALUES ('semi;colon'), ('it''s');
CREATE FUNCTION user_count() RETURNS bigint AS $$ SELECT count(*) FROM users; $$ LANGUAGE sql;
/* a; block */ INSERT INTO users (name) VALUES (E'esc\\'aped;');`,
        );
        const result = await runCli([...base, '--no-pull']);
        assert(result.code === 0, `apply failed: ${result.err}`);
        assertContains(result.out, `applied ${USERS} (1 statements,`);
        assertContains(result.out, `applied ${SEED} (3 statements,`);
        assertContains(result.out, 'cosmo migrate: 2 applied');
        assert(
          JSON.stringify(await ledgerNames(url)) ===
            JSON.stringify([USERS, SEED]),
          'ledger has both rows',
        );
        const sql = postgres(url, { prepare: false });
        try {
          const [{ n }] = await sql.unsafe('SELECT user_count() AS n');
          assert(Number(n) === 3, `three users seeded, got ${n}`);
        } finally {
          await sql.end();
        }
        const status = await runCli([...base, 'status']);
        assert(status.code === 0, `status clean: ${status.err}`);
        assertContains(status.out, `applied       ${USERS}  20`);
        assertContains(
          status.out,
          'cosmo migrate status: 2 applied, 0 pending, 0 modified, 0 out-of-order, 0 missing',
        );

        const again = await runCli([...base, '--no-pull']);
        assert(again.code === 0, 'idempotent');
        assertContains(again.out, 'nothing to apply');
      },
    );

    await t.step(
      'dry run lists the plan and applies nothing; status goes red',
      async () => {
        write(
          POSTS,
          `CREATE TABLE posts (id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users (id));
INSERT INTO posts (user_id) VALUES ('not a number');`,
        );
        const dry = await runCli([...base, '--dry-run', '--no-pull']);
        assert(dry.code === 0, `dry run: ${dry.err}`);
        assertContains(
          dry.out,
          `would apply ${POSTS} (2 statements, one transaction)`,
        );
        assertContains(dry.out, 'cosmo migrate --dry-run: 1 pending');
        assert(!(await tableExists(url, 'posts')), 'nothing applied');
        const status = await runCli([...base, 'status']);
        assert(status.code === 1, 'pending ⇒ exit 1');
        assertContains(status.out, `pending       ${POSTS}`);
      },
    );

    await t.step(
      'a failing statement rolls the file back and names itself',
      async () => {
        const result = await runCli([...base, '--no-pull']);
        assert(result.code === 4, 'failure exits 4');
        assertContains(
          result.err,
          `cosmo migrate: ${POSTS} statement 2 (line 2): `,
        );
        assertContains(result.err, 'invalid input syntax for type integer');
        assertContains(
          result.err,
          "  INSERT INTO posts (user_id) VALUES ('not a number')",
        );
        assertContains(result.err, 'rolled back; the file stays pending');
        assert(
          !(await tableExists(url, 'posts')),
          'DDL rolled back with the file',
        );
        assert((await ledgerNames(url)).length === 2, 'no ledger row');
        write(
          POSTS,
          `CREATE TABLE posts (id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users (id));
INSERT INTO posts (user_id) SELECT id FROM users;`,
        );
        const fixed = await runCli([...base, '--no-pull']);
        assert(fixed.code === 0, `fixed apply: ${fixed.err}`);
        assertContains(fixed.out, `applied ${POSTS}`);
      },
    );

    await t.step('modified applied file: error, status, --repair', async () => {
      write(
        SEED,
        readFileSync(join(migrations, SEED), 'utf8') +
          '\n-- touched after apply\n',
      );
      const result = await runCli([...base, '--no-pull']);
      assert(result.code === 4, 'modified ⇒ exit 4');
      assertContains(result.err, 'cosmo migrate: integrity check failed:');
      assertContains(result.err, `${SEED} was modified after it was applied`);
      const status = await runCli([...base, 'status']);
      assert(status.code === 1, 'status red on modified');
      assertContains(status.out, `modified      ${SEED}  20`);
      assertContains(status.out, '(checksum differs from the ledger)');
      const repair = await runCli([...base, '--repair', '--no-pull']);
      assert(repair.code === 0, `repair: ${repair.err}`);
      assertContains(repair.out, `repaired ${SEED}`);
      assertContains(
        repair.out,
        'cosmo migrate --repair: 1 checksum(s) re-recorded',
      );
      const clean = await runCli([...base, 'status']);
      assert(clean.code === 0, 'clean after repair');
      const nothing = await runCli([...base, '--repair', '--no-pull']);
      assert(nothing.code === 0, 'repair with nothing modified');
      assertContains(nothing.out, 'cosmo migrate --repair: no modified files');
    });

    await t.step(
      'a BOM gained after apply, or a pre-B348 ledger row hashed over one, is not a modification (B348)',
      async () => {
        const text = readFileSync(join(migrations, SEED), 'utf8');
        write(SEED, `\ufeff${text}`);
        const gained = await runCli([...base, 'status']);
        assert(gained.code === 0, `a BOM is no modification: ${gained.out}`);
        // A row an older cosmo recorded while the file had its BOM.
        const sql = postgres(url, { prepare: false });
        try {
          const legacy = createHash('sha256').update(`\ufeff${text}`).digest(
            'hex',
          );
          await sql.unsafe(
            `UPDATE ${LEDGER} SET checksum = $1 WHERE name = $2`,
            [legacy, SEED],
          );
          const status = await runCli([...base, 'status']);
          assert(status.code === 0, `the legacy row matches: ${status.out}`);
          const applied = await runCli([...base, '--no-pull']);
          assert(applied.code === 0, `migrate: ${applied.err}`);
          assert(!applied.out.includes(SEED), 'nothing said about it');
          const [row] = await sql.unsafe(
            `SELECT checksum FROM ${LEDGER} WHERE name = $1`,
            [SEED],
          );
          // Left as written (B356): an older cosmo on the same database
          // reads its own hash back, never a modification.
          assertSame(row.checksum, legacy, 'the row survives byte for byte');
        } finally {
          await sql.end();
        }
        write(SEED, text);
        const lost = await runCli([...base, 'status']);
        assert(lost.code === 0, `nor is losing it: ${lost.out}`);
        const sql2 = postgres(url, { prepare: false });
        try {
          await sql2.unsafe(
            `UPDATE ${LEDGER} SET checksum = $1 WHERE name = $2`,
            [createHash('sha256').update(text).digest('hex'), SEED],
          );
        } finally {
          await sql2.end();
        }
      },
    );

    await t.step(
      'out-of-order pending file: error, status, --allow-out-of-order',
      async () => {
        write(EARLY, 'CREATE TABLE early (id int);');
        const result = await runCli([...base, '--no-pull']);
        assert(result.code === 4, 'out of order ⇒ exit 4');
        assertContains(
          result.err,
          `${EARLY} is pending but sorts before an applied migration`,
        );
        const status = await runCli([...base, 'status']);
        assert(status.code === 1, 'status red');
        assertContains(
          status.out,
          `out-of-order  ${EARLY}  (sorts before an applied migration)`,
        );
        const dry = await runCli([
          ...base,
          '--dry-run',
          '--allow-out-of-order',
          '--no-pull',
        ]);
        assert(dry.code === 0, `dry run allows: ${dry.err}`);
        assertContains(dry.out, `would apply ${EARLY}`);
        const allowed = await runCli([
          ...base,
          '--allow-out-of-order',
          '--no-pull',
        ]);
        assert(allowed.code === 0, `allowed: ${allowed.err}`);
        assertContains(allowed.out, `applied ${EARLY}`);
        assert(await tableExists(url, 'early'), 'applied');
      },
    );

    await t.step(
      'missing applied file: warning on migrate, listed by status, exit 0',
      async () => {
        rmSync(join(migrations, EARLY));
        const result = await runCli([...base, '--no-pull']);
        assert(result.code === 0, `missing is not fatal: ${result.err}`);
        assertContains(
          result.err,
          `cosmo migrate: missing: ${EARLY} is in the ledger but not in ${migrations}`,
        );
        assertContains(result.out, 'nothing to apply');
        const status = await runCli([...base, 'status']);
        assert(status.code === 0, 'missing alone exits 0');
        assertContains(status.out, `missing       ${EARLY}  20`);
        assertContains(status.out, `(in the ledger, not in ${migrations})`);
        assertContains(
          status.out,
          '3 applied, 0 pending, 0 modified, 0 out-of-order, 1 missing',
        );
      },
    );

    await t.step(
      'no-transaction: concurrent index, partial failure contract',
      async () => {
        write(
          INDEX,
          `-- an index the app can't wait for
-- cosmo: no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS posts_user_idx ON posts (user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS users_name_idx ON users (name);
`,
        );
        const dry = await runCli([...base, '--dry-run', '--no-pull']);
        assertContains(
          dry.out,
          `would apply ${INDEX} (2 statements, no-transaction)`,
        );
        const result = await runCli([...base, '--no-pull']);
        assert(result.code === 0, `no-tx apply: ${result.err}`);
        assertContains(result.out, `applied ${INDEX} (2 statements,`);
        const sql = postgres(url, { prepare: false });
        try {
          const rows = await sql.unsafe(
            `SELECT indexname FROM pg_indexes WHERE indexname IN ('posts_user_idx', 'users_name_idx')`,
          );
          assert(rows.length === 2, 'both indexes exist');
        } finally {
          await sql.end();
        }

        // Statement 2 of 3 fails: statement 1 stays applied, no ledger row.
        const PARTIAL = '20260101000400_partial.sql';
        write(
          PARTIAL,
          `-- cosmo: no-transaction
CREATE TABLE IF NOT EXISTS nt_partial (id int);
INSERT INTO nt_partial VALUES ('x');
CREATE TABLE nt_never (id int);`,
        );
        const partial = await runCli([...base, '--no-pull']);
        assert(partial.code === 4, 'partial failure exits 4');
        assertContains(partial.err, `${PARTIAL} statement 2 (line 3): `);
        assertContains(
          partial.err,
          'no-transaction file: statements 1–1 stayed applied and the file stays pending',
        );
        assert(await tableExists(url, 'nt_partial'), 'statement 1 stayed');
        assert(!(await tableExists(url, 'nt_never')), 'statement 3 never ran');
        assert(!(await ledgerNames(url)).includes(PARTIAL), 'no ledger row');
        // First statement fails: nothing applied at all.
        write(
          PARTIAL,
          `-- cosmo: no-transaction
INSERT INTO nt_partial VALUES ('x');`,
        );
        const first = await runCli([...base, '--no-pull']);
        assert(first.code === 4, 'first-statement failure exits 4');
        assertContains(
          first.err,
          'no-transaction file: nothing recorded; the file stays pending',
        );
        // Transaction control is the author's in a no-transaction file.
        write(
          PARTIAL,
          `-- cosmo: no-transaction
BEGIN;
INSERT INTO nt_partial VALUES (1);
COMMIT;`,
        );
        const own = await runCli([...base, '--no-pull']);
        assert(own.code === 0, `author-managed transaction: ${own.err}`);
        assertContains(own.out, `applied ${PARTIAL} (3 statements,`);

        // B406: a file that leaves its transaction open is not applied — the
        // ledger row would have joined it and rolled back with it — and the
        // transactional file after it never runs inside that transaction.
        const OPEN = '20260101000410_open.sql';
        const AFTER = '20260101000420_after.sql';
        write(
          OPEN,
          `-- cosmo: no-transaction
CREATE TABLE IF NOT EXISTS nt_before (id int);
BEGIN;
CREATE TABLE IF NOT EXISTS nt_open (id int);`,
        );
        write(AFTER, 'CREATE TABLE tx_after (id int);');
        const open = await runCli([...base, '--no-pull']);
        assert(open.code === 4, `an open transaction fails: ${open.out}`);
        assertContains(
          open.err,
          `${OPEN} left a transaction open: statements 2–3 rolled back with it, statements 1–1 stayed applied; nothing recorded, the file stays pending — end the transaction it opens with COMMIT`,
        );
        assert(await tableExists(url, 'nt_before'), 'statement 1 stayed');
        assert(!(await tableExists(url, 'nt_open')), 'statement 3 rolled back');
        assert(
          !(await tableExists(url, 'tx_after')),
          'the next file never ran',
        );
        const names = await ledgerNames(url);
        assert(
          !names.includes(OPEN) && !names.includes(AFTER),
          `no ledger rows: ${names}`,
        );
        write(
          OPEN,
          `-- cosmo: no-transaction
CREATE TABLE IF NOT EXISTS nt_before (id int);
BEGIN;
CREATE TABLE IF NOT EXISTS nt_open (id int);
COMMIT;`,
        );
        const closed = await runCli([...base, '--no-pull']);
        assert(closed.code === 0, `closed: ${closed.err}`);
        assert(
          (await ledgerNames(url)).includes(AFTER) &&
            await tableExists(url, 'tx_after'),
          'both recorded once the file commits',
        );
        // A failure inside the file's own transaction took that
        // transaction's statements with it: the message says which stayed.
        const INSIDE = '20260101000430_inside.sql';
        write(
          INSIDE,
          `-- cosmo: no-transaction
CREATE TABLE IF NOT EXISTS nt_kept (id int);
BEGIN;
CREATE TABLE nt_gone (id int);
SELECT 1/0;
COMMIT;`,
        );
        const inside = await runCli([...base, '--no-pull']);
        assert(inside.code === 4, 'a failure inside exits 4');
        assertContains(inside.err, `${INSIDE} statement 4 (line 5): `);
        assertContains(
          inside.err,
          'no-transaction file: it failed inside the transaction it opened: statements 2–3 rolled back with it, statements 1–1 stayed applied; the file stays pending',
        );
        assert(await tableExists(url, 'nt_kept'), 'statement 1 stayed');
        assert(!(await tableExists(url, 'nt_gone')), 'statement 3 rolled back');
        // Opened first and failed at once: nothing before it, one lost.
        write(
          INSIDE,
          `-- cosmo: no-transaction
BEGIN;
SELECT 1/0;`,
        );
        const opening = await runCli([...base, '--no-pull']);
        assertContains(
          opening.err,
          'it failed inside the transaction it opened: statement 1 rolled back with it, nothing before it stayed applied; the file stays pending',
        );
        write(
          INSIDE,
          `-- cosmo: no-transaction
CREATE TABLE IF NOT EXISTS nt_kept (id int);
BEGIN;
CREATE TABLE nt_gone (id int);
COMMIT;`,
        );
        const fixed = await runCli([...base, '--no-pull']);
        assert(fixed.code === 0, `fixed: ${fixed.err}`);
      },
    );

    await t.step(
      'race guard: the ledger PK makes the second runner fail loudly',
      async () => {
        const RACE = '20260101000500_race.sql';
        const RACE_NT = '20260101000600_race_nt.sql';
        const raceSql = 'CREATE TABLE race (id int);';
        write(RACE, raceSql);
        // Another "runner" holds an uncommitted ledger row for the same file;
        // our insert waits on it and fails with 23505 once it commits.
        const holder = postgres(url, { prepare: false, max: 1 });
        // Commit only once the runner waits on the held row: a fixed pause
        // lets a slow runner read the ledger after the commit, find the
        // file applied, and exit 0 (B151). Asked on a connection of its
        // own — inside the holder's transaction the view is a snapshot.
        const watcher = postgres(url, { prepare: false, max: 1 });
        const untilWaiting = async () => {
          for (let tries = 0;; tries++) {
            const [{ waiting }] = await watcher.unsafe(
              `SELECT count(*)::int AS waiting FROM pg_stat_activity
               WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            );
            if (waiting > 0) return;
            assert(tries < 1000, 'the runner never waited on the ledger row');
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        try {
          await holder.unsafe('BEGIN');
          await holder.unsafe(
            `INSERT INTO ${LEDGER} (name, checksum, duration_ms) VALUES ($1, $2, 0)`,
            [RACE, checksum(raceSql)],
          );
          const running = runCli([...base, '--no-pull']);
          await untilWaiting();
          await holder.unsafe('COMMIT');
          const result = await running;
          assert(result.code === 4, 'loser exits 4');
          assertContains(
            result.err,
            `cosmo migrate: another runner applied ${RACE}; re-run to continue`,
          );
          assert(
            !result.err.includes('ran twice'),
            'transactional: nothing ran twice',
          );
          // The loser's DDL rolled back with its transaction; the winner's row
          // stands and the file now reads as applied.
          const status = await runCli([...base, 'status']);
          assert(status.code === 0, `status after race: ${status.out}`);
          assertContains(status.out, `applied       ${RACE}`);

          const raceNt =
            `-- cosmo: no-transaction\nCREATE TABLE IF NOT EXISTS race_nt (id int);`;
          write(RACE_NT, raceNt);
          await holder.unsafe('BEGIN');
          await holder.unsafe(
            `INSERT INTO ${LEDGER} (name, checksum, duration_ms) VALUES ($1, $2, 0)`,
            [RACE_NT, checksum(raceNt)],
          );
          const runningNt = runCli([...base, '--no-pull']);
          await untilWaiting();
          await holder.unsafe('COMMIT');
          const lost = await runningNt;
          assert(lost.code === 4, 'no-tx loser exits 4');
          assertContains(
            lost.err,
            `another runner applied ${RACE_NT}; re-run to continue (a no-transaction file: its statements ran twice)`,
          );
        } finally {
          await holder.end();
          await watcher.end();
        }
      },
    );

    await t.step('unknown subcommand', async () => {
      const result = await runCli([...base, 'rollback']);
      assert(result.code === 2, 'unknown subcommand exits 2');
      assertContains(
        result.err,
        "unknown subcommand 'rollback' (status, new, baseline, reset)",
      );
    });

    rmSync(dir, { recursive: true, force: true });
  });
});

test('cosmo migrate: racing ledger create, session state a file sets, splitter bodies', async (t) => {
  await withDatabase('migrate_session', undefined, async (url) => {
    const dir = makeProjectDir();
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations, { recursive: true });
    const base = ['migrate', '--url', url, '--dir', migrations, '--no-pull'];
    const write = (name: string, text: string): void =>
      writeFileSync(join(migrations, name), text);
    const admin = postgres(url, { prepare: false, max: 2, onnotice: () => {} });
    // Roles are cluster-wide: a name of this file's own, dropped below.
    const ROLE = 'cosmo_e2e_b124_limited';
    try {
      await t.step(
        'B131: a runner that loses the ledger create race continues',
        async () => {
          write('20260201000000_first.sql', 'CREATE TABLE first_t (id int);');
          // Another runner is creating the ledger, uncommitted: ours waits on
          // the catalog, then loses with a 23505 once that commits.
          const holder = await admin.reserve();
          try {
            await holder.unsafe('BEGIN');
            await holder.unsafe(`CREATE TABLE ${LEDGER} (
              name text PRIMARY KEY, checksum text NOT NULL,
              applied_at timestamptz NOT NULL DEFAULT now(),
              duration_ms integer NOT NULL)`);
            const running = runCli(base);
            // Deterministic: commit only once our create waits on the lock.
            for (let tries = 0;; tries++) {
              const [{ waiting }] = await admin.unsafe(
                `SELECT count(*)::int AS waiting FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'`,
              );
              if (waiting > 0) break;
              assert(tries < 1000, 'the runner never waited on the ledger');
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await holder.unsafe('COMMIT');
            const result = await running;
            assert(
              result.code === 0,
              `the loser carried on: ${result.err}${result.out}`,
            );
            assertContains(result.out, 'applied 20260201000000_first.sql');
          } finally {
            holder.release();
          }
        },
      );

      await t.step(
        'the ledger resolves to the current schema, bare when there is none',
        async () => {
          // One connection, so the SET holds for the call after it.
          const bare = postgres(url, { prepare: false, max: 1 });
          try {
            await bare.unsafe("SET search_path = ''");
            assert(
              (await resolveLedger(bare, LEDGER)) === `"${LEDGER}"`,
              'no current schema: the bare name',
            );
            assert(
              (await resolveLedger(admin, LEDGER)) === `"public"."${LEDGER}"`,
              'qualified by the current schema',
            );
          } finally {
            await bare.end();
          }
        },
      );

      await t.step(
        'a ledger create failing for another reason is the driver error',
        async () => {
          await withDatabase(
            'migrate_ledger_type',
            undefined,
            async (other) => {
              const sql = postgres(other, {
                prepare: false,
                onnotice: () => {},
              });
              try {
                // A domain of the ledger's name: IF NOT EXISTS checks
                // relations, and the table's row type then collides with it.
                await sql.unsafe(`CREATE DOMAIN ${LEDGER} AS int`);
              } finally {
                await sql.end();
              }
              const result = await runCli([
                'migrate',
                '--url',
                other,
                '--dir',
                migrations,
                '--no-pull',
              ]);
              assert(result.code === 4, 'the create failed');
              assertContains(result.err, 'already exists');
            },
          );
        },
      );

      await t.step(
        'B124: a pg_dump-shaped file empties search_path and still records',
        async () => {
          write(
            '20260201000100_dump.sql',
            "SELECT pg_catalog.set_config('search_path', '', false);\n" +
              'CREATE TABLE public.dumped (id integer);\n',
          );
          const result = await runCli(base);
          assert(result.code === 0, `dump applied: ${result.err}`);
          assert(
            (await ledgerNames(url)).includes('20260201000100_dump.sql'),
            'recorded in the ledger',
          );
        },
      );

      await t.step(
        'B124: a file that sets a less privileged role still records',
        async () => {
          await admin.unsafe(
            `DO $$ BEGIN CREATE ROLE ${ROLE}; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
          );
          await admin.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${ROLE}`);
          write(
            '20260201000200_role.sql',
            `SET ROLE ${ROLE};\nCREATE TABLE limited_t (id int);\n`,
          );
          const result = await runCli(base);
          assert(result.code === 0, `role file applied: ${result.err}`);
          const [{ owner }] = await admin.unsafe(
            "SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'limited_t'",
          );
          assert(owner === ROLE, 'the file ran as its role');
        },
      );

      await t.step(
        "B124: a no-transaction file's SET never reaches the next file",
        async () => {
          write(
            '20260201000300_set.sql',
            "-- cosmo: no-transaction\nSET application_name = 'leaked';\n",
          );
          write(
            '20260201000400_after.sql',
            "CREATE TABLE leak_check AS SELECT current_setting('application_name') AS v;\n",
          );
          const result = await runCli(base);
          assert(result.code === 0, `applied: ${result.err}`);
          const [{ v }] = await admin.unsafe('SELECT v FROM leak_check');
          assert(v !== 'leaked', `the setting was reset, got ${v}`);
        },
      );

      await t.step(
        "B409: SET SESSION AUTHORIZATION is the file's, never the ledger's",
        async () => {
          // pg_dump --use-set-session-authorization writes ownership this
          // way; RESET ROLE does not undo it, and neither does RESET ALL.
          write(
            '20260201000410_auth.sql',
            `SET SESSION AUTHORIZATION ${ROLE};\nCREATE TABLE auth_t (id int);\n`,
          );
          write(
            '20260201000420_auth_nt.sql',
            `-- cosmo: no-transaction\nSET SESSION AUTHORIZATION ${ROLE};\nCREATE TABLE auth_nt (id int);\n`,
          );
          write(
            '20260201000430_auth_after.sql',
            'CREATE TABLE auth_after AS SELECT session_user::text AS who;\n',
          );
          const result = await runCli(base);
          assert(result.code === 0, `applied: ${result.err}`);
          const [{ me }] = await admin.unsafe('SELECT session_user AS me');
          const names = await ledgerNames(url);
          for (
            const name of [
              '20260201000410_auth.sql',
              '20260201000420_auth_nt.sql',
              '20260201000430_auth_after.sql',
            ]
          ) {
            assert(names.includes(name), `${name} recorded`);
          }
          const owners = await admin.unsafe(
            "SELECT tablename, tableowner FROM pg_tables WHERE tablename LIKE 'auth_%' ORDER BY tablename",
          );
          assertSame(
            owners.map((row) => `${row.tablename}:${row.tableowner}`).join(),
            `auth_after:${me},auth_nt:${ROLE},auth_t:${ROLE}`,
            'each file owns what it wrote',
          );
          const [{ who }] = await admin.unsafe('SELECT who FROM auth_after');
          assertSame(who, me, 'the next file runs as the session user');
        },
      );

      await t.step(
        'B125: a multi-action rule and a BEGIN ATOMIC body apply whole',
        async () => {
          const [{ version }] = await admin.unsafe(
            "SELECT current_setting('server_version_num')::int AS version",
          );
          write(
            '20260201000500_bodies.sql',
            'CREATE TABLE ra (id int);\nCREATE TABLE rb (id int);\nCREATE TABLE rc (id int);\n' +
              'CREATE RULE r AS ON INSERT TO ra DO ALSO (\n' +
              '  INSERT INTO rb VALUES (new.id);\n  INSERT INTO rc VALUES (new.id)\n);\n' +
              // SQL-standard bodies arrived in Postgres 14; the floor is 13.
              (version >= 140000
                ? 'CREATE FUNCTION one() RETURNS int LANGUAGE sql\nBEGIN ATOMIC\n' +
                  '  SELECT CASE WHEN true THEN 1 ELSE 2 END;\nEND;\n'
                : ''),
          );
          const result = await runCli(base);
          assert(result.code === 0, `bodies applied: ${result.err}`);
          await admin.unsafe('INSERT INTO ra VALUES (7)');
          const [{ rb }] = await admin.unsafe(
            'SELECT count(*)::int AS rb FROM rb',
          );
          const [{ rc }] = await admin.unsafe(
            'SELECT count(*)::int AS rc FROM rc',
          );
          assert(rb === 1 && rc === 1, 'both rule actions ran');
          if (version >= 140000) {
            const [{ one }] = await admin.unsafe('SELECT one() AS one');
            assert(one === 1, 'the function body is whole');
          }
        },
      );
    } finally {
      await admin.unsafe(
        `DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
           DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE};
         END IF; END $$`,
      );
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('cosmo migrate: baseline, status before the ledger, config surface, pull hand-off', async (t) => {
  await withDatabase('migrate_project', undefined, async (url) => {
    const dir = makeProjectDir();
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations);
    // The entry file lives in `src/`; the relative import must resolve from
    // there.
    const importSource = importSourceFor(join(dir, 'src'));
    const write = (name: string, text: string): void =>
      writeFileSync(join(migrations, name), text);
    const A = '20260301000000_authors.sql';
    const B = '20260301000100_books.sql';
    write(
      A,
      'CREATE TABLE authors (id serial PRIMARY KEY, name text NOT NULL);',
    );
    write(
      B,
      'CREATE TABLE books (id serial PRIMARY KEY, author_id int NOT NULL REFERENCES authors (id), title text NOT NULL);',
    );
    const config = {
      url: 'env:DATABASE_URL',
      models: { base: 'src/models.base.ts', entry: 'src/models.ts' },
      metadata: 'src/cosmo.metadata.ts',
      classes: 'src/models.classes.ts',
      import: importSource,
      migrations: { dir: 'migrations', table: 'schema_history' },
    };
    const writeConfig = (value: unknown): void =>
      writeFileSync(join(dir, 'cosmo.json'), JSON.stringify(value));
    writeConfig(config);
    const env = { DATABASE_URL: url };
    const run = (args: string[]) =>
      runCli(['migrate', ...args], { cwd: dir, env });

    await t.step('config validation', async () => {
      for (
        const [bad, key] of [
          [{ ...config, migrations: [] }, 'migrations'],
          [{ ...config, migrations: { dir: 3 } }, 'migrations.dir'],
          [
            { ...config, migrations: { table: 'with space' } },
            'migrations.table',
          ],
          [{ ...config, migrations: { table: 7 } }, 'migrations.table'],
          [
            { ...config, migrations: { lockTimeout: -1 } },
            'migrations.lockTimeout',
          ],
          [
            { ...config, migrations: { lockTimeout: '5s' } },
            'migrations.lockTimeout',
          ],
          [
            { ...config, migrations: { statementTimeout: 1.5 } },
            'migrations.statementTimeout',
          ],
        ] as [unknown, string][]
      ) {
        writeConfig(bad);
        const result = await run(['status']);
        assert(result.code === 2, `${key}: exit 2`);
        assertContains(result.err, `invalid value for "${key}"`);
      }
      writeConfig(config);
    });

    await t.step(
      'status before the ledger exists: everything pending, read-only',
      async () => {
        // Without a `migrations` block the defaults apply: `migrations/`
        // beside cosmo.json and the `cosmo_migrations` table.
        writeConfig({ ...config, migrations: undefined });
        const defaults = await run(['status']);
        assert(defaults.code === 1, 'defaults: pending ⇒ exit 1');
        assertContains(defaults.out, `pending       ${A}`);
        writeConfig(config);
        const result = await run(['status']);
        assert(result.code === 1, 'pending ⇒ exit 1');
        assertContains(result.out, `pending       ${A}`);
        assertContains(result.out, `pending       ${B}`);
        assert(
          !(await tableExists(url, 'schema_history')),
          'status created nothing',
        );
      },
    );

    await t.step(
      'baseline: records without running; refuses a non-empty ledger; --force',
      async () => {
        // Pretend the schema is already there (the adoption scenario).
        const sql = postgres(url, { prepare: false });
        try {
          await sql.unsafe(readFileSync(join(migrations, A), 'utf8'));
          await sql.unsafe(readFileSync(join(migrations, B), 'utf8'));
        } finally {
          await sql.end();
        }
        const result = await run(['baseline']);
        assert(result.code === 0, `baseline: ${result.err}`);
        assertContains(result.out, `baselined ${A}`);
        assertContains(result.out, `baselined ${B}`);
        assertContains(result.out, 'cosmo migrate baseline: 2 recorded');
        const status = await run(['status']);
        assert(status.code === 0, `clean after baseline: ${status.out}`);
        assertContains(status.out, `applied       ${A}`);

        const refused = await run(['baseline']);
        assert(refused.code === 4, 'non-empty ledger refused');
        assertContains(
          refused.err,
          'the ledger already has 2 row(s); `--force` baselines only the files it lacks',
        );

        const C = '20260301000200_reviews.sql';
        write(C, 'CREATE TABLE reviews (id serial PRIMARY KEY);');
        const forced = await run(['baseline', '--force']);
        assert(forced.code === 0, `forced: ${forced.err}`);
        assertContains(forced.out, `baselined ${C}`);
        assert(!forced.out.includes(`baselined ${A}`), 'only the pending one');
        assert(!(await tableExists(url, 'reviews')), 'baseline ran no SQL');
        const nothing = await run(['baseline', '--force']);
        assert(nothing.code === 0, 'nothing left');
        assertContains(
          nothing.out,
          'cosmo migrate baseline: nothing to baseline',
        );
        // The reviews table was never created; drop the file so the next apply
        // does not pretend it was.
        rmSync(join(migrations, C));
        const dropWarn = await run(['baseline', '--force']);
        assertContains(dropWarn.err, `cosmo migrate: missing: ${C}`);
        // And its row: a ledger ahead of the files holds back the pull
        // hand-off the steps below exercise (B294).
        const ledger = postgres(url, { prepare: false });
        try {
          await ledger.unsafe('DELETE FROM schema_history WHERE name = $1', [
            C,
          ]);
        } finally {
          await ledger.end();
        }
      },
    );

    await t.step(
      'a ledger table that exists with the wrong shape is a plain error',
      async () => {
        // `migrations.table` naming an unrelated existing table: the read
        // fails on its columns, not on `42P01`, and surfaces as-is.
        writeConfig({ ...config, migrations: { table: 'authors' } });
        const result = await run(['status']);
        assert(result.code === 4, 'wrong-shape ledger exits 4');
        assertContains(result.err, 'column "checksum" does not exist');
        writeConfig(config);
      },
    );

    await t.step(
      'apply hands off to pull (ledger excluded) and reports the artifact verdict',
      async () => {
        const D = '20260301000300_tags.sql';
        write(
          D,
          'CREATE TABLE tags (id serial PRIMARY KEY, label text NOT NULL UNIQUE);',
        );
        const result = await run([]);
        assert(result.code === 0, `apply + pull: ${result.err}\n${result.out}`);
        assertContains(result.out, `applied ${D}`);
        assertContains(result.out, 'cosmo pull: 3 models');
        const baseText = readFileSync(join(dir, 'src/models.base.ts'), 'utf8');
        assertContains(baseText, 'export interface TagsBase');
        assert(
          !baseText.includes('SchemaHistory'),
          'the ledger is not a model',
        );
        assert(existsSync(join(dir, 'src/models.ts')), 'scaffolded entry');
        // No artifact yet ⇒ one note naming the two steps, neither run
        // (B137); migrate still exits 0.
        assertContains(
          result.out,
          'cosmo.metadata.ts) — run `cosmo generate`, then `cosmo subscription-setup`',
        );
        assert(
          !result.out.includes('generate --check') &&
            !result.out.includes('subscription-setup did not run'),
          `no check and no reconcile without an artifact: ${result.out}`,
        );

        // A plain pull also excludes the ledger.
        const pull = await runCli(['pull'], { cwd: dir, env });
        assert(pull.code === 0, `pull: ${pull.err}`);
        const cache = readFileSync(
          join(dir, 'src/models.base.meta.json'),
          'utf8',
        );
        assert(!cache.includes('schema_history'), 'ledger not in the cache');
        const adHoc = await runCli([
          'pull',
          '--url',
          url,
          '--import',
          importSource,
        ], { cwd: dir });
        assert(adHoc.code === 0, 'ad-hoc pull');
        assert(
          !adHoc.out.includes('SchemaHistory'),
          'ad-hoc pull excludes the ledger too',
        );
      },
    );

    await t.step(
      'apply reconciles the publication when the project names one',
      async () => {
        // The artifact the reconcile reads, and a table-list publication
        // over authors, books and tags.
        const generated = await runCli(['generate'], { cwd: dir, env });
        assert(generated.code === 0, `generate: ${generated.err}`);
        writeConfig({ ...config, publication: 'cosmo' });
        const setup = await runCli(['subscription-setup'], { cwd: dir, env });
        assert(setup.code === 0, `subscription-setup: ${setup.err}`);
        const published = async () => {
          const sql = postgres(url, { prepare: false });
          try {
            const rows = await sql<{ name: string }[]>`
              select tablename as name from pg_publication_tables
              where pubname = 'cosmo' order by 1
            `;
            return rows.map((row) => row.name);
          } finally {
            await sql.end();
          }
        };
        assert(
          (await published()).includes('tags'),
          'tags is published before the migration',
        );
        // Rebuilding a table gives it a new OID, and publication membership
        // follows the OID: without the hand-off, tags would be gone from
        // the publication and every live query on it silent.
        const G = '20260301000350_tags_rebuilt.sql';
        write(
          G,
          'DROP TABLE tags; CREATE TABLE tags (id serial PRIMARY KEY, label text NOT NULL);',
        );
        const result = await run([]);
        assert(result.code === 0, `apply: ${result.err}\n${result.out}`);
        assertContains(result.out, `applied ${G}`);
        assertContains(
          result.out,
          'cosmo subscription-setup: public.tags → added',
        );
        assert(
          (await published()).includes('tags'),
          'tags is published again after the migration',
        );
        // A rename keeps the table published (membership follows the
        // OID), and the reconcile, still on the artifact from before it,
        // must not drop it as a table no model covers (B221).
        const G2 = '20260301000351_tags_renamed.sql';
        write(G2, 'ALTER TABLE tags RENAME TO tag_labels;');
        // `--no-pull`: the reconcile still runs, and the entry file is left
        // as the rest of the steps expect it.
        const renamed = await run(['--no-pull']);
        assert(renamed.code === 0, `rename: ${renamed.err}\n${renamed.out}`);
        assertContains(
          renamed.out,
          'cosmo subscription-setup: public.tags: skipped — not in the database (renamed or dropped?); run `cosmo subscription-setup` after `cosmo generate`',
        );
        assert(
          !renamed.out.includes('→ dropped'),
          `the reconcile dropped a table: ${renamed.out}`,
        );
        assert(
          (await published()).includes('tag_labels'),
          'the renamed table is still published',
        );
        const G3 = '20260301000352_tags_renamed_back.sql';
        write(G3, 'ALTER TABLE tag_labels RENAME TO tags;');
        const back = await run(['--no-pull']);
        assert(back.code === 0, `rename back: ${back.err}\n${back.out}`);
        assert((await published()).includes('tags'), 'and back');
        // A reconcile that cannot run is reported, and the exit code is
        // still the migration's.
        writeConfig({ ...config, publication: 'cosmo', metadata: undefined });
        const H = '20260301000360_reconcile_h.sql';
        write(H, 'CREATE TABLE reconcile_h (id int);');
        const reported = await run([]);
        assert(reported.code === 0, `apply without metadata: ${reported.err}`);
        assertContains(
          reported.out,
          'cosmo migrate: subscription-setup did not run: cosmo subscription-setup: no metadata artifact configured',
        );
        // No publication configured: nothing is reconciled.
        writeConfig(config);
        const I = '20260301000370_reconcile_i.sql';
        write(I, 'CREATE TABLE reconcile_i (id int);');
        const plain = await run([]);
        assert(plain.code === 0, `apply: ${plain.err}`);
        assert(
          !plain.out.includes('subscription-setup'),
          'no publication, no reconcile',
        );

        // A reconcile the *database* refuses reads the same way — the
        // migration still applied, and the exit code is still its own.
        // Publications are database-level objects, so the role that runs
        // migrations often cannot touch them at all; the error that
        // surfaces is the driver's, not one of ours.
        const role = postgres(url, { prepare: false, onnotice: () => {} });
        const roleUrl = new URL(url);
        roleUrl.username = 'cosmo_nopub';
        roleUrl.password = 'nopub';
        try {
          await role.unsafe(`DROP ROLE IF EXISTS cosmo_nopub`);
          await role.unsafe(
            `CREATE ROLE cosmo_nopub LOGIN PASSWORD 'nopub'`,
          );
          for (
            const grant of [
              'GRANT ALL ON SCHEMA public TO cosmo_nopub',
              'GRANT ALL ON ALL TABLES IN SCHEMA public TO cosmo_nopub',
              'GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO cosmo_nopub',
            ]
          ) await role.unsafe(grant);
          // A publication this role would have to create, and creating one
          // is a privilege on the database it was never granted.
          writeConfig({ ...config, publication: 'dba_owned' });
          const J = '20260301000380_reconcile_j.sql';
          write(J, 'CREATE TABLE reconcile_j (id int);');
          const denied = await runCli(['migrate'], {
            cwd: dir,
            env: { DATABASE_URL: roleUrl.href },
          });
          assert(denied.code === 0, `apply as role: ${denied.err}`);
          assertContains(denied.out, `applied ${J}`);
          assertContains(
            denied.out,
            'cosmo migrate: subscription-setup did not run:',
          );
          assertContains(denied.out, 'permission denied for database');
        } finally {
          // The role is cluster-wide; the scratch database is not. Drop
          // what it came to own here before dropping it, or the next run
          // of this file cannot recreate it.
          await role.unsafe(`REASSIGN OWNED BY cosmo_nopub TO CURRENT_USER`)
            .catch(() => {});
          await role.unsafe(`DROP OWNED BY cosmo_nopub`).catch(() => {});
          await role.unsafe(`DROP ROLE IF EXISTS cosmo_nopub`).catch(() => {});
          await role.end();
          writeConfig(config);
        }
      },
    );

    await t.step(
      'a current artifact reads current, publication and all (B84)',
      async () => {
        // The artifact records the configured publication (B48); the
        // hand-off's check must derive with it, or it calls this artifact
        // stale. A data-only migration leaves the schema — and so the
        // artifact — exactly as `generate` just wrote it.
        writeConfig({ ...config, publication: 'cosmo' });
        const generated = await runCli(['generate'], { cwd: dir, env });
        assert(generated.code === 0, `generate: ${generated.err}`);
        const K = '20260301000390_data_only.sql';
        write(K, `INSERT INTO tags (label) VALUES ('b84');`);
        const result = await run([]);
        assert(result.code === 0, `apply: ${result.err}\n${result.out}`);
        assertContains(result.out, `applied ${K}`);
        assertContains(result.out, 'cosmo.metadata.ts is current');
        writeConfig(config);
      },
    );

    await t.step(
      'every run reconciles the publication, before the pull (B177)',
      async () => {
        writeConfig({ ...config, publication: 'cosmo' });
        const admin = postgres(url, { prepare: false });
        const tagsPublished = async () => {
          const [{ n }] = await admin`
            select count(*)::int as n from pg_publication_tables
            where pubname = 'cosmo' and tablename = 'tags'
          `;
          return n === 1;
        };
        try {
          // A run that died after its files (a failed pull, a SIGKILL)
          // left a rebuilt table out: the next run repairs it, with nothing
          // to apply and --no-pull.
          await admin`alter publication cosmo drop table tags`;
          const repaired = await run(['--no-pull']);
          assert(repaired.code === 0, `re-run: ${repaired.err}`);
          assertContains(repaired.out, 'cosmo migrate: nothing to apply');
          assertContains(
            repaired.out,
            'cosmo subscription-setup: public.tags → added',
          );
          assert(await tagsPublished(), 'tags is published again');
          // With no base file configured too: the reconcile is not a pull
          // step.
          await admin`alter publication cosmo drop table tags`;
          writeConfig({
            ...config,
            publication: 'cosmo',
            models: { entry: config.models.entry },
          });
          const unpulled = await run([]);
          assert(unpulled.code === 0, `no base: ${unpulled.err}`);
          assertContains(
            unpulled.out,
            'cosmo subscription-setup: public.tags → added',
          );
          // A dry run applies nothing, the reconcile included.
          await admin`alter publication cosmo drop table tags`;
          const dry = await run(['--dry-run']);
          assert(dry.code === 0, `dry run: ${dry.err}`);
          assert(!dry.out.includes('→ added'), 'a dry run changes nothing');
          assert(!await tagsPublished(), 'still out');
          // A hand-off that fails (a read-only source tree) no longer
          // takes the reconcile with it: that ran first.
          writeConfig({
            ...config,
            publication: 'cosmo',
            models: {
              // Under a regular file, where no runtime can make a directory
              // (under /proc, Node's recursive mkdir never returns).
              base: 'cosmo.json/models.base.ts',
              entry: config.models.entry,
            },
          });
          const L = '20260301000392_touch.sql';
          write(L, `INSERT INTO tags (label) VALUES ('b177');`);
          const dead = await run([]);
          assert(dead.code === 4, `the pull fails: ${dead.out}`);
          assertContains(dead.out, `applied ${L}`);
          assertContains(
            dead.out,
            'cosmo subscription-setup: public.tags → added',
          );
          assert(await tagsPublished(), 'reconciled before the pull failed');
        } finally {
          await admin.end();
          writeConfig(config);
        }
      },
    );

    await t.step(
      'tenant-key identities still to provision name setup, not generate (B86)',
      async () => {
        // The identity index is subscription-setup's, not a migration's:
        // the first migrate of a tenant-scoped table pulls before it
        // exists, and a check would call the artifact stale and send the
        // developer to `generate` — baking the missing unique in.
        // The line names the key the config set (B317): the top-level
        // tenantKey implies the subscription one, which the user never wrote.
        writeConfig({ ...config, tenantKey: 'workspace_id' });
        const K = '20260301000394_boards.sql';
        write(
          K,
          'CREATE TABLE boards (id serial PRIMARY KEY, workspace_id int NOT NULL);',
        );
        const top = await run([]);
        assert(top.code === 0, `apply: ${top.err}\n${top.out}`);
        assertContains(
          top.out,
          'cosmo migrate: public.boards: no tenant-key replica identity yet (tenantKey = workspace_id), so the pull read the schema without it',
        );
        writeConfig({ ...config, subscription: { tenantKey: 'workspace_id' } });
        const L = '20260301000395_projects.sql';
        write(
          L,
          'CREATE TABLE projects (id serial PRIMARY KEY, workspace_id int NOT NULL, name text NOT NULL);',
        );
        const result = await run([]);
        assert(result.code === 0, `apply: ${result.err}\n${result.out}`);
        assertContains(result.out, `applied ${L}`);
        assertContains(result.out, 'cosmo pull: ');
        assertContains(
          result.out,
          'cosmo migrate: public.boards, public.projects: no tenant-key replica identity yet (subscription.tenantKey = workspace_id)',
        );
        assertContains(
          result.out,
          'run `cosmo subscription-setup`, then `cosmo pull` and `cosmo generate`',
        );
        assert(
          !result.out.includes('cosmo generate --check:'),
          'no verdict on the unprovisioned schema',
        );
        const base = () =>
          readFileSync(join(dir, 'src/models.base.ts'), 'utf8');
        assert(!base().includes('projectsCosmoRi'), 'pulled without it');

        // The order the message names closes the gap, and the next
        // migrate's check reads current.
        const setup = await runCli(['subscription-setup'], { cwd: dir, env });
        assert(setup.code === 0, `subscription-setup: ${setup.err}`);
        assertContains(
          setup.out,
          'public.projects → REPLICA IDENTITY USING INDEX projects_cosmo_ri',
        );
        const pull = await runCli(['pull'], { cwd: dir, env });
        assert(pull.code === 0, `pull: ${pull.err}`);
        assertContains(base(), 'projectsCosmoRi');
        const generated = await runCli(['generate'], { cwd: dir, env });
        assert(generated.code === 0, `generate: ${generated.err}`);
        const M = '20260301000396_projects_data.sql';
        write(
          M,
          `INSERT INTO projects (workspace_id, name) VALUES (1, 'b86');`,
        );
        const after = await run([]);
        assert(after.code === 0, `apply: ${after.err}\n${after.out}`);
        assert(
          !after.out.includes('no tenant-key replica identity'),
          'nothing left to provision',
        );
        assertContains(after.out, 'cosmo.metadata.ts is current');
        writeConfig(config);
      },
    );

    await t.step(
      'hand-off variants: --no-pull, no base configured, no entry, generate failure',
      async () => {
        const E = '20260301000400_e.sql';
        write(E, 'CREATE TABLE e (id int);');
        const noPull = await run(['--no-pull']);
        assert(noPull.code === 0, 'no-pull');
        assert(!noPull.out.includes('cosmo pull'), 'pull skipped');

        const F = '20260301000500_f.sql';
        write(F, 'CREATE TABLE f (id int);');
        writeConfig({ ...config, models: undefined, metadata: undefined });
        const noBase = await run([]);
        assert(noBase.code === 0, `no base: ${noBase.err}`);
        assertContains(
          noBase.out,
          'no base file configured (models.base) — skipping pull',
        );

        const G = '20260301000600_g.sql';
        write(G, 'CREATE TABLE g (id int);');
        writeConfig({
          ...config,
          models: { base: 'src/models.base.ts' },
          metadata: undefined,
        });
        const noEntry = await run([]);
        assert(noEntry.code === 0, `no entry: ${noEntry.err}`);
        assertContains(noEntry.out, 'cosmo pull: ');
        assertContains(
          noEntry.out,
          'no entry file or metadata path configured — skipping generate --check',
        );

        const H = '20260301000700_h.sql';
        write(H, 'CREATE TABLE h (id int);');
        // No classes path this time: the plain metadata-only check.
        writeConfig({ ...config, classes: undefined });
        rmSync(join(dir, 'src/models.ts'));
        const broken = await run(['--no-scaffold']);
        assert(
          broken.code === 0,
          `generate failure is not migrate's exit code: ${broken.err}`,
        );
        assertContains(
          broken.out,
          'cosmo migrate: generate --check did not run: cosmo: entry file not found',
        );
      },
    );

    rmSync(dir, { recursive: true, force: true });
  });
});

test('cosmo migrate: squashing history (B216)', async (t) => {
  const A = '20260101000000_a.sql';
  const B = '20260101000100_b.sql';
  const C = '20260101000200_c.sql';
  const SQUASH = '20260201000000_squash.sql';
  const LATER = '20260301000000_later.sql';
  const files = (dir: string) => {
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations, { recursive: true });
    return {
      migrations,
      write: (name: string, text: string) =>
        writeFileSync(join(migrations, name), text),
      remove: (name: string) => rmSync(join(migrations, name)),
    };
  };
  const SQUASHED = `-- cosmo: squashes ${A.slice(0, -4)} .. ${C}
CREATE TABLE sq_a (id int);
CREATE TABLE sq_b (id int);
CREATE TABLE sq_c (id int);
`;
  await withDatabase('migrate_squash', undefined, async (url) => {
    const dir = makeProjectDir();
    const { migrations, write, remove } = files(dir);
    const run = (args: string[] = []) =>
      runCli([
        'migrate',
        '--url',
        url,
        '--dir',
        migrations,
        '--no-pull',
        ...args,
      ]);
    write(A, 'CREATE TABLE sq_a (id int);');
    write(B, 'CREATE TABLE sq_b (id int);');
    write(C, 'CREATE TABLE sq_c (id int);');
    let result = await run();
    assert(result.code === 0, `apply: ${result.err}`);

    await t.step('a squash range is checked before anything runs', async () => {
      const MID = '20260101000150_mid.sql';
      const ODD = '20260101000250_odd.sql';
      write(MID, `-- cosmo: squashes ${A} .. ${C}\nselect 1;`);
      write(ODD, '-- cosmo: squashes 00000000000000_x .. zz\nselect 1;');
      result = await run();
      assert(result.code === 4, 'exit 4');
      assertContains(
        result.err,
        `${MID}: a squash file cannot sort inside the range it squashes (${A} .. ${C})`,
      );
      assertContains(
        result.err,
        `${ODD}: \`-- cosmo: squashes\` names zz.sql, which is not a migration file name`,
      );
      remove(MID);
      remove(ODD);
    });

    await t.step('a squashed file still on disk is refused', async () => {
      write(SQUASH, SQUASHED);
      result = await run();
      assert(result.code === 4, 'exit 4');
      assertContains(
        result.err,
        `${B}: squashed by ${SQUASH} — delete it (the squash file stands for it)`,
      );
    });

    await t.step(
      'a database that ran the range records the squash and retires the rows',
      async () => {
        for (const name of [A, B, C]) remove(name);
        const before = await runCli([
          'migrate',
          'status',
          '--url',
          url,
          '--dir',
          migrations,
        ]);
        assertContains(
          before.out,
          `squash        ${SQUASH}  (records as applied, retiring the 3 files it squashes)`,
        );
        result = await run(['--dry-run']);
        assertContains(
          result.out,
          `would record ${SQUASH} as applied (it squashes 3 applied files; no SQL runs)`,
        );
        result = await run();
        assert(result.code === 0, `squash: ${result.err}\n${result.out}`);
        assertContains(
          result.out,
          `recorded ${SQUASH} as applied — it squashes 3 applied files (${A} .. ${C}); their ledger rows are retired`,
        );
        assert(!result.err.includes('missing'), `warned: ${result.err}`);
        assert(
          JSON.stringify(await ledgerNames(url)) === JSON.stringify([SQUASH]),
          'one row left',
        );
        result = await run();
        assertContains(result.out, 'cosmo migrate: nothing to apply');
        assert(!result.err.includes('missing'), `no missing warnings after`);
        const status = await runCli([
          'migrate',
          'status',
          '--url',
          url,
          '--dir',
          migrations,
        ]);
        assert(status.code === 0, `status: ${status.out}`);
      },
    );

    await t.step('later files apply after it', async () => {
      write(LATER, 'CREATE TABLE sq_later (id int);');
      result = await run();
      assertContains(result.out, `applied ${LATER}`);
    });
    rmSync(dir, { recursive: true });
  });

  await withDatabase('migrate_squash_fresh', undefined, async (url) => {
    const dir = makeProjectDir();
    const { migrations, write } = files(dir);
    const run = () =>
      runCli(['migrate', '--url', url, '--dir', migrations, '--no-pull']);
    await t.step('a fresh database applies the squash', async () => {
      write(SQUASH, SQUASHED);
      write(LATER, 'CREATE TABLE sq_later (id int);');
      const result = await run();
      assert(result.code === 0, `fresh: ${result.err}`);
      assertContains(result.out, `applied ${SQUASH}`);
      assertContains(result.out, `applied ${LATER}`);
      assert(await tableExists(url, 'sq_c'), 'the squash ran');
    });
    rmSync(dir, { recursive: true });
  });

  await withDatabase('migrate_squash_partial', undefined, async (url) => {
    const dir = makeProjectDir();
    const { migrations, write, remove } = files(dir);
    const run = (args: string[] = []) =>
      runCli([
        'migrate',
        '--url',
        url,
        '--dir',
        migrations,
        '--no-pull',
        ...args,
      ]);
    write(A, 'CREATE TABLE sq_a (id int);');
    assert((await run()).code === 0, 'a applied');
    await t.step(
      'a database that ran part of the range is told to catch up',
      async () => {
        remove(A);
        write(SQUASH, SQUASHED);
        const result = await run();
        assert(result.code === 4, 'exit 4');
        assertContains(
          result.err,
          `${SQUASH} squashes ${A} .. ${C}, but the ledger holds only part of that range (not ${C}) — deploy the files up to the squash first, then the squash`,
        );
        const status = await runCli([
          'migrate',
          'status',
          '--url',
          url,
          '--dir',
          migrations,
        ]);
        assert(status.code === 1, 'status says so');
        assertContains(status.out, `blocked       ${SQUASH}`);
      },
    );
    await t.step(
      'a dump without the directive points at it when the history is gone',
      async () => {
        remove(SQUASH);
        const EARLY = '20251201000000_initial_schema.sql';
        // A dump's own text — the same bytes as A would be A renamed (B293).
        write(EARLY, '-- pg_dump\nCREATE TABLE sq_a (id int);');
        const result = await run();
        assertContains(
          result.err,
          `${EARLY} is pending but sorts before an applied migration, and no applied migration's file is on disk — if another project migrates this database with the same ledger, those are its rows: give each project a \`project\` in cosmo.json (or its own \`migrations.table\`) and do not squash them; if it replaces them, add \`-- cosmo: squashes ${A} .. ${A}\` to its leading comments (docs/migrations/from-code.md "Squashing history")`,
        );
      },
    );
    rmSync(dir, { recursive: true });
  });

  await withDatabase(
    'migrate_locks',
    'CREATE TABLE posts (id int); INSERT INTO posts VALUES (1);',
    async (url) => {
      const dir = makeProjectDir();
      const migrations = join(dir, 'migrations');
      mkdirSync(migrations, { recursive: true });
      const write = (name: string, text: string): void =>
        writeFileSync(join(migrations, name), text);
      const admin = postgres(url, { prepare: false, max: 2 });
      /** A session that has read `posts` inside a transaction, as a report
       * query has: an ALTER waits for its ACCESS EXCLUSIVE lock behind it.
       * Resolves once it holds the lock; `release()` commits. */
      const holdPosts = async () => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let held!: () => void;
        const holding = new Promise<void>((resolve) => (held = resolve));
        const done = admin.begin(async (tx) => {
          await tx`select * from posts`;
          held();
          await released;
        });
        await holding;
        return { release: async () => (release(), await done) };
      };
      const lines: string[] = [];
      const apply = (lockTimeout?: number) =>
        applyMigrations({
          url,
          dir: migrations,
          table: LEDGER,
          log: (line) => void lines.push(line),
          warn: (line) => void lines.push(line),
          dryRun: false,
          repair: false,
          allowOutOfOrder: false,
          lockTimeout,
          lockBackoff: () => 100,
        });
      const failure = async (run: () => Promise<unknown>) => {
        try {
          await run();
        } catch (error) {
          return error as MigrationError;
        }
        throw new Error('expected a MigrationError');
      };

      await t.step(
        'B236: a lock wait is bounded, retried, and names who holds the lock',
        async () => {
          const holder = await holdPosts();
          write(
            '20260201000000_flag.sql',
            'ALTER TABLE posts ADD COLUMN flag int;',
          );
          lines.length = 0;
          // Released once the first attempt has given up on the lock: a
          // 500 ms clock started beside `apply` was spent before the ALTER
          // ran on a loaded runner (v0.15.0's CI), and the lock was free by
          // then.
          const releasing = (async () => {
            for (
              let i = 0;
              !lines.some((line) => line.includes('retrying in'));
              i++
            ) {
              assert(i < 600, 'the first attempt gave up on the lock');
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            await holder.release();
          })();
          const result = await apply(300);
          await releasing;
          assert(
            result.applied.map((file) => file.name).join() ===
              '20260201000000_flag.sql',
            'applied once the lock was free',
          );
          assertContains(
            lines.join('\n'),
            '20260201000000_flag.sql statement 1 is waiting for a lock held by pid ',
          );
          assertContains(
            lines.join('\n'),
            'idle in transaction, transaction open ',
          );
          assertContains(
            lines.join('\n'),
            'a lock wait passed lock_timeout (300 ms) — rolled back; retrying in 100 ms (attempt 2 of 5)',
          );
        },
      );

      await t.step(
        'B236: past the last attempt it fails, and says what to do',
        async () => {
          const holder = await holdPosts();
          write(
            '20260201000100_more.sql',
            'ALTER TABLE posts ADD COLUMN more int;',
          );
          lines.length = 0;
          const error = await failure(() => apply(200));
          await holder.release();
          assert(error instanceof MigrationError, `the class (${error})`);
          assertContains(
            error.message,
            `tried ${LOCK_ATTEMPTS} times, each waiting lock_timeout (200 ms); the lock was held by pid `,
          );
          assertContains(
            error.message,
            'raise migrations.lockTimeout, or put `-- cosmo: lock-timeout 0` in the file',
          );
          assert(
            error.file === '20260201000100_more.sql' && error.statement === 1,
            'the file and statement',
          );
          assert(
            lines.filter((line) => line.includes('retrying in')).length ===
              LOCK_ATTEMPTS - 1,
            'retried in between',
          );
          // It stays pending: the next run applies it.
          const result = await apply(200);
          assert(result.applied.length === 1, 'applied once free');
        },
      );

      await t.step(
        'B236: a no-transaction file takes the timeout without the retry',
        async () => {
          const holder = await holdPosts();
          write(
            '20260201000200_free.sql',
            '-- cosmo: no-transaction\n-- cosmo: lock-timeout 1\nALTER TABLE posts ADD COLUMN free int;',
          );
          lines.length = 0;
          const error = await failure(() => apply());
          await holder.release();
          assertContains(
            error.message,
            'tried once (a no-transaction file is not retried), each waiting lock_timeout (1 ms) — end that session',
          );
          assert(!lines.some((line) => line.includes('retrying')), 'no retry');
          await apply();
        },
      );

      await t.step(
        'B236: `lock-timeout 0` waits as long as it takes, reporting the blocker once',
        async () => {
          const holder = await holdPosts();
          write(
            '20260201000300_wait.sql',
            '-- cosmo: lock-timeout 0\nALTER TABLE posts ADD COLUMN wait int;',
          );
          lines.length = 0;
          const releasing = new Promise((resolve) => setTimeout(resolve, 2300))
            .then(() => holder.release());
          const result = await apply(50);
          await releasing;
          assert(result.applied.length === 1, 'applied after the wait');
          assert(
            lines.filter((line) => line.includes('is waiting for a lock'))
              .length ===
              1,
            `reported once, though asked twice: ${lines.join(' | ')}`,
          );
        },
      );

      await t.step(
        'B236: a slow statement that waits on no lock reports nothing',
        async () => {
          write('20260201000400_slow.sql', 'SELECT pg_sleep(0.4);');
          lines.length = 0;
          await apply(300);
          assert(
            !lines.some((line) => line.includes('waiting for a lock')),
            lines.join(' | '),
          );
        },
      );

      await t.step(
        'B236: migrations.lockTimeout reaches the CLI run',
        async () => {
          writeFileSync(
            join(dir, 'cosmo.json'),
            JSON.stringify({
              migrations: { dir: 'migrations', lockTimeout: 150 },
            }),
          );
          const holder = await holdPosts();
          write(
            '20260201000500_cli.sql',
            '-- cosmo: no-transaction\nALTER TABLE posts ADD COLUMN cli int;',
          );
          const result = await runCli([
            'migrate',
            '--url',
            url,
            '--config',
            join(dir, 'cosmo.json'),
            '--no-pull',
          ]);
          await holder.release();
          assert(result.code === 4, `exit 4 (${result.code}): ${result.err}`);
          assertContains(result.err, 'each waiting lock_timeout (150 ms)');
        },
      );

      await admin.end();
      rmSync(dir, { recursive: true });
    },
  );
});

test('cosmo migrate: a team on one schema — renames, a database ahead, reset (B293, B294)', async (t) => {
  await withDatabase('migrate_team', undefined, async (url) => {
    const dir = makeProjectDir();
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations);
    const write = (name: string, text: string): void =>
      writeFileSync(join(migrations, name), text);
    const config = {
      url: 'env:DATABASE_URL',
      models: { base: 'models.base.ts', entry: 'models.ts' },
      import: importSourceFor(dir),
      migrations: { dir: 'migrations' },
    };
    const writeConfig = (value: unknown): void =>
      writeFileSync(join(dir, 'cosmo.json'), JSON.stringify(value));
    writeConfig(config);
    const env = { DATABASE_URL: url };
    const cli = (args: string[]) => runCli(args, { cwd: dir, env });
    const base = () => readFileSync(join(dir, 'models.base.ts'), 'utf8');
    const GADGETS = '20260101090000_gadgets.sql';
    const RETIMED = '20260101120000_gadgets.sql';
    write(GADGETS, 'CREATE TABLE gadgets (id serial PRIMARY KEY, name text);');
    const first = await cli(['migrate']);
    assert(first.code === 0, `migrate: ${first.err}\n${first.out}`);

    await t.step(
      'B293: a file renamed after it applied is re-recorded, not re-run',
      async () => {
        rmSync(join(migrations, GADGETS));
        write(
          RETIMED,
          'CREATE TABLE gadgets (id serial PRIMARY KEY, name text);',
        );
        const status = await cli(['migrate', 'status']);
        assert(status.code === 1, `status flags the rename: ${status.out}`);
        assertContains(
          status.out,
          `renamed       ${RETIMED}  (applied as ${GADGETS} `,
        );
        assertContains(status.out, '0 missing, 1 renamed');
        const dry = await cli(['migrate', '--dry-run', '--no-pull']);
        assertContains(dry.out, `would record ${GADGETS} → ${RETIMED}`);
        assert(
          (await ledgerNames(url)).includes(GADGETS),
          'a dry run writes nothing',
        );
        const result = await cli(['migrate', '--no-pull']);
        assert(result.code === 0, `migrate: ${result.err}\n${result.out}`);
        assertContains(
          result.out,
          `renamed ${GADGETS} → ${RETIMED} (the same file, applied under its old name; no SQL runs)`,
        );
        assertContains(result.out, 'cosmo migrate: nothing to apply');
        assert(
          (await ledgerNames(url)).join() === RETIMED,
          'the ledger follows',
        );
        const after = await cli(['migrate', 'status']);
        assert(after.code === 0, `clean: ${after.out}`);
        // One body in two files says nothing about which is the old one.
        const BLANK_A = '20260101130000_blank.sql';
        write(BLANK_A, 'SELECT 1;');
        await cli(['migrate', '--no-pull']);
        rmSync(join(migrations, BLANK_A));
        write('20260101140000_blank.sql', 'SELECT 1;');
        write('20260101150000_blank.sql', 'SELECT 1;');
        const twice = await cli(['migrate', 'status']);
        assertContains(twice.out, `missing       ${BLANK_A}`);
        assertContains(twice.out, 'pending       20260101140000_blank.sql');
        rmSync(join(migrations, '20260101140000_blank.sql'));
        rmSync(join(migrations, '20260101150000_blank.sql'));
        write(BLANK_A, 'SELECT 1;');
      },
    );

    const TAGS = '20260101160000_tags.sql';
    const POSTS = '20260101170000_posts.sql';

    await t.step(
      'B294: a database ahead of the checkout is not pulled into it',
      async () => {
        // Another branch migrates the shared dev database …
        const before = base();
        write(TAGS, 'CREATE TABLE tags (id serial PRIMARY KEY, label text);');
        const other = await cli(['migrate']);
        assert(other.code === 0, `the other branch: ${other.err}`);
        assertContains(base(), 'export interface TagsBase');
        // … and this branch, without its file, adds its own.
        rmSync(join(migrations, TAGS));
        writeFileSync(join(dir, 'models.base.ts'), before);
        write(POSTS, 'CREATE TABLE posts (id serial PRIMARY KEY, title text);');
        const result = await cli(['migrate']);
        assert(result.code === 0, `migrate: ${result.err}\n${result.out}`);
        assertContains(result.out, `applied ${POSTS}`);
        assertContains(
          result.err,
          `cosmo migrate: the database has migrations this checkout lacks (${TAGS}); not pulling — \`cosmo migrate reset\` rebuilds it from this checkout's files`,
        );
        assertSame(base(), before, 'the base file is untouched');
        // An explicit pull still runs, and says what it carries in.
        const pulled = await cli(['pull', '--no-scaffold']);
        assert(pulled.code === 0, `pull: ${pulled.err}`);
        assertContains(
          pulled.err,
          `cosmo pull: the database has migrations this checkout lacks (${TAGS}); pulling carries their schema into this checkout`,
        );
        assertContains(base(), 'export interface TagsBase');
        writeFileSync(join(dir, 'models.base.ts'), before);
        // A failed check is no reason to stop a pull.
        write('20260101180000_broken.sql', '-- cosmo: squashes a .. b\n');
        const broken = await cli(['pull', '--no-scaffold']);
        assert(broken.code === 0, `pull past a bad file: ${broken.err}`);
        assert(!broken.err.includes('lacks'), broken.err);
        rmSync(join(migrations, '20260101180000_broken.sql'));
        writeFileSync(join(dir, 'models.base.ts'), before);
      },
    );

    await t.step(
      'B294: migrate reset rebuilds the database from the checkout',
      async () => {
        const result = await cli(['migrate', 'reset']);
        assert(result.code === 0, `reset: ${result.err}\n${result.out}`);
        assertContains(
          result.out,
          'cosmo migrate reset: dropped every schema (public) and recreated public',
        );
        assertContains(result.out, `applied ${POSTS}`);
        assertSame(
          await ledgerNames(url),
          [RETIMED, '20260101130000_blank.sql', POSTS],
          "the checkout's files, all of them",
        );
        assert(!(await tableExists(url, 'tags')), 'the other branch is gone');
        assert(!base().includes('TagsBase'), 'the pull ran');
        assertContains(base(), 'export interface PostsBase');
        // A fresh database's public schema: anyone may use it.
        const sql = postgres(url, { prepare: false });
        try {
          const [{ usage }] = await sql`
            select has_schema_privilege('public', 'public', 'USAGE') as usage`;
          assert(usage === true, 'public is usable by everyone');
        } finally {
          await sql.end();
        }
        // The database itself, dropped and created again.
        const again = await cli([
          'migrate',
          'reset',
          '--database',
          '--no-pull',
        ]);
        assert(again.code === 0, `--database: ${again.err}\n${again.out}`);
        assertContains(
          again.out,
          'cosmo migrate reset: dropped and created database',
        );
        assertSame((await ledgerNames(url)).length, 3, 'reapplied');
      },
    );

    await t.step('B294: what reset counts as this machine', () => {
      for (
        const [where, local] of [
          ['postgres://u@localhost/db', true],
          ['postgres://u@127.0.0.1:5433/db', true],
          ['postgres://u@[::1]/db', true],
          ['postgres:///db', true],
          ['postgres://u@db.internal/db?host=/var/run/postgresql', true],
          ['postgres://u@db.internal/db', false],
          ['not a url', false],
        ] as const
      ) assertSame(localUrl(where), local, where);
    });

    await t.step('B294: what reset refuses without --force', async () => {
      const remote = await runCli(
        ['migrate', 'reset', '--url', url.replace('127.0.0.1', 'db.invalid')],
        { cwd: dir, env },
      );
      assert(remote.code === 4, `exit 4, got ${remote.code}`);
      assertContains(
        remote.err,
        'cosmo migrate reset: the database is not on this machine',
      );
      const sql = postgres(url, { prepare: false });
      try {
        await sql.unsafe(
          `ALTER TABLE ${LEDGER} ADD COLUMN IF NOT EXISTS project text`,
        );
        await sql.unsafe(
          `INSERT INTO ${LEDGER} (name, checksum, duration_ms, project) VALUES ('20250101000000_theirs.sql', 'x', 0, 'billing')`,
        );
      } finally {
        await sql.end();
      }
      const shared = await cli(['migrate', 'reset', '--no-pull']);
      assert(shared.code === 4, `exit 4, got ${shared.code}`);
      assertContains(
        shared.err,
        `this database's ledger holds project "billing"'s migrations too`,
      );
      const forced = await cli(['migrate', 'reset', '--no-pull', '--force']);
      assert(forced.code === 0, `--force: ${forced.err}`);
      // The seed's inputs are checked before anything is dropped.
      writeConfig({ ...config, seed: 'seed.ts' });
      const unseeded = await cli(['migrate', 'reset', '--no-pull']);
      assert(unseeded.code === 2, `exit 2, got ${unseeded.code}`);
      assertContains(unseeded.err, 'names a seed but no metadata artifact');
      writeConfig(config);
    });

    await t.step('B294: reset runs the seed', async () => {
      // The other branch's pull appended a stub to the user-owned entry
      // file; the developer takes it back out (git checkout).
      writeFileSync(
        join(dir, 'models.ts'),
        `import type { ModelEntry } from '${config.import}';
import type { GadgetsBase, PostsBase } from './models.base.ts';
export interface Gadget extends GadgetsBase {}
export interface Post extends PostsBase {}
export type Models = { gadget: ModelEntry<Gadget>; post: ModelEntry<Post> };
`,
      );
      const generated = await cli([
        'generate',
        '--metadata',
        'cosmo.metadata.ts',
      ]);
      assert(generated.code === 0, `generate: ${generated.err}`);
      writeFileSync(
        join(dir, 'seed.ts'),
        "export default (client) => client.gadget.create({ data: { name: 'seeded' } });\n",
      );
      writeConfig({
        ...config,
        metadata: 'cosmo.metadata.ts',
        seed: 'seed.ts',
      });
      const result = await cli(['migrate', 'reset', '--no-pull']);
      assert(result.code === 0, `reset: ${result.err}\n${result.out}`);
      assertContains(result.out, 'cosmo seed: done in ');
      const sql = postgres(url, { prepare: false });
      try {
        const rows = await sql`select name from gadgets`;
        assertSame(rows.map((row) => row.name), ['seeded'], 'seeded');
      } finally {
        await sql.end();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  });
});

test('cosmo migrate: statement_timeout and the shape hints (B411)', async (t) => {
  await withDatabase('migrate_timeouts', undefined, async (url) => {
    const dir = makeProjectDir();
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations);
    const write = (name: string, text: string): void =>
      writeFileSync(join(migrations, name), text);
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const database = new URL(url).pathname.slice(1);
    const base = ['migrate', '--url', url, '--dir', migrations, '--no-pull'];
    try {
      await t.step(
        "a database's statement_timeout guards app queries, not migrations",
        async () => {
          // A guard against runaway app queries, as production sets it.
          await admin.unsafe(
            `ALTER DATABASE "${database}" SET statement_timeout = '100ms'`,
          );
          write(
            '20260101000100_slow.sql',
            'CREATE TABLE slow (id int);\nSELECT pg_sleep(0.3);',
          );
          write(
            '20260101000200_slow_nt.sql',
            '-- cosmo: no-transaction\nSELECT pg_sleep(0.3);\nCREATE TABLE slow_nt (id int);',
          );
          const result = await runCli(base);
          assert(result.code === 0, `both apply: ${result.err}`);
          assert(
            await tableExists(url, 'slow') && await tableExists(url, 'slow_nt'),
            'both ran whole',
          );
        },
      );

      await t.step('a directive caps a file', async () => {
        write(
          '20260101000300_capped.sql',
          '-- cosmo: statement-timeout 50\nSELECT pg_sleep(0.3);',
        );
        const result = await runCli(base);
        assert(result.code === 4, `capped: ${result.code}`);
        assertContains(
          result.err,
          'canceling statement due to statement timeout',
        );
        write(
          '20260101000300_capped.sql',
          '-- cosmo: statement-timeout 50\nSELECT 1;',
        );
        const fixed = await runCli(base);
        assert(fixed.code === 0, `fixed: ${fixed.err}`);
      });

      await t.step('migrations.statementTimeout caps every file', async () => {
        await admin.unsafe(
          `ALTER DATABASE "${database}" RESET statement_timeout`,
        );
        writeFileSync(
          join(dir, 'cosmo.json'),
          JSON.stringify({
            migrations: { dir: 'migrations', statementTimeout: 50 },
          }),
        );
        write('20260101000400_setting.sql', 'SELECT pg_sleep(0.3);');
        const result = await runCli([
          ...base,
          '--config',
          join(dir, 'cosmo.json'),
        ]);
        assert(result.code === 4, `the setting caps: ${result.code}`);
        assertContains(
          result.err,
          'canceling statement due to statement timeout',
        );
        // A file's directive wins over the setting.
        write(
          '20260101000400_setting.sql',
          '-- cosmo: statement-timeout 0\nSELECT pg_sleep(0.3);',
        );
        const wins = await runCli([
          ...base,
          '--config',
          join(dir, 'cosmo.json'),
        ]);
        assert(wins.code === 0, `the directive wins: ${wins.err}`);
      });

      await t.step(
        'a statement that refuses a transaction names the opt-out',
        async () => {
          write(
            '20260101000500_concurrently.sql',
            'CREATE INDEX CONCURRENTLY slow_id ON slow (id);',
          );
          const result = await runCli(base);
          assert(result.code === 4, 'refused');
          assertContains(result.err, 'cannot run inside a transaction block');
          assertContains(
            result.err,
            'hint: this statement cannot run inside a transaction — put `-- cosmo: no-transaction` in the leading comment block of a file of its own',
          );
          rmSync(join(migrations, '20260101000500_concurrently.sql'));
        },
      );

      await t.step(
        'a new enum value used where it is added names the split',
        async () => {
          await admin.unsafe(`CREATE TYPE mood AS ENUM ('calm')`);
          write(
            '20260101000600_enum.sql',
            "ALTER TYPE mood ADD VALUE 'tense';\nCREATE TABLE moods (m mood DEFAULT 'tense');",
          );
          const result = await runCli(base);
          assert(result.code === 4, 'refused');
          assertContains(result.err, 'unsafe use of new value');
          assertContains(
            result.err,
            'hint: an enum value cannot be used in the transaction that adds it — move its first use into a later migration file',
          );
          rmSync(join(migrations, '20260101000600_enum.sql'));
        },
      );
    } finally {
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
