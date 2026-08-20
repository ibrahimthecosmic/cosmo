// `cosmo` CLI surface e2e: help/usage, arg errors, URL resolution defaults,
// the ad-hoc stdout modes, and one real subprocess run for the `isMain`
// entry block (in-process runs cover everything else for coverage).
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

Deno.test('cli: --help prints usage and exits 0', async () => {
  const result = await runCli(['--help']);
  assert(result.code === 0, 'help exit code');
  assertContains(result.out, 'Usage:');
  assertContains(result.out, 'cosmo pull');
});

Deno.test('cli: -h with a command also prints usage', async () => {
  const result = await runCli(['pull', '-h']);
  assert(result.code === 0, '-h exit code');
  assertContains(result.out, 'Usage:');
});

Deno.test('cli: no arguments prints usage and exits 1', async () => {
  const result = await runCli([]);
  assert(result.code === 1, 'no-args exit code');
  assertContains(result.out, 'Usage:');
});

Deno.test('cli: unknown command errors with usage', async () => {
  const result = await runCli(['frobnicate']);
  assert(result.code === 1, 'unknown-command exit code');
  assertContains(result.err, "unknown command 'frobnicate'");
  assertContains(result.err, 'Usage:');
});

Deno.test('cli: unknown flag errors with usage', async () => {
  const result = await runCli(['pull', '--frobnicate']);
  assert(result.code === 1, 'bad-flag exit code');
  assertContains(result.err, 'cosmo: ');
  assertContains(result.err, 'Usage:');
});

Deno.test('cli: pull with no URL anywhere errors', async () => {
  const dir = makeProjectDir();
  const result = await runCli(['pull'], {
    cwd: dir,
    env: { DATABASE_URL: undefined },
  });
  assert(result.code === 1, 'no-url exit code');
  assertContains(result.err, 'no connection URL');
  await Deno.remove(dir, { recursive: true });
});

Deno.test('cli: unreachable URL is reported as a plain error', async () => {
  const result = await runCli([
    'pull',
    '--url',
    'postgres://postgres:postgres@127.0.0.1:9/nowhere?connect_timeout=2',
  ]);
  assert(result.code === 1, 'bad-url exit code');
  assertContains(result.err, 'cosmo: ');
});

Deno.test('cli: DATABASE_URL fallback + pull stdout mode', async () => {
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
    const entries = [...Deno.readDirSync(dir)];
    assert(entries.length === 0, 'stdout mode wrote files');
    await Deno.remove(dir, { recursive: true });
  });
});

Deno.test('cli: generate stdout mode (no --metadata)', async () => {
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
    assertContains(result.out, 'export const metadata = {');
    assertContains(result.out, 'satisfies CosmoMetadata');
    assertContains(result.out, "table: 'gadgets',");
    await Deno.remove(dir, { recursive: true });
  });
});

Deno.test('cli: subprocess entry (isMain + exit code)', async () => {
  const mainPath = new URL('../../src/cli/main.ts', import.meta.url).pathname;
  const coverageDir = Deno.env.get('COSMO_COVERAGE_DIR');
  const coverageFlags = coverageDir === undefined
    ? []
    : [`--coverage=${coverageDir}`];
  const run = (args: string[]) =>
    new Deno.Command(Deno.execPath(), {
      args: ['run', '--allow-all', ...coverageFlags, mainPath, ...args],
      stdout: 'piped',
      stderr: 'piped',
      env: { NO_COLOR: '1' },
    }).output();

  const ok = await run(['--help']);
  assert(ok.success, 'subprocess --help failed');
  assertContains(new TextDecoder().decode(ok.stdout), 'Usage:');

  const bad = await run(['frobnicate']);
  assert(bad.code === 1, 'subprocess unknown command should exit 1');
  assertContains(
    new TextDecoder().decode(bad.stderr),
    "unknown command 'frobnicate'",
  );
});
