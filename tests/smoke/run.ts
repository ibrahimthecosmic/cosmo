// The CLI smoke (backlog B352): every command a project runs, as a process,
// from a project whose path holds a space, `#`, `%` and `ü`, against a
// fresh database. CI runs it on macOS and Windows (os-smoke.yml) — on
// Windows with `core.autocrlf=true`, so the committed artifacts, entry file
// and migrations are checked out CRLF, and a migration that starts with a
// BOM keeps it. Linux runs it too, as a check that the committed artifacts
// are current.
//
//   COSMO_SMOKE_ADMIN_URL=postgres://… deno run -A tests/smoke/run.ts
//
// The order matters: `generate --check` first, over the artifacts exactly as
// checked out (B346), then pull → generate → `--check` again over what this
// machine wrote, then the seed through a client the command builds.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import process from 'node:process';
import postgres from 'postgres';

const here = dirname(fileURLToPath(import.meta.url));
const project = join(here, 'cosmo smoke #1 %41 ü');
const cli = join(here, '..', '..', 'src', 'cli', 'main.ts');
const admin = process.env.COSMO_SMOKE_ADMIN_URL ??
  'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const database = 'cosmo_smoke';

const url = new URL(admin);
url.pathname = `/${database}`;

const sql = postgres(admin, { max: 1, onnotice: () => {} });
try {
  await sql.unsafe(`drop database if exists ${database} with (force)`);
  await sql.unsafe(`create database ${database}`);
} finally {
  await sql.end();
}

/** One CLI command in the project directory; exits the smoke on failure. */
function cosmo(...args: string[]): string {
  const run = spawnSync(process.execPath, ['run', '-A', cli, ...args], {
    cwd: project,
    env: { ...process.env, COSMO_SMOKE_URL: url.href },
    encoding: 'utf8',
  });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  console.log(`$ cosmo ${args.join(' ')}\n${output.trimEnd()}`);
  if (run.status !== 0) {
    console.error(`cosmo ${args.join(' ')} exited ${run.status}`);
    process.exit(1);
  }
  return output;
}

/** The output must say `fragment`. */
function says(output: string, fragment: string): void {
  if (output.includes(fragment)) return;
  console.error(`expected the output to say: ${fragment}`);
  process.exit(1);
}

says(cosmo('migrate', '--no-pull'), 'applied 20261007000100');
says(cosmo('generate', '--check'), 'is current');
cosmo('pull');
cosmo('generate');
says(cosmo('generate', '--check'), 'is current');
says(cosmo('migrate', 'status'), '2 applied');
cosmo('seed');
console.log('cosmo smoke: ok');
