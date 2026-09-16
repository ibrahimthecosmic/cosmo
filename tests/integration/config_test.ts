// `cosmo.json` e2e (specs/cli.md): upward search, --config override,
// validation errors, `env:` URL indirection, and flag-over-config
// precedence.
import { test } from '../runtime.ts';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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

function writeConfig(dir: string, config: unknown, name = 'cosmo.json') {
  const path = join(dir, name);
  writeFileSync(
    path,
    typeof config === 'string' ? config : JSON.stringify(config, null, 2),
  );
  return path;
}

test('config: found by upward search, paths resolve against it', async () => {
  await withDatabase('config_search', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    const nested = join(dir, 'packages', 'app');
    mkdirSync(nested, { recursive: true });
    writeConfig(dir, {
      url,
      models: { base: 'db/models.base.ts', entry: 'db/models.ts' },
    });
    const result = await runCli(['pull'], { cwd: nested });
    assert(result.code === 0, `pull failed: ${result.err}`);
    // Relative config paths land next to the config, not the cwd.
    assertContains(
      readFileSync(join(dir, 'db', 'models.base.ts'), 'utf8'),
      'export interface GadgetsBase {',
    );
    assert(
      statSync(join(dir, 'db', 'models.ts')).isFile(),
      'entry scaffolded',
    );
    rmSync(dir, { recursive: true });
  });
});

test('config: --config overrides the search (absolute + relative)', async () => {
  await withDatabase('config_flag', SMALL_SQL, async (url) => {
    const configDir = makeProjectDir();
    const cwd = makeProjectDir();
    const path = writeConfig(configDir, {
      url,
      models: { base: 'out/models.base.ts' },
    }, 'custom.json');
    // Absolute path.
    let result = await runCli(['pull', '--config', path], { cwd });
    assert(result.code === 0, `absolute --config failed: ${result.err}`);
    assert(
      statSync(join(configDir, 'out', 'models.base.ts')).isFile(),
      'base written next to config',
    );
    // Relative path resolves against cwd.
    writeConfig(cwd, { url }, 'other.json');
    result = await runCli(['pull', '--config', 'other.json'], { cwd });
    assert(result.code === 0, `relative --config failed: ${result.err}`);
    assertContains(result.out, 'export interface GadgetsBase {');
    rmSync(configDir, { recursive: true });
    rmSync(cwd, { recursive: true });
  });
});

test('config: --config pointing nowhere errors', async () => {
  const dir = makeProjectDir();
  const result = await runCli(['pull', '--config', 'missing.json'], {
    cwd: dir,
  });
  assert(result.code === 1, 'missing config exit code');
  assertContains(result.err, 'cosmo: config not found:');
  rmSync(dir, { recursive: true });
});

test('config: invalid JSON errors', async () => {
  const dir = makeProjectDir();
  writeConfig(dir, '{ not json');
  const result = await runCli(['pull'], { cwd: dir });
  assert(result.code === 1, 'invalid json exit code');
  assertContains(result.err, 'invalid JSON in');
  rmSync(dir, { recursive: true });
});

test('config: non-object JSON errors', async () => {
  const dir = makeProjectDir();
  for (const bad of ['[1, 2]', '"url"', 'null']) {
    writeConfig(dir, bad);
    const result = await runCli(['pull'], { cwd: dir });
    assert(result.code === 1, `non-object exit code for ${bad}`);
    assertContains(result.err, 'must contain a JSON object');
  }
  rmSync(dir, { recursive: true });
});

test('config: wrongly-typed keys error by name', async () => {
  const dir = makeProjectDir();
  const cases: [unknown, string][] = [
    [{ url: 5 }, '"url"'],
    [{ metadata: false }, '"metadata"'],
    [{ publication: [] }, '"publication"'],
    [{ import: {} }, '"import"'],
    [{ models: 'models.ts' }, '"models"'],
    [{ models: ['a'] }, '"models"'],
    [{ models: { base: 5 } }, '"models.base"'],
    [{ models: { entry: {} } }, '"models.entry"'],
    [{ subscription: 'org_id' }, '"subscription"'],
    [{ subscription: null }, '"subscription"'],
    [{ subscription: { tenantKey: 5 } }, '"subscription.tenantKey"'],
    [{ relay: 'yes' }, '"relay"'],
    [{ relay: { listen: 7433 } }, '"relay.listen"'],
    [{ relay: { slot: {} } }, '"relay.slot"'],
    [{ relay: { token: 5 } }, '"relay.token"'],
    [{ relay: { replayBytes: '64M' } }, '"relay.replayBytes"'],
    [{ relay: { socketBytes: 0 } }, '"relay.socketBytes"'],
    // specs/relay-ha.md keys
    [{ relay: { ha: 'yes' } }, '"relay.ha"'],
    [{ relay: { acquireIntervalMs: 0 } }, '"relay.acquireIntervalMs"'],
    [{ relay: { graceMs: 1.5 } }, '"relay.graceMs"'],
    [{ relay: { takeoverGraceMs: '10s' } }, '"relay.takeoverGraceMs"'],
    [{ relay: { stallTimeoutMs: null } }, '"relay.stallTimeoutMs"'],
  ];
  for (const [config, needle] of cases) {
    writeConfig(dir, config);
    const result = await runCli(['pull'], { cwd: dir });
    assert(result.code === 1, `exit code for ${JSON.stringify(config)}`);
    assertContains(result.err, `invalid value for ${needle}`);
  }
  rmSync(dir, { recursive: true });
});

test('config: env: URL indirection', async () => {
  await withDatabase('config_env', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    writeConfig(dir, { url: 'env:COSMO_TEST_URL_INDIR' });
    // Set: the pull reads the URL through the env var.
    let result = await runCli(['pull'], {
      cwd: dir,
      env: { COSMO_TEST_URL_INDIR: url },
    });
    assert(result.code === 0, `env: indirection failed: ${result.err}`);
    assertContains(result.out, 'export interface GadgetsBase {');
    // Unset: a loud, named error — not a fallthrough to DATABASE_URL.
    result = await runCli(['pull'], {
      cwd: dir,
      env: { COSMO_TEST_URL_INDIR: undefined, DATABASE_URL: url },
    });
    assert(result.code === 1, 'unset env indirection exit code');
    assertContains(
      result.err,
      'config url points at env:COSMO_TEST_URL_INDIR, which is not set',
    );
    rmSync(dir, { recursive: true });
  });
});

test('config: absolute paths pass through untouched', async () => {
  await withDatabase('config_abs', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    const absBase = join(dir, 'elsewhere', 'models.base.ts');
    writeConfig(dir, { url, models: { base: absBase } });
    const result = await runCli(['pull'], { cwd: dir });
    assert(result.code === 0, `pull failed: ${result.err}`);
    assertContains(
      readFileSync(absBase, 'utf8'),
      'export interface GadgetsBase {',
    );
    rmSync(dir, { recursive: true });
  });
});

test('config: generate runs fully config-driven', async () => {
  await withDatabase('config_gen', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    writeConfig(dir, {
      url,
      models: { base: 'db/models.base.ts', entry: 'db/models.ts' },
      metadata: 'out/cosmo.metadata.ts',
      import: importSourceFor(join(dir, 'db')),
    });
    const pulled = await runCli(['pull'], { cwd: dir });
    assert(pulled.code === 0, `pull failed: ${pulled.err}`);
    // No flags at all: entry, base, metadata, and import all from the config.
    const result = await runCli(['generate'], { cwd: dir });
    assert(result.code === 0, `generate failed: ${result.err}\n${result.out}`);
    const metadataText = readFileSync(
      join(dir, 'out', 'cosmo.metadata.ts'),
      'utf8',
    );
    assertContains(metadataText, "table: 'gadgets',");
    // The Models re-export points back up out of the metadata directory.
    assertContains(metadataText, "from '../db/models.ts';");
    rmSync(dir, { recursive: true });
  });
});

test('config: --url flag beats the config url', async () => {
  await withDatabase('config_prec', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    writeConfig(dir, {
      url: 'postgres://nobody:wrong@127.0.0.1:9/nowhere?connect_timeout=2',
    });
    const result = await runCli(['pull', '--url', url], { cwd: dir });
    assert(result.code === 0, `flag-over-config failed: ${result.err}`);
    assertContains(result.out, 'export interface GadgetsBase {');
    rmSync(dir, { recursive: true });
  });
});
