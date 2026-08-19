// Shared harness for the e2e suite: drives the CLI through `main()`
// in-process (so `deno test --coverage` sees every line) against a real
// Postgres, one scratch database per test file.
import postgres from 'postgres';
import { relative } from 'node:path';
import { main } from '../../src/cli/main.ts';

export const ADMIN_URL = Deno.env.get('COSMO_TEST_ADMIN_URL') ??
  'postgres://postgres:postgres@127.0.0.1:5432/postgres';

export interface RunResult {
  code: number;
  /** console.log output, joined. */
  out: string;
  /** console.error output, joined. */
  err: string;
}

/** Run the CLI in-process with captured console + controlled cwd/env. */
export async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const prevLog = console.log;
  const prevError = console.error;
  const prevCwd = Deno.cwd();
  const prevEnv = new Map<string, string | undefined>();
  console.log = (...parts: unknown[]) => out.push(parts.join(' '));
  console.error = (...parts: unknown[]) => err.push(parts.join(' '));
  try {
    if (options.cwd !== undefined) Deno.chdir(options.cwd);
    for (const [name, value] of Object.entries(options.env ?? {})) {
      prevEnv.set(name, Deno.env.get(name));
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
    const code = await main(args);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = prevLog;
    console.error = prevError;
    Deno.chdir(prevCwd);
    for (const [name, value] of prevEnv) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

/** Create a scratch database, load `fixtureSql` into it, hand its URL to
 * `fn`, and drop it afterwards. */
export async function withDatabase(
  name: string,
  fixtureSql: string | undefined,
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const dbName = `cosmo_e2e_${name}`;
  const admin = postgres(ADMIN_URL, { prepare: false });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
    if (fixtureSql !== undefined) {
      const db = postgres(url, { prepare: false });
      try {
        await db.unsafe(fixtureSql);
      } finally {
        await db.end();
      }
    }
    try {
      await fn(url);
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

export function readFixtureSql(): string {
  return Deno.readTextFileSync(
    new URL('./fixture.sql', import.meta.url),
  );
}

/** A scratch project directory (auto-created under the system temp dir). */
export function makeProjectDir(): string {
  return Deno.makeTempDirSync({ prefix: 'cosmo_e2e_' });
}

/** The import specifier emitted files should use to reach the repo's type
 * layer from `dir` (tests can't resolve the package name `cosmo`). */
export function importSourceFor(dir: string): string {
  const target = new URL('../../src/types/mod.ts', import.meta.url).pathname;
  const rel = relative(dir, target).replaceAll('\\', '/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/** Run a deno subcommand (check / fmt --check) on files, returning success.
 * Used to assert emitted code type-checks and is fmt-clean untouched. */
export async function denoTool(
  args: string[],
): Promise<{ ok: boolean; output: string }> {
  const command = new Deno.Command(Deno.execPath(), {
    args,
    stdout: 'piped',
    stderr: 'piped',
    env: { NO_COLOR: '1' },
  });
  const result = await command.output();
  const output = new TextDecoder().decode(result.stdout) +
    new TextDecoder().decode(result.stderr);
  return { ok: result.success, output };
}

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

export function assertContains(
  haystack: string,
  needle: string,
): void {
  if (!haystack.includes(needle)) {
    throw new Error(
      `expected output to contain ${JSON.stringify(needle)}, got:\n${haystack}`,
    );
  }
}
