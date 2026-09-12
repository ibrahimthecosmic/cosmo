// `cosmo pull` mode e2e: --split layout (files + barrel + cache, emitted
// code stays fmt/check-clean, generate finds the split cache), --no-scaffold,
// --schema filtering, and base-only pulls.
import { test } from '../runtime.ts';
import {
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
  denoTool,
  importSourceFor,
  makeProjectDir,
  readFixtureSql,
  runCli,
  withDatabase,
} from './util.ts';

const DENO_JSON = new URL('../../deno.json', import.meta.url).pathname;

test('pull modes', async (t) => {
  await withDatabase('pull', readFixtureSql(), async (url) => {
    await t.step(
      '--split: per-model files, barrel, cache, generate',
      async () => {
        const dir = makeProjectDir();
        const base = join(dir, 'models.base.ts');
        const splitDir = join(dir, 'models.base');
        const result = await runCli([
          'pull',
          '--url',
          url,
          '--base',
          base,
          '--split',
          '--import',
          importSourceFor(splitDir),
        ]);
        assert(result.code === 0, `split pull failed: ${result.err}`);
        const files = readdirSync(splitDir).sort();
        assert(files.includes('mod.ts'), 'barrel emitted');
        assert(files.includes('enums.ts'), 'enums file emitted');
        assert(files.includes('Users.ts'), 'per-model file emitted');
        assert(files.includes('AuthUsers.ts'), 'cross-schema model emitted');
        assert(
          files.includes('models.base.meta.json'),
          'cache inside the split dir',
        );
        assert(
          !files.includes('models.base.ts') && !statSync(splitDir).isFile(),
          'no single-file base in split mode',
        );
        // Database comments become JSDoc: on the interface (multi-line, a
        // blank line kept), on a property, on an enum alias; a `*/` inside
        // the text is escaped. The fmt / check pass below proves the blocks
        // are well-formed.
        const usersText = readFileSync(join(splitDir, 'Users.ts'), 'utf8');
        assertContains(
          usersText,
          '/**\n * Registered accounts.\n *\n' +
            ' * Soft-deleted rows keep their e-mail.\n */\n' +
            'export interface UsersBase {',
        );
        assertContains(
          usersText,
          '  /** Login identity; unique, case-sensitive. */\n  email:',
        );
        assertContains(
          readFileSync(join(splitDir, 'Profiles.ts'), 'utf8'),
          '  /** Free text; a stray *\\/ must not close the block. */\n  bio:',
        );
        assertContains(
          readFileSync(join(splitDir, 'enums.ts'), 'utf8'),
          '/** Lifecycle of a payment. */\nexport type PaymentStatus',
        );
        // Comments never enter the cache (nor, downstream, the artifact).
        assert(
          !readFileSync(join(splitDir, 'models.base.meta.json'), 'utf8')
            .includes('Registered accounts'),
          'comment leaked into the cache',
        );
        // Emitted split files are fmt-clean and check-clean untouched.
        const tsFiles = files.filter((name) => name.endsWith('.ts'))
          .map((name) => join(splitDir, name));
        const check = await denoTool(['check', ...tsFiles]);
        assert(check.ok, `deno check failed:\n${check.output}`);
        const fmt = await denoTool([
          'fmt',
          '--check',
          '--config',
          DENO_JSON,
          ...tsFiles,
        ]);
        assert(fmt.ok, `deno fmt --check failed:\n${fmt.output}`);
        // generate resolves the cache inside the split dir from --base.
        const entry = join(dir, 'models.ts');
        writeFileSync(
          entry,
          `import type { ModelEntry } from '${importSourceFor(dir)}';
import type { ProfilesBase } from './models.base/mod.ts';
export interface Profiles extends ProfilesBase {}
export type Models = { profiles: ModelEntry<Profiles> };
`,
        );
        const generated = await runCli([
          'generate',
          '--entry',
          entry,
          '--base',
          base,
          '--import',
          importSourceFor(dir),
        ]);
        assert(
          generated.code === 0,
          `generate on split cache failed: ${generated.err}\n${generated.out}`,
        );
        assertContains(generated.out, "table: 'profiles',");
        rmSync(dir, { recursive: true });
      },
    );

    await t.step('--no-scaffold: entry file is not created', async () => {
      const dir = makeProjectDir();
      const base = join(dir, 'models.base.ts');
      const entry = join(dir, 'models.ts');
      const result = await runCli([
        'pull',
        '--url',
        url,
        '--base',
        base,
        '--entry',
        entry,
        '--no-scaffold',
        '--import',
        importSourceFor(dir),
      ]);
      assert(result.code === 0, `pull failed: ${result.err}`);
      assert(statSync(base).isFile(), 'base written');
      assert(!existsSync(entry), 'entry scaffolded despite --no-scaffold');
      rmSync(dir, { recursive: true });
    });

    await t.step('--schema restricts models and enums', async () => {
      // public only: the auth-schema homonym and its enum disappear.
      let result = await runCli(['pull', '--url', url, '--schema', 'public']);
      assert(result.code === 0, `public pull failed: ${result.err}`);
      assertContains(result.out, 'export interface UsersBase {');
      assert(
        !result.out.includes('AuthUsersBase'),
        'auth model leaked into a public-only pull',
      );
      // auth only: the reverse.
      result = await runCli(['pull', '--url', url, '--schema', 'auth']);
      assert(result.code === 0, `auth pull failed: ${result.err}`);
      assertContains(result.out, 'export interface AuthUsersBase {');
      assert(
        !result.out.includes('export interface UsersBase {'),
        'public model leaked into an auth-only pull',
      );
      // Repeatable: both schemas together.
      result = await runCli([
        'pull',
        '--url',
        url,
        '--schema',
        'public',
        '--schema',
        'auth',
      ]);
      assert(result.code === 0, `two-schema pull failed: ${result.err}`);
      assertContains(result.out, 'export interface UsersBase {');
      assertContains(result.out, 'export interface AuthUsersBase {');
    });

    await t.step('entry scaffold in a subdirectory', async () => {
      const dir = makeProjectDir();
      const base = join(dir, 'models.base.ts');
      const entry = join(dir, 'src', 'models.ts');
      const result = await runCli([
        'pull',
        '--url',
        url,
        '--base',
        base,
        '--entry',
        entry,
        '--import',
        importSourceFor(dir),
      ]);
      assert(result.code === 0, `pull failed: ${result.err}`);
      assertContains(
        readFileSync(entry, 'utf8'),
        "from '../models.base.ts';",
      );
      rmSync(dir, { recursive: true });
    });

    await t.step('base-only pull: no entry, base + cache written', async () => {
      const dir = makeProjectDir();
      const base = join(dir, 'models.base.ts');
      const result = await runCli([
        'pull',
        '--url',
        url,
        '--base',
        base,
        '--import',
        importSourceFor(dir),
      ]);
      assert(result.code === 0, `pull failed: ${result.err}`);
      const files = readdirSync(dir).sort();
      assert(
        files.join() === 'models.base.meta.json,models.base.ts',
        `unexpected files: ${files.join()}`,
      );
      rmSync(dir, { recursive: true });
    });
  });
});

function existsSync(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
