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
import postgres from 'postgres';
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
        // The cache beside them too: `deno fmt` formats JSON as well.
        const fmt = await denoTool([
          'fmt',
          '--check',
          '--config',
          DENO_JSON,
          ...tsFiles,
          join(splitDir, 'models.base.meta.json'),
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
        assertContains(generated.out, '"table": "profiles",');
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

      // A re-pull names a relation the previous pull called something else
      // (B117). Stand in for a pre-B117 cache: the hasOne under its old,
      // plural name.
      const cachePath = join(dir, 'models.base.meta.json');
      const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
      const users = cache.models.UsersBase.relations;
      assert(users.Profile?.kind === 'hasOne', 'the hasOne is singular');
      users.Profiles = users.Profile;
      delete users.Profile;
      writeFileSync(cachePath, JSON.stringify(cache));
      const again = await runCli([
        'pull',
        '--url',
        url,
        '--base',
        base,
        '--import',
        importSourceFor(dir),
      ]);
      assert(again.code === 0, `re-pull failed: ${again.err}`);
      assertContains(
        again.err,
        'cosmo pull: relation UsersBase.Profiles is now UsersBase.Profile (table public.users) — rename it on the entry model and wherever a query names it',
      );
      // An unreadable previous cache is no reason to stop.
      writeFileSync(cachePath, '{ not json');
      const third = await runCli([
        'pull',
        '--url',
        url,
        '--base',
        base,
        '--import',
        importSourceFor(dir),
      ]);
      assert(third.code === 0, `pull over a broken cache: ${third.err}`);
      assert(!third.err.includes('is now'), third.err);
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

test('pull: what it is asked to read, and where it writes (B72)', async (t) => {
  const sql = `
    CREATE TABLE widgets (id serial PRIMARY KEY);
    CREATE SCHEMA empty_one;
    -- Postgres reserves the pg_ prefix, not "pg" plus any character:
    -- pg-boss keeps its queue in a schema called pgboss.
    CREATE SCHEMA pgboss;
    CREATE TABLE pgboss.job (id serial PRIMARY KEY);
  `;
  await withDatabase('pull_guard', sql, async (url) => {
    await t.step(
      "--schema names one of the database's user schemas",
      async () => {
        // A schema the database lacks pulled nothing and reported `0 models`
        // at exit 0, over the base file it had just emptied.
        let result = await runCli(['pull', '--url', url, '--schema', 'nope']);
        assert(result.code === 2, 'exit code');
        assertContains(
          result.err,
          'cosmo pull: --schema nope names no schema in this database — it has empty_one, pgboss, public',
        );
        result = await runCli(['pull', '--url', url, '--schema', 'pubic']);
        assertContains(
          result.err,
          '--schema pubic names no schema in this database — did you mean public?',
        );
        for (const system of ['pg_catalog', 'information_schema']) {
          result = await runCli(['pull', '--url', url, '--schema', system]);
          assertContains(
            result.err,
            `cosmo pull: --schema ${system} is one of Postgres's own schemas — pull reads user schemas only`,
          );
        }
      },
    );

    await t.step('an empty result is said, and still exits 0', async () => {
      const result = await runCli([
        'pull',
        '--url',
        url,
        '--schema',
        'empty_one',
      ]);
      assert(result.code === 0, `empty-schema pull failed: ${result.err}`);
      assertContains(
        result.err,
        'cosmo pull: no tables or views in schema empty_one — the base declares no models',
      );
    });

    await t.step('a user schema starting with pg is pulled', async () => {
      // `NOT LIKE 'pg_%'` reads `_` as a wildcard: pgboss was skipped in
      // silence.
      const result = await runCli(['pull', '--url', url]);
      assert(result.code === 0, `pull failed: ${result.err}`);
      assertContains(result.out, 'export interface PgbossJobBase {');
    });

    await t.step(
      'the base is a .ts module, and never the entry file',
      async () => {
        const dir = makeProjectDir();
        // The cache is named by swapping `.ts` for `.meta.json`: without the
        // extension it was written over the base.
        let result = await runCli([
          'pull',
          '--url',
          url,
          '--base',
          join(dir, 'models.base'),
        ]);
        assert(result.code === 2, 'exit code');
        assertContains(
          result.err,
          'cosmo pull: the base file must be a .ts module — its introspection cache is written beside it as <name>.meta.json',
        );
        // The same path twice overwrote the user's own models.
        const entry = join(dir, 'models.ts');
        writeFileSync(entry, '// mine\n');
        result = await runCli([
          'pull',
          '--url',
          url,
          '--base',
          entry,
          '--entry',
          entry,
        ]);
        assert(result.code === 2, 'exit code');
        assertContains(
          result.err,
          `cosmo pull: the base file and the entry file are both ${entry} — pull overwrites the base, and the entry is yours`,
        );
        assert(readFileSync(entry, 'utf8') === '// mine\n', 'entry untouched');
        assert(readdirSync(dir).length === 1, 'nothing else written');
        // `--split` names a directory, so the extension is not needed there.
        result = await runCli([
          'pull',
          '--url',
          url,
          '--base',
          join(dir, 'split'),
          '--split',
          '--no-scaffold',
        ]);
        assert(result.code === 0, `split pull failed: ${result.err}`);
        assert(
          statSync(join(dir, 'split', 'mod.ts')).isFile(),
          'the split barrel is where it was',
        );
        rmSync(dir, { recursive: true });
      },
    );
  });
});

test('pull: what a migration took away since the last pull (B219)', async (t) => {
  const sql = `
    CREATE TABLE users (id serial PRIMARY KEY);
    CREATE TABLE posts (
      id serial PRIMARY KEY,
      author_id integer NOT NULL REFERENCES users (id),
      body text NOT NULL,
      title text NOT NULL
    );
    CREATE TABLE post_tags (id serial PRIMARY KEY, post_id integer);
    CREATE TABLE comments (id serial PRIMARY KEY, note text);
  `;
  await withDatabase('pull_vanished', sql, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const base = join(dir, 'models.base.ts');
    const entry = join(dir, 'models.ts');
    const metadata = join(dir, 'cosmo.metadata.ts');
    const flags = [
      '--url',
      url,
      '--base',
      base,
      '--entry',
      entry,
      '--import',
      importSource,
    ];
    const first = await runCli(['pull', ...flags, '--no-scaffold']);
    assert(first.code === 0, `pull failed: ${first.err}`);
    writeFileSync(
      entry,
      `import type { Hidden, ModelEntry } from '${importSource}';
import type {
  CommentsBase,
  PostsBase,
  PostTagsBase,
  UsersBase,
} from './models.base.ts';
export interface User extends UsersBase {}
export interface Post extends PostsBase {
  body: Hidden<string>;
}
export interface PostTag extends PostTagsBase {}
export interface Comment extends CommentsBase {}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
  postTag: ModelEntry<PostTag>;
  comment: ModelEntry<Comment>;
};
`,
    );
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    await admin.unsafe(`
      ALTER TABLE posts RENAME COLUMN body TO content;
      ALTER TABLE posts ADD COLUMN editor_id integer REFERENCES users (id);
      DROP TABLE post_tags;
      ALTER TABLE comments RENAME TO post_comments;
    `);
    await admin.end();
    const again = await runCli(['pull', ...flags, '--no-scaffold']);
    assert(again.code === 0, `re-pull failed: ${again.err}`);

    await t.step('pull names what is gone, and the likely rename', () => {
      assertContains(
        again.err,
        "cosmo pull: public.posts.body is gone since the last pull (dropped or renamed); public.posts.content is new, of the same type (renamed?) — the entry's Post.body now names no column",
      );
      assertContains(
        again.err,
        "cosmo pull: public.post_tags is gone since the last pull (dropped or renamed) — the entry's PostTag extends PostTagsBase, which pull no longer emits",
      );
      // Two tables gone and one new: no guess which one it was.
      assert(
        !again.err.includes('post_comments is new'),
        `guessed a rename among two: ${again.err}`,
      );
      assertContains(
        again.err,
        "cosmo pull: public.comments is gone since the last pull (dropped or renamed) — the entry's Comment extends CommentsBase, which pull no longer emits",
      );
    });

    await t.step('a renamed relation says how to keep its name', () => {
      assertContains(
        again.err,
        "cosmo pull: relation UsersBase.Posts is now UsersBase.PostsViaAuthor (table public.users) — rename it on the entry model and wherever a query names it, or keep the old name with one line in the entry model: `Posts: HasMany<PostsBase, 'Author'>;`",
      );
    });

    await t.step('generate says what the cache shows', async () => {
      const run = () => runCli(['generate', ...flags, '--metadata', metadata]);
      let result = await run();
      assert(result.code === 4, `generate passed: ${result.out}`);
      assertContains(
        result.err,
        "cosmo: Models entry 'postTag': PostTag extends PostTagsBase, which pull no longer emits — its table is not in the database (dropped or renamed); remove the entry and its Models line, or point it at the renamed table's base (pull emitted PostCommentsBase, which no entry extends)",
      );
      // Once an entry extends every base pull emitted, there is no rename
      // to point at.
      writeFileSync(
        entry,
        readFileSync(entry, 'utf8') +
          'export interface PostComment extends PostCommentsBase {}\n',
      );
      result = await run();
      assertContains(
        result.err,
        "cosmo: Models entry 'postTag': PostTag extends PostTagsBase, which pull no longer emits — its table is not in the database (dropped or renamed); remove the entry and its Models line",
      );
      assert(!result.err.includes('point it at'), `a rename: ${result.err}`);
      // With the dangling models gone, the renamed column is next.
      writeFileSync(
        entry,
        readFileSync(entry, 'utf8')
          .replace('export interface PostTag extends PostTagsBase {}\n', '')
          .replace('export interface Comment extends CommentsBase {}\n', '')
          .replace('  postTag: ModelEntry<PostTag>;\n', '')
          .replace('  comment: ModelEntry<Comment>;\n', '')
          .replace(/ {2}CommentsBase,\n| {2}PostTagsBase,\n/g, ''),
      );
      result = await run();
      assert(result.code === 4, `generate passed: ${result.out}`);
      assertContains(
        result.err,
        'cosmo: post.body names no column of public.posts — the database has none, so `cosmo pull` will not add one. If the column was renamed, rename the override (public.posts has content, title, which the entry does not override); otherwise remove it, or declare it Custom/CustomSql',
      );
    });
    rmSync(dir, { recursive: true });
  });
});

test("pull: other tools' ledgers and pull.exclude (B220)", async (t) => {
  const sql = `
    CREATE TABLE users (id serial PRIMARY KEY);
    CREATE TABLE _prisma_migrations (id text PRIMARY KEY);
    CREATE TABLE knex_migrations (id serial PRIMARY KEY);
    CREATE TABLE "SequelizeMeta" (name text PRIMARY KEY);
    CREATE SCHEMA drizzle;
    CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY);
    CREATE TABLE migrations (id serial PRIMARY KEY);
    CREATE TABLE audit_tmp_1 (id serial PRIMARY KEY);
    CREATE TABLE audit_tmp_2 (id serial PRIMARY KEY);
    CREATE SCHEMA scratch;
    CREATE TABLE scratch.things (id serial PRIMARY KEY);
    CREATE TABLE scratch.migrations_kept (id serial PRIMARY KEY);
  `;
  await withDatabase('pull_exclude', sql, async (url) => {
    const dir = makeProjectDir();
    writeFileSync(
      join(dir, 'cosmo.json'),
      JSON.stringify({
        url,
        import: importSourceFor(dir),
        models: { base: 'models.base.ts', entry: 'models.ts' },
        pull: { exclude: ['migrations', 'audit_*', 'scratch.th*'] },
      }),
    );
    const result = await runCli(['pull'], { cwd: dir });
    assert(result.code === 0, `pull failed: ${result.err}`);
    const baseText = readFileSync(join(dir, 'models.base.ts'), 'utf8');

    await t.step('a known ledger is skipped, out loud', () => {
      for (
        const table of [
          'public._prisma_migrations',
          'public.knex_migrations',
          'public.SequelizeMeta',
          'drizzle.__drizzle_migrations',
        ]
      ) {
        assertContains(
          result.err,
          `cosmo pull: skipped ${table} — another tool's migration ledger (pull.exclude in cosmo.json keeps out more)`,
        );
      }
      assert(!baseText.includes('PrismaMigrations'), 'no Prisma model');
      assert(!baseText.includes('KnexMigrations'), 'no Knex model');
    });

    await t.step('pull.exclude keeps out names, globs and one schema', () => {
      assert(!/interface MigrationsBase /.test(baseText), 'migrations');
      assert(!baseText.includes('AuditTmp'), 'audit_*');
      assert(!baseText.includes('ScratchThings'), 'scratch.th*');
      assertContains(baseText, 'export interface ScratchMigrationsKeptBase {');
      assertContains(baseText, 'export interface UsersBase {');
      assert(
        !result.err.includes('public.migrations'),
        `an excluded table is not reported: ${result.err}`,
      );
    });

    await t.step('generate does not warn about them', async () => {
      const generated = await runCli([
        'generate',
        '--metadata',
        join(dir, 'm.ts'),
      ], {
        cwd: dir,
      });
      assert(generated.code === 0, `generate: ${generated.err}`);
      assert(
        !generated.err.includes('migrations') &&
          !generated.err.includes('audit'),
        `generate warned: ${generated.err}`,
      );
    });
    rmSync(dir, { recursive: true });
  });
});

test('pull: a vector column is scaffolded Hidden, and a new one is named (B241)', async (t) => {
  const sql = `
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE gadgets (id serial PRIMARY KEY, name text NOT NULL);
  `;
  await withDatabase('pull_vectors', sql, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const base = join(dir, 'models.base.ts');
    const entry = join(dir, 'models.ts');
    const metadata = join(dir, 'cosmo.metadata.ts');
    const flags = [
      '--url',
      url,
      '--base',
      base,
      '--entry',
      entry,
      '--import',
      importSource,
    ];
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const pull = async (extra: string[] = []) => {
      const result = await runCli(['pull', ...flags, ...extra]);
      assert(result.code === 0, `pull failed: ${result.err}`);
      return result;
    };
    try {
      await pull();
      assert(
        !readFileSync(entry, 'utf8').includes('Hidden'),
        'no vector, no Hidden',
      );

      await t.step('a new table: the stub hides its vectors', async () => {
        await admin.unsafe(
          'CREATE TABLE places (id serial PRIMARY KEY, title text NOT NULL, embedding vector(3));',
        );
        await pull();
        const text = readFileSync(entry, 'utf8');
        // renderImport wraps it past 80 columns.
        assertContains(
          text,
          `import type {\n  Hidden,\n} from '${importSource}';`,
        );
        assertContains(
          text,
          "export interface Place extends PlacesBase {\n  // Out of every default read — a vector is wide and a list rarely\n  // wants it; `select` still reads it. Delete the line to read it.\n  embedding: Hidden<PlacesBase['embedding']>;\n}",
        );
        await admin.unsafe(
          'CREATE TABLE notes (id serial PRIMARY KEY, vec vector(2) NOT NULL);',
        );
        await pull();
        const after = readFileSync(entry, 'utf8');
        assert(
          after.split(`  Hidden,\n} from`).length === 2,
          'Hidden is imported once',
        );
        assertContains(after, "  vec: Hidden<NotesBase['vec']>;");
        // Register both, and generate reads them as hidden.
        writeFileSync(
          entry,
          after.replace(
            '  gadget: ModelEntry<Gadget>;',
            '  gadget: ModelEntry<Gadget>;\n  place: ModelEntry<Place>;\n  note: ModelEntry<Note>;',
          ),
        );
        const generate = await runCli([
          'generate',
          ...flags,
          '--metadata',
          metadata,
        ]);
        assert(generate.code === 0, `generate failed: ${generate.err}`);
        const artifact = readFileSync(
          metadata.replace(/\.ts$/, '.json'),
          'utf8',
        );
        const hidden = artifact.match(/"hidden": true/g) ?? [];
        assert(hidden.length === 2, `two hidden columns: ${hidden.length}`);
      });

      await t.step(
        'a vector column added to a modelled table is named once',
        async () => {
          await admin.unsafe('ALTER TABLE gadgets ADD COLUMN emb vector(4);');
          // An entry may declare a column before the migration adds it.
          writeFileSync(
            entry,
            readFileSync(entry, 'utf8').replace(
              "  embedding: Hidden<PlacesBase['embedding']>;",
              "  embedding: Hidden<PlacesBase['embedding']>;\n  extra: Hidden<PlacesBase['extra']>;",
            ),
          );
          await admin.unsafe('ALTER TABLE places ADD COLUMN extra vector(2);');
          const result = await pull();
          assertContains(
            result.err,
            "cosmo pull: public.gadgets.emb is a new vector(4) column, and every default read of Gadget now carries it — to read it only on `select`, declare emb: Hidden<GadgetsBase['emb']> in the entry",
          );
          assert(
            !result.err.includes('places.extra'),
            `declared already: ${result.err}`,
          );
          // A base-only pull has no entry to read: nothing to name.
          await admin.unsafe('ALTER TABLE gadgets ADD COLUMN emb2 vector(4);');
          const baseOnly = await runCli([
            'pull',
            '--url',
            url,
            '--base',
            base,
            '--import',
            importSource,
          ]);
          assert(baseOnly.code === 0, `pull failed: ${baseOnly.err}`);
          assert(!baseOnly.err.includes('emb2'), baseOnly.err);
        },
      );
    } finally {
      await admin.end();
      rmSync(dir, { recursive: true });
    }
  });
});

// B310: the server converts a statement's whole text to the database
// encoding, comments included — an em dash in the introspection query's
// comments failed every pull on a LATIN1 database.
test('pull on a LATIN1 database', async () => {
  const fixture = `
    CREATE TABLE café (id serial PRIMARY KEY, name text NOT NULL);
    COMMENT ON TABLE café IS 'Crème brûlée';
  `;
  await withDatabase('pull_latin1', fixture, async (url) => {
    const dir = makeProjectDir();
    try {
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
      const text = readFileSync(base, 'utf8');
      assertContains(text, '/** Crème brûlée */');
      assertContains(text, "'public.café'");
    } finally {
      rmSync(dir, { recursive: true });
    }
  }, { encoding: 'LATIN1' });
});
