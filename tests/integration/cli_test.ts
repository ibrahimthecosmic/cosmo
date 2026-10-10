// `cosmo` CLI surface e2e: help/usage, arg errors, URL resolution defaults,
// the ad-hoc stdout modes, and one real subprocess run for the `isMain`
// entry block (in-process runs cover everything else for coverage).
import { denoExecutable, isDeno, spawnCapture, test } from '../runtime.ts';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { ARTIFACT_FORMAT } from '../../src/client/schema.ts';
import { VERSION } from '../../src/version.ts';
import { join } from 'node:path';
import {
  assert,
  assertContains,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';

const SMALL_SQL = `
  CREATE TABLE gadgets (id serial PRIMARY KEY, name text NOT NULL);
`;

test('cli: --help prints the commands and exits 0', async () => {
  const result = await runCli(['--help']);
  assert(result.code === 0, 'help exit code');
  assertContains(result.out, 'Usage: cosmo <command> [options]');
  assertContains(result.out, '\n  subscription-setup ');
  // One command's options are its own page (B431).
  assert(
    !result.out.includes('--replay-bytes'),
    `no relay options: ${result.out}`,
  );
});

test("cli: -h with a command prints that command's page (B431)", async () => {
  const result = await runCli(['pull', '-h']);
  assert(result.code === 0, '-h exit code');
  assertContains(result.out, 'Usage: cosmo pull [options]');
  assertContains(result.out, '--no-scaffold');
  assert(!result.out.includes('--dry-run'), `only pull's: ${result.out}`);
  const sub = await runCli(['migrate', 'new', '--help']);
  assert(sub.code === 0, 'subcommand -h exit code');
  assertContains(sub.out, 'Usage: cosmo migrate new <name> [options]');
  const unknown = await runCli(['genrate', '--help']);
  assert(unknown.code === 2, 'unknown command -h exit code');
  assertContains(
    unknown.err,
    "unknown command 'genrate' (did you mean 'generate'?)",
  );
  const badSub = await runCli(['migrate', 'undo', '--help']);
  assert(badSub.code === 2, 'unknown subcommand -h exit code');
  assertContains(badSub.err, "cosmo migrate: unknown subcommand 'undo'");
});

test('cli: no arguments prints usage and exits 2', async () => {
  const result = await runCli([]);
  assert(result.code === 2, 'no-args exit code');
  // A usage error: the help goes to stderr, stdout stays clean.
  assertContains(result.err, 'Usage:');
  assert(result.out === '', `nothing on stdout: ${result.out}`);
});

// One line naming the nearest command or flag, not node's parseArgs text and
// the whole help (B230).
test('cli: an unknown command is one line, with the nearest one', async () => {
  const result = await runCli(['frobnicate']);
  assert(result.code === 2, 'unknown-command exit code');
  assertContains(
    result.err,
    "cosmo: unknown command 'frobnicate' — `cosmo --help` lists the commands",
  );
  assert(!result.err.includes('Usage:'), `no help: ${result.err}`);
  const near = await runCli(['genrate']);
  assert(near.code === 2, 'near-miss exit code');
  assertContains(
    near.err,
    "unknown command 'genrate' (did you mean 'generate'?)",
  );
});

test('cli: an unknown option is one line, with the nearest one', async () => {
  const result = await runCli(['pull', '--frobnicate']);
  assert(result.code === 2, 'bad-flag exit code');
  assertContains(
    result.err,
    'cosmo: unknown option --frobnicate — `cosmo pull --help` lists its options',
  );
  assert(!result.err.includes('Usage:'), `no help: ${result.err}`);
  assert(!result.err.includes("'--'"), `no parseArgs advice: ${result.err}`);
  const near = await runCli(['--verison']);
  assertContains(
    near.err,
    'unknown option --verison (did you mean --version?)',
  );
  const short = await runCli(['pull', '-x']);
  assert(short.code === 2, 'short-flag exit code');
  assertContains(short.err, 'cosmo: unknown option -x');
  const missing = await runCli(['pull', '--url']);
  assert(missing.code === 2, 'missing-value exit code');
  assertContains(missing.err, "Option '--url <value>' argument missing");
  assertContains(missing.err, '`cosmo pull --help` lists its options');
  assertContains(
    near.err,
    "`cosmo <command> --help` lists a command's options",
  );
});

test('cli: --version and -v print the package version', async () => {
  const { version } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  for (const flag of ['--version', '-v']) {
    const result = await runCli([flag]);
    assert(result.code === 0, `${flag} exit code`);
    assert(result.out === version, `${flag}: ${result.out}`);
  }
  // Beside a command it still only prints the version.
  const beside = await runCli(['pull', '--version']);
  assert(beside.code === 0 && beside.out === version, beside.out); // A word that is no command, or one the command does not take, is
  // refused rather than ignored (B418).
  const stray = await runCli(['--version', 'x']);
  assert(stray.code === 2, `stray exit code: ${stray.err}`);
  assertContains(stray.err, "cosmo: --version takes no argument, got 'x'");
  const extra = await runCli(['pull', 'models', '--version']);
  assert(extra.code === 2, `extra exit code: ${extra.err}`);
  assertContains(extra.err, "cosmo pull: unexpected argument 'models'");
});

test('cli: a value flag given nothing is a usage error (B418)', async () => {
  const dir = makeProjectDir();
  const url = 'postgres://u@127.0.0.1:1/x';
  const cases: [string[], string][] = [
    // It reported the slot "does not exist" at exit 0.
    [
      ['subscription-setup', '--url', url, '--drop-slot', ''],
      'cosmo subscription-setup: --drop-slot is blank — give it a value, or leave it out for its default',
    ],
    [['generate', '--import', ''], 'cosmo generate: --import is blank'],
    [['pull', '--base', ' '], 'cosmo pull: --base is blank'],
    [
      ['migrate', 'status', '--dir', ''],
      'cosmo migrate status: --dir is blank',
    ],
    // `Number('')` is 0: an empty priority read as the default one.
    [['relay', '--ha-priority', ''], 'cosmo relay: --ha-priority is blank'],
    [
      ['relay', '--url', url, '--ha-priority', '1000000000'],
      'cosmo relay: --ha-priority must be an integer from -999999999 to 999999999',
    ],
    [
      ['relay', '--url', url, '--ha-priority=-1000000000'],
      'cosmo relay: --ha-priority must be an integer from -999999999 to 999999999',
    ],
    [
      ['relay', '--url', url, '--token', 'env:'],
      'cosmo: relay.token is env: with no variable name',
    ],
  ];
  for (const [args, needle] of cases) {
    const result = await runCli(args, {
      cwd: dir,
      env: { DATABASE_URL: undefined },
    });
    assert(result.code === 2, `${args.join(' ')}: exit ${result.code}`);
    assertContains(result.err, needle);
  }
  rmSync(dir, { recursive: true });
});

test('cli: pull with no URL anywhere errors', async () => {
  const dir = makeProjectDir();
  const result = await runCli(['pull'], {
    cwd: dir,
    env: { DATABASE_URL: undefined },
  });
  assert(result.code === 2, 'no-url exit code');
  assertContains(result.err, 'no connection URL');
  rmSync(dir, { recursive: true });
});

test('cli: unreachable URL is reported as a plain error', async () => {
  const result = await runCli([
    'pull',
    '--url',
    'postgres://postgres:postgres@127.0.0.1:9/nowhere?connect_timeout=2',
  ]);
  assert(result.code === 3, 'bad-url exit code');
  // It read `cosmo: Error: connect ECONNREFUSED …` — a class name, which
  // reads like a crash inside cosmo (backlog B72).
  assertContains(result.err, 'cosmo pull: cannot connect to the database: ');
  assert(!result.err.includes('Error:'), `no class name: ${result.err}`);
});

test('cli: the database and the network are read as their message and code', async () => {
  await withDatabase('cli_report', SMALL_SQL, async (url) => {
    // A refused login: the server's own words and its SQLSTATE.
    const wrong = url.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:wrong-password@');
    const login = await runCli(['pull', '--url', wrong]);
    assert(login.code === 3, 'exit code');
    assertContains(
      login.err,
      'cosmo pull: cannot connect to the database: password authentication failed for user',
    );
    assertContains(login.err, '(28P01)');
    assert(!login.err.includes('PostgresError'), `no class name: ${login.err}`);
    // Refused once connected: the statement's error, with nothing about
    // connecting.
    const missing = await runCli([
      'subscription-setup',
      '--url',
      url,
      '--all-tables',
      '--replica-identity-full',
      'no_such_table',
    ]);
    assert(missing.code === 4, 'exit code');
    assertContains(
      missing.err,
      'cosmo subscription-setup: relation "no_such_table" does not exist (42P01)',
    );
    // A coded failure that is not the database's: the code is already in
    // the message, so it is not said twice.
    const dir = makeProjectDir();
    writeFileSync(join(dir, 'a-file'), '');
    // A directory below a file: ENOTDIR on Node and on Deno alike.
    const blocked = await runCli([
      'pull',
      '--url',
      url,
      '--base',
      join(dir, 'a-file', 'db', 'models.base.ts'),
    ]);
    assert(blocked.code === 4, 'exit code');
    assertContains(blocked.err, 'cosmo pull: ENOTDIR');
    assert(
      blocked.err.indexOf('ENOTDIR') === blocked.err.lastIndexOf('ENOTDIR'),
      `the code once: ${blocked.err}`,
    );
    rmSync(dir, { recursive: true });
  });
});

test('cli: DATABASE_URL fallback + pull stdout mode', async () => {
  await withDatabase('cli_env', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    // No --url and no --base: URL comes from the env, base goes to stdout,
    // nothing is written.
    const result = await runCli(['pull'], {
      cwd: dir,
      env: { DATABASE_URL: url },
    });
    assert(result.code === 0, `env pull failed: ${result.err}`);
    assertContains(result.out, 'export interface GadgetsBase {');
    const entries = readdirSync(dir);
    assert(entries.length === 0, 'stdout mode wrote files');
    rmSync(dir, { recursive: true });
  });
});

test('cli: pull against an empty database', async () => {
  await withDatabase('cli_empty', undefined, async (url) => {
    const result = await runCli(['pull', '--url', url]);
    assert(result.code === 0, `empty pull failed: ${result.err}`);
    assert(
      !result.out.includes('import type {'),
      'empty pull emitted an import clause',
    );
    assertContains(result.out, 'generated by cosmo pull');
    // Said, not refused: a project before its first migration looks like
    // this, and so does a URL naming the wrong database.
    assertContains(
      result.err,
      'cosmo pull: no tables or views in this database — the base declares no models',
    );
  });
});

test('cli: generate stdout mode (no --metadata)', async () => {
  await withDatabase('cli_genout', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    const base = join(dir, 'models.base.ts');
    const entry = join(dir, 'models.ts');
    const importSource = importSourceFor(dir);
    const pulled = await runCli([
      'pull',
      '--url',
      url,
      '--base',
      base,
      '--entry',
      entry,
      '--import',
      importSource,
    ]);
    assert(pulled.code === 0, `pull failed: ${pulled.err}`);
    const result = await runCli([
      'generate',
      '--entry',
      entry,
      '--base',
      base,
      '--import',
      importSource,
    ]);
    assert(result.code === 0, `generate failed: ${result.err}\n${result.out}`);
    // Ad hoc, the artifact's data: the module that imports it means nothing
    // without the file beside it.
    assertContains(
      result.out,
      `{\n  "version": ${ARTIFACT_FORMAT},\n  "generatedBy": "${VERSION}",\n  "sourceHash": "`,
    );
    assertContains(result.out, '"table": "gadgets",');
    rmSync(dir, { recursive: true });
  });
});

test('cli: subprocess entry (isMain + exit code)', async () => {
  // The source entry as a process: `deno run` on Deno (under the coverage
  // dir when the gate is collecting), `node main.ts` on Node — type stripping
  // runs the source directly, which is why `src/` is erasable-syntax-only.
  const mainPath = new URL('../../src/cli/main.ts', import.meta.url).pathname;
  const coverageDir = process.env.COSMO_COVERAGE_DIR;
  const coverageFlags = coverageDir === undefined
    ? []
    : [`--coverage=${coverageDir}`];
  const command = isDeno ? denoExecutable() : process.execPath;
  const prefix = isDeno ? ['run', '--allow-all', ...coverageFlags] : [];
  const run = (args: string[]) =>
    spawnCapture(command, [...prefix, mainPath, ...args]);

  const ok = await run(['--help']);
  assert(ok.code === 0, `subprocess --help failed: ${ok.stderr}`);
  assertContains(ok.stdout, 'Usage: cosmo <command>');

  const bad = await run(['frobnicate']);
  assert(bad.code === 2, 'subprocess unknown command should exit 2');
  assertContains(bad.stderr, "unknown command 'frobnicate'");
});

// ---------------------- what a command line may carry (B72) ----------------------

test('cli: a flag the command does not read is refused, naming whose it is', async () => {
  const cases: [string[], string][] = [
    // `--check` is generate's: this applied every pending migration.
    [
      ['migrate', '--check'],
      'cosmo migrate: --check is not a migrate option (generate and subscription-setup take it)',
    ],
    // …and this wrote the base file it was asked to leave alone.
    [
      ['pull', '--dry-run'],
      'cosmo pull: --dry-run is not a pull option (migrate takes it)',
    ],
    [
      ['migrate', 'baseline', '--dry-run'],
      'cosmo migrate baseline: --dry-run is not a migrate baseline option (migrate takes it)',
    ],
    [
      ['migrate', 'status', '--force'],
      'cosmo migrate status: --force is not a migrate status option (pull, migrate baseline and migrate reset take it)',
    ],
    [
      ['generate', '--schema', 'public'],
      'cosmo generate: --schema is not a generate option (pull, migrate and migrate reset take it)',
    ],
    [
      ['seed', '--publication', 'cosmo'],
      'cosmo seed: --publication is not a seed option (generate, subscription-setup, migrate, migrate reset and relay take it)',
    ],
    [
      ['relay', '--narrow'],
      'cosmo relay: --narrow is not a relay option (subscription-setup takes it)',
    ],
  ];
  for (const [args, message] of cases) {
    const result = await runCli(args);
    assert(result.code === 2, `exit code for ${args.join(' ')}`);
    assertContains(result.err, message);
  }
  // `--url` and `--config` are every command's: generate opens no
  // connection and ignores the flag, as it ignores `cosmo.json#url`.
  const dir = makeProjectDir();
  const general = await runCli([
    'generate',
    '--url',
    'postgres://nobody@127.0.0.1:9/nowhere',
    '--config',
    'nowhere.json',
  ], { cwd: dir });
  assertContains(general.err, 'cosmo: config not found:');
  rmSync(dir, { recursive: true });
});

test('cli: a single-value flag given twice is refused, and nothing else repeated is', async () => {
  const twice = await runCli([
    'pull',
    '--url',
    'postgres://a:first@127.0.0.1:9/a',
    '--url',
    'postgres://b:second@127.0.0.1:9/b',
  ]);
  assert(twice.code === 2, 'exit code');
  // The second used to replace the first in silence.
  assertContains(twice.err, 'cosmo pull: --url given twice — pass it once');
  assert(!twice.err.includes('first'), 'the URLs are not repeated');
  // A repeatable flag and a repeated switch lose nothing: past the check,
  // this fails on the missing URL.
  const dir = makeProjectDir();
  const repeated = await runCli(
    ['pull', '--schema', 'a', '--schema', 'b', '--split', '--split'],
    { cwd: dir, env: { DATABASE_URL: undefined } },
  );
  assertContains(repeated.err, 'no connection URL');
  rmSync(dir, { recursive: true });
});

test('cli: a positional the command does not take is refused', async () => {
  const cases: [string[], string][] = [
    [['pull', 'models'], "cosmo pull: unexpected argument 'models'"],
    [
      ['generate', 'src/models.ts'],
      "cosmo generate: unexpected argument 'src/models.ts'",
    ],
    [
      ['subscription-setup', 'cosmo'],
      "cosmo subscription-setup: unexpected argument 'cosmo'",
    ],
    [['relay', 'start'], "cosmo relay: unexpected argument 'start'"],
    [['seed', 'a.ts', 'b.ts'], "cosmo seed: unexpected argument 'b.ts'"],
    [
      ['migrate', 'new', 'add_users', 'now'],
      "cosmo migrate new: unexpected argument 'now'",
    ],
    [
      ['migrate', 'status', 'all'],
      "cosmo migrate status: unexpected argument 'all'",
    ],
    // The spelling docs/live-queries.md printed: `posts` was never set FULL.
    [
      ['subscription-setup', '--replica-identity-full', 'comments', 'posts'],
      "cosmo subscription-setup: unexpected argument 'posts' (--replica-identity-full takes one value — repeat it for each)",
    ],
    // An unknown subcommand is named before its flags are judged against
    // the wrong table.
    [
      ['migrate', 'frob', '--check'],
      "cosmo migrate: unknown subcommand 'frob' (status, new, baseline, reset)",
    ],
  ];
  for (const [args, message] of cases) {
    const result = await runCli(args);
    assert(result.code === 2, `exit code for ${args.join(' ')}`);
    assertContains(result.err, message);
  }
});

test('cli: --publication is a name the replication stream can read', async () => {
  const result = await runCli(['subscription-setup', '--publication', 'MyPub']);
  assert(result.code === 2, 'exit code');
  assertContains(
    result.err,
    'cosmo: --publication "MyPub" is not a name the replication stream can read: use lowercase letters, digits and underscores, 1–63 characters',
  );
});

test('cli: subscription-setup refuses two requests it can answer only one of', async () => {
  const cases: [string[], string][] = [
    [['--drop-slot', 'old', '--narrow'], '--narrow would be ignored'],
    [['--drop-slot', 'old', '--all-tables'], '--all-tables would be ignored'],
    [
      ['--drop-slot', 'old', '--tenant-key', 'org_id'],
      '--tenant-key would be ignored',
    ],
    [
      ['--drop-slot', 'old', '--replica-identity-full', 'users'],
      '--replica-identity-full would be ignored',
    ],
  ];
  for (const [flags, fragment] of cases) {
    const result = await runCli(['subscription-setup', ...flags]);
    assert(result.code === 2, `exit code for ${flags.join(' ')}`);
    assertContains(
      result.err,
      `cosmo subscription-setup: --drop-slot drops the slot and does nothing else, so ${fragment} — run them separately`,
    );
  }
  const both = await runCli(['subscription-setup', '--narrow', '--all-tables']);
  assert(both.code === 2, 'exit code');
  assertContains(
    both.err,
    'cosmo subscription-setup: --narrow and --all-tables ask for opposite publications',
  );
});

test('cli: the connection URL is a Postgres URL, named by where it came from', async () => {
  const dir = makeProjectDir();
  const run = (args: string[], env: Record<string, string | undefined> = {}) =>
    runCli(['pull', ...args], {
      cwd: dir,
      env: { DATABASE_URL: undefined, ...env },
    });
  // Empty, it connected as the operating-system user to the default
  // database and failed as a login.
  let result = await run(['--url', '']);
  assertContains(result.err, 'cosmo: the connection URL from --url is empty');
  result = await run([], { DATABASE_URL: '' });
  assertContains(
    result.err,
    'cosmo: the connection URL from $DATABASE_URL is empty',
  );
  // Any scheme was dialled as Postgres: this one failed as a DNS lookup.
  result = await run(['--url', 'mysql://root:secret@db.invalid/app']);
  assertContains(
    result.err,
    'cosmo: the connection URL from --url has the scheme mysql:// — cosmo connects to Postgres, with postgres:// or postgresql://',
  );
  assert(!result.err.includes('secret'), 'the URL is never repeated');
  result = await run([], { DATABASE_URL: 'localhost' });
  assertContains(
    result.err,
    'cosmo: the connection URL from $DATABASE_URL is not a postgres:// or postgresql:// URL',
  );
  // A URL the driver's own parse throws on was printed whole, password
  // included (B156).
  for (
    const [args, env, source] of [
      [
        ['--url', 'postgres://postgres:PWSECRET@127.0.0.1:notaport/x'],
        {},
        '--url',
      ],
      [[], { DATABASE_URL: 'postgres://u:PWSECRET@h:bad/x' }, '$DATABASE_URL'],
    ] as const
  ) {
    result = await run([...args], env);
    assertContains(
      result.err,
      `cosmo: the connection URL from ${source} is not a URL the driver can read — check the host, the port and any %-escapes`,
    );
    assert(!result.err.includes('PWSECRET'), `repeated: ${result.err}`);
  }
  writeFileSync(
    join(dir, 'cosmo.json'),
    JSON.stringify({ url: 'redis://cache/0' }),
  );
  result = await run([]);
  assertContains(result.err, 'from cosmo.json url has the scheme redis://');
  writeFileSync(
    join(dir, 'cosmo.json'),
    JSON.stringify({ url: 'env:COSMO_TEST_B72_URL' }),
  );
  result = await run([], { COSMO_TEST_B72_URL: 'http://db/app' });
  assertContains(
    result.err,
    'from env:COSMO_TEST_B72_URL (cosmo.json url) has the scheme http://',
  );
  rmSync(dir, { recursive: true });
});
