// `cosmo.json` e2e (specs/cli.md): upward search, --config override,
// validation errors, `env:` URL indirection, flag-over-config precedence,
// and the publication name reaching the client through the artifact
// (backlog B48).
import { test } from '../runtime.ts';
import { createClient } from '../../src/mod.ts';
import {
  mkdirSync,
  readdirSync,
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
  assert(result.code === 2, 'missing config exit code');
  assertContains(result.err, 'cosmo: config not found:');
  rmSync(dir, { recursive: true });
});

test('config: invalid JSON errors', async () => {
  const dir = makeProjectDir();
  writeConfig(dir, '{ not json');
  const result = await runCli(['pull'], { cwd: dir });
  assert(result.code === 2, 'invalid json exit code');
  assertContains(result.err, 'invalid JSON in');
  rmSync(dir, { recursive: true });
});

test('config: a BOM before the JSON is not content (B348)', async () => {
  const dir = makeProjectDir();
  // PowerShell 5's `Set-Content -Encoding UTF8` writes one; it used to be an
  // invisible "Unexpected token" in an invalid-JSON error.
  writeConfig(dir, '\ufeff{ "nope": 1 }');
  const result = await runCli(['pull'], { cwd: dir });
  assert(result.code === 2, 'usage exit code');
  assert(!result.err.includes('invalid JSON'), result.err);
  assertContains(result.err, 'nope');
  rmSync(dir, { recursive: true });
});

test('config: non-object JSON errors', async () => {
  const dir = makeProjectDir();
  for (const bad of ['[1, 2]', '"url"', 'null']) {
    writeConfig(dir, bad);
    const result = await runCli(['pull'], { cwd: dir });
    assert(result.code === 2, `non-object exit code for ${bad}`);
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
    [{ tenantKey: 5 }, '"tenantKey"'],
    [{ tenantKey: '' }, '"tenantKey"'],
    [{ pull: ['x'] }, '"pull"'],
    [{ pull: { exclude: 'x' } }, '"pull.exclude"'],
    [{ pull: { exclude: [''] } }, '"pull.exclude"'],
    [{ pull: { exclude: [5] } }, '"pull.exclude"'],
    [{ relay: 'yes' }, '"relay"'],
    [{ relay: { listen: 7433 } }, '"relay.listen"'],
    [{ relay: { slot: {} } }, '"relay.slot"'],
    [{ relay: { token: 5 } }, '"relay.token"'],
    [{ relay: { replayBytes: '64M' } }, '"relay.replayBytes"'],
    [{ relay: { socketBytes: 0 } }, '"relay.socketBytes"'],
    [{ relay: { txBytes: -1 } }, '"relay.txBytes"'],
    // specs/relay-ha.md keys
    [{ relay: { ha: 'yes' } }, '"relay.ha"'],
    [{ relay: { acquireInterval: 0 } }, '"relay.acquireInterval"'],
    [{ relay: { grace: 1.5 } }, '"relay.grace"'],
    [{ relay: { takeoverGrace: '10s' } }, '"relay.takeoverGrace"'],
    [{ relay: { stallTimeout: null } }, '"relay.stallTimeout"'],
    [{ relay: { priority: 1.5 } }, '"relay.priority"'],
    [{ relay: { priority: 'high' } }, '"relay.priority"'],
    [{ relay: { failbackAfter: -1 } }, '"relay.failbackAfter"'],
    [{ relay: { failbackAfter: '30s' } }, '"relay.failbackAfter"'],
    // Past what a timer keeps, a duration fired at once (B385).
    [{ relay: { stallTimeout: 2 ** 31 } }, '"relay.stallTimeout"'],
    [{ relay: { failbackAfter: 2 ** 31 } }, '"relay.failbackAfter"'],
    [{ relay: { stepDownHold: 2 ** 31 } }, '"relay.stepDownHold"'],
  ];
  for (const [config, needle] of cases) {
    writeConfig(dir, config);
    const result = await runCli(['pull'], { cwd: dir });
    assert(result.code === 2, `exit code for ${JSON.stringify(config)}`);
    assertContains(result.err, `invalid value for ${needle}`);
  }
  rmSync(dir, { recursive: true });
});

test('config: blank, oversized and out-of-range values are refused by name (B417–B419)', async () => {
  const dir = makeProjectDir();
  const blank = (key: string) =>
    `invalid value for "${key}": it is blank — leave the key out for its default`;
  const cases: [unknown, string][] = [
    // An empty project was an identity of its own, not "unset" (B419).
    [{ project: '' }, blank('project')],
    [{ project: '  ' }, blank('project')],
    [{ import: '' }, blank('import')],
    [{ metadata: ' ' }, blank('metadata')],
    [{ tenantKey: ' ' }, blank('tenantKey')],
    [{ migrations: { dir: '' } }, blank('migrations.dir')],
    [{ models: { base: '' } }, blank('models.base')],
    [{ models: { entry: ' ' } }, blank('models.entry')],
    [{ subscription: { tenantKey: '' } }, blank('subscription.tenantKey')],
    [{ relay: { listen: '' } }, blank('relay.listen')],
    [{ relay: { slot: ' ' } }, blank('relay.slot')],
    [{ pull: { exclude: [' '] } }, 'invalid value for "pull.exclude"'],
    // Truncated by the server to 63 bytes: two configs alike that far
    // shared one ledger.
    [
      { migrations: { table: 't'.repeat(64) } },
      `invalid value for "migrations.table": it is 64 bytes, past Postgres's 63-byte identifier limit`,
    ],
    // Past INT_MAX the server refused it at the first file (B418).
    [
      { migrations: { lockTimeout: 3e9 } },
      'invalid value for "migrations.lockTimeout"',
    ],
    [
      { migrations: { statementTimeout: 2 ** 31 } },
      'invalid value for "migrations.statementTimeout"',
    ],
    // Past nine digits a relay advertised a label no peer parses (B417).
    [{ relay: { priority: 1e9 } }, 'invalid value for "relay.priority"'],
    [{ relay: { priority: -1e10 } }, 'invalid value for "relay.priority"'],
    // `env:` with no name threw a raw TypeError at exit 4 (B418).
    [{ url: 'env:' }, '"url" is env: with no variable name — write env:<NAME>'],
    [
      { relay: { token: 'env: ' } },
      '"relay.token" is env: with no variable name',
    ],
  ];
  for (const [config, needle] of cases) {
    writeConfig(dir, config);
    const result = await runCli(['pull'], {
      cwd: dir,
      env: { DATABASE_URL: undefined },
    });
    assert(result.code === 2, `exit code for ${JSON.stringify(config)}`);
    assertContains(result.err, needle);
  }
  // The edges themselves are taken.
  for (
    const config of [
      { migrations: { table: 't'.repeat(63), lockTimeout: 2 ** 31 - 1 } },
      { relay: { priority: 999_999_999 } },
      { relay: { priority: -999_999_999 } },
    ]
  ) {
    writeConfig(dir, config);
    const result = await runCli(['pull'], {
      cwd: dir,
      env: { DATABASE_URL: undefined },
    });
    assertContains(result.err, 'no connection URL');
  }
  rmSync(dir, { recursive: true });
});

test('config: tenantKey implies subscription.tenantKey, and a second column is refused (B260)', async () => {
  const dir = makeProjectDir();
  const path = writeConfig(dir, {
    tenantKey: 'workspace_id',
    subscription: { tenantKey: 'org_id' },
  });
  const result = await runCli(['pull'], { cwd: dir });
  assert(result.code === 2, 'exit code');
  assertContains(
    result.err,
    `cosmo: ${path}: tenantKey "workspace_id" and subscription.tenantKey "org_id" name different columns — tenantKey implies subscription.tenantKey; keep one`,
  );
  // The same column twice is the same scope.
  writeConfig(dir, {
    tenantKey: 'workspace_id',
    subscription: { tenantKey: 'workspace_id' },
  });
  const same = await runCli(['pull'], { cwd: dir });
  assert(
    !same.err.includes('name different columns'),
    `same column: ${same.err}`,
  );
  rmSync(dir, { recursive: true });
});

test('config: an unknown key is named at any depth, with the nearest one (B72)', async () => {
  const dir = makeProjectDir();
  const cases: [unknown, string][] = [
    // Every known key was checked and nothing looked at the rest: this sent
    // `pull` to stdout and wrote nothing, at exit 0.
    [
      { model: { base: 'db/models.base.ts' } },
      'unknown key "model" (did you mean "models"?)',
    ],
    [
      { metadat: 'out/cosmo.metadata.ts' },
      'unknown key "metadat" (did you mean "metadata"?)',
    ],
    [{ constructor: 1 }, 'unknown key "constructor"'],
    [
      { models: { bse: 'db/models.base.ts' } },
      'unknown key "models.bse" (did you mean "models.base"?)',
    ],
    [
      { subscription: { tenant_key: 'org_id' } },
      'unknown key "subscription.tenant_key" (did you mean "subscription.tenantKey"?)',
    ],
    [
      { migrations: { tabel: 'ledger' } },
      'unknown key "migrations.tabel" (did you mean "migrations.table"?)',
    ],
    [
      { relay: { slt: 'cosmo_relay' } },
      'unknown key "relay.slt" (did you mean "relay.slot"?)',
    ],
    // Renamed before 1.0 (B326): the old spelling points at the new one.
    [
      { relay: { stallTimeoutMs: 30000 } },
      '"relay.stallTimeoutMs" is now "relay.stallTimeout" — duration options are bare, in milliseconds, as migrations.lockTimeout and the --stall-timeout flag are',
    ],
    [
      { relay: { failbackAfterMs: 0 } },
      '"relay.failbackAfterMs" is now "relay.failbackAfter"',
    ],
  ];
  for (const [config, needle] of cases) {
    const path = writeConfig(dir, config);
    const result = await runCli(['pull'], { cwd: dir });
    assert(result.code === 2, `exit code for ${JSON.stringify(config)}`);
    assertContains(result.err, `cosmo: ${path}: ${needle}`);
  }
  assert(readdirSync(dir).length === 1, 'nothing but the config written');
  rmSync(dir, { recursive: true });
});

test('config: a publication is a name the replication stream can read (B72)', async () => {
  const dir = makeProjectDir();
  // The stream reads the name unquoted, where every other statement quotes
  // it: `MyPub` was looked for as `mypub`, `a,b` as `a`.
  for (const publication of ['MyPub', 'a,b', "it's", 'p'.repeat(64), '']) {
    const path = writeConfig(dir, { publication });
    const result = await runCli(['subscription-setup'], { cwd: dir });
    assert(result.code === 2, `exit code for ${JSON.stringify(publication)}`);
    assertContains(
      result.err,
      `cosmo: ${path}: publication ${
        JSON.stringify(publication)
      } is not a name the replication stream can read: use lowercase letters, digits and underscores, 1–63 characters`,
    );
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
    assert(result.code === 2, 'unset env indirection exit code');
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
    // The data sits beside the module that imports it…
    assertContains(
      readFileSync(join(dir, 'out', 'cosmo.metadata.json'), 'utf8'),
      '"table": "gadgets",',
    );
    assertContains(
      metadataText,
      "import data from './cosmo.metadata.json' with { type: 'json' };",
    );
    // …and the Models re-export points back up out of the metadata directory.
    assertContains(metadataText, "from '../db/models.ts';");
    rmSync(dir, { recursive: true });
  });
});

// `Loose` in this file is the generic client handle: these projects have no
// generated types, so the model surface is reached dynamically.
// deno-lint-ignore no-explicit-any
type Loose = any;

/** Watch a subscription: the initial answer is unconditional, so a
 * transport failure (a publication the client cannot find) arrives as an
 * `error` event *after* the first `data` — never race the two. */
function watch(sub: Loose) {
  const errors: Error[] = [];
  let waiter: (() => void) | undefined;
  sub.on('error', (error: Error) => {
    errors.push(error);
    waiter?.();
  });
  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    data(timeoutMs = 8000): Promise<void> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timed out waiting for data')),
          timeoutMs,
        );
        sub.on('data', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    /** The first transport error's message, waited for. */
    async error(timeoutMs = 8000): Promise<string> {
      if (errors.length === 0) {
        await Promise.race([
          new Promise<void>((resolve) => {
            waiter = resolve;
          }),
          settle(timeoutMs),
        ]);
      }
      return errors[0]?.message ?? '(no error)';
    },
    /** Assert the subscription stayed clean for `ms`. */
    async quiet(ms = 400): Promise<void> {
      await settle(ms);
      if (errors.length > 0) throw errors[0];
    },
  };
}

test('config: the publication name reaches the client (backlog B48)', async () => {
  // A project whose publication is not called 'cosmo' — the shape that used
  // to pass the whole CLI pipeline and then fail at runtime, because
  // `createClient` never saw `cosmo.json` and defaulted to 'cosmo'.
  const sql = `${SMALL_SQL}\nCREATE PUBLICATION app_pub FOR TABLE gadgets;`;
  await withDatabase('config_pub', sql, async (url) => {
    const dir = makeProjectDir();
    writeConfig(dir, {
      url,
      publication: 'app_pub',
      models: { base: 'db/models.base.ts', entry: 'db/models.ts' },
      metadata: 'out/cosmo.metadata.ts',
      import: importSourceFor(join(dir, 'db')),
    });
    const pulled = await runCli(['pull'], { cwd: dir });
    assert(pulled.code === 0, `pull failed: ${pulled.err}`);
    const generated = await runCli(['generate'], { cwd: dir });
    assert(generated.code === 0, `generate failed: ${generated.err}`);

    // `generate` records the configured name in the artifact.
    const mdPath = join(dir, 'out', 'cosmo.metadata.ts');
    assertContains(
      readFileSync(join(dir, 'out', 'cosmo.metadata.json'), 'utf8'),
      '"publication": "app_pub",',
    );

    // The client is told nothing about the publication and still finds it:
    // one name, configured once.
    const { metadata } = await import(`file://${mdPath}`);
    const client = createClient({
      connection: url,
      metadata,
      subscribe: { throttle: 30 },
    }) as Loose;
    const live = watch(client.gadget.findMany({ subscribe: true }));
    await live.data();
    await live.quiet();
    await client.$disconnect();

    // The explicit option still overrides it — and the error then names the
    // name that was actually looked for, which the reported symptom did not:
    // it advised creating a second publication called 'cosmo'.
    const overridden = createClient({
      connection: url,
      metadata,
      subscribe: { throttle: 30, publication: 'nowhere' },
    }) as Loose;
    const broken = watch(overridden.gadget.findMany({ subscribe: true }));
    await broken.data();
    const message = await broken.error();
    assertContains(message, 'publication "nowhere" does not exist');
    assertContains(message, 'cosmo subscription-setup --publication nowhere');
    await overridden.$disconnect();
    rmSync(dir, { recursive: true });
  });
});

test('config: no configured publication leaves the artifact silent', async () => {
  await withDatabase('config_nopub', SMALL_SQL, async (url) => {
    const dir = makeProjectDir();
    writeConfig(dir, {
      url,
      models: { base: 'db/models.base.ts', entry: 'db/models.ts' },
      metadata: 'out/cosmo.metadata.ts',
      import: importSourceFor(join(dir, 'db')),
    });
    assert((await runCli(['pull'], { cwd: dir })).code === 0, 'pull');
    assert((await runCli(['generate'], { cwd: dir })).code === 0, 'generate');
    const text = readFileSync(join(dir, 'out', 'cosmo.metadata.json'), 'utf8');
    // The field is absent, not 'cosmo': the artifact never claims a name the
    // project did not choose, so an existing artifact is not drift.
    assert(!text.includes('"publication"'), 'no publication key');
    // …and the flag can still supply one without a config entry.
    const flagged = await runCli(['generate', '--publication', 'from_flag'], {
      cwd: dir,
    });
    assert(flagged.code === 0, `generate --publication failed: ${flagged.err}`);
    assertContains(
      readFileSync(join(dir, 'out', 'cosmo.metadata.json'), 'utf8'),
      '"publication": "from_flag",',
    );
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
