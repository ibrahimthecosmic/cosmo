// `cosmo generate` error-matrix e2e: every CliError the extraction pipeline
// can raise, driven through real entry-file variants against one pulled
// cache.
import { join } from 'node:path';
import {
  assert,
  assertContains,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';

const FIXTURE = `
  CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL UNIQUE);
  CREATE TABLE posts (
    id serial PRIMARY KEY,
    author_id integer NOT NULL REFERENCES users(id),
    title text NOT NULL,
    blob xml
  );
  CREATE TABLE posts_i18n (
    post_id integer NOT NULL REFERENCES posts(id),
    lang text NOT NULL,
    title text NOT NULL,
    PRIMARY KEY (post_id, lang)
  );
`;

Deno.test('generate error matrix', async (t) => {
  await withDatabase('generate', FIXTURE, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const base = join(dir, 'models.base.ts');
    const entry = join(dir, 'models.ts');
    const pulled = await runCli([
      'pull',
      '--url',
      url,
      '--base',
      base,
      '--import',
      importSource,
    ]);
    assert(pulled.code === 0, `pull failed: ${pulled.err}`);

    const header = `import type {
  HasMany,
  HasOneThrough,
  I18nTable,
  ModelEntry,
  Nullable,
} from '${importSource}';
import type { PostsBase, UsersBase } from './models.base.ts';
`;
    /** Write an entry variant and run generate against it, expecting the
     * given error fragment on stderr with exit 1. */
    async function expectError(
      name: string,
      body: string,
      fragment: string,
    ): Promise<void> {
      await t.step(name, async () => {
        Deno.writeTextFileSync(entry, header + body);
        const result = await runCli([
          'generate',
          '--entry',
          entry,
          '--base',
          base,
          '--import',
          importSource,
        ]);
        assert(
          result.code === 1,
          `expected failure, got ${result.code}: ${result.out}\n${result.err}`,
        );
        assertContains(result.err, fragment);
      });
    }

    await expectError(
      'entry without a Models export',
      `export interface User extends UsersBase {}
`,
      'does not export a `Models` type registration',
    );

    await expectError(
      'registration without a withRelations slot',
      `export interface User extends UsersBase {}
export type Models = { user: { foo: number } };
`,
      "Models entry 'user' has no withRelations slot",
    );

    await expectError(
      'registration that is not an interface',
      `export type Models = { user: { withRelations: { id: number } } };
`,
      "Models entry 'user' does not resolve to an interface",
    );

    await expectError(
      'model not extending a pulled base',
      `export interface Standalone {
  id: number;
}
export type Models = { standalone: ModelEntry<Standalone> };
`,
      "Models entry 'standalone' does not extend a pulled base interface",
    );

    await expectError(
      'column missing from the introspection cache',
      `export interface User extends UsersBase {
  extra: string;
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: user.extra is not in the introspection cache',
    );

    await expectError(
      'column left `unknown` (unmapped pg type)',
      `export interface Post extends PostsBase {}
export type Models = { post: ModelEntry<Post> };
`,
      'cosmo: post.blob is still `unknown`',
    );

    await expectError(
      'i18n registered with no shadow table in the cache',
      `export interface User extends UsersBase {}
export type UserI18n = I18nTable<User, 'email', 'userId'>;
export type Models = { user: ModelEntry<User, UserI18n> };
`,
      "user registers i18n but the cache has no 'UsersI18n' table",
    );

    await expectError(
      'i18n with an unidentifiable parent key',
      `export interface Post extends PostsBase {
  blob: Nullable<string>;
}
export type PostI18n = I18nTable<Post, 'title', 'id'>;
export type Models = { post: ModelEntry<Post, PostI18n> };
`,
      'cosmo: post: cannot identify the i18n parent key among',
    );

    await expectError(
      'i18n translated column missing from the shadow table',
      `export interface Post extends PostsBase {
  blob: Nullable<string>;
  category: string;
}
export type PostI18n = I18nTable<Post, 'title' | 'category', 'postId'>;
export type Models = { post: ModelEntry<Post, PostI18n> };
`,
      "cosmo: post: translated column 'category' is not on 'PostsI18n'",
    );

    await expectError(
      'authored relation to an unregistered model',
      `export interface Post extends PostsBase {
  blob: Nullable<string>;
}
export interface User extends UsersBase {
  Extra: HasMany<Post, 'Author'>;
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: relation user.Extra: target model is not registered in Models',
    );

    await expectError(
      'authored relation whose reverse does not exist',
      `export interface Post extends PostsBase {
  blob: Nullable<string>;
}
export interface User extends UsersBase {
  Extra: HasMany<Post, 'Nope'>;
}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
};
`,
      "cosmo: relation user.Extra: reverse relation 'Nope' not found on 'post'",
    );

    await expectError(
      'authored through relation with compound columns',
      `export interface Post extends PostsBase {
  blob: Nullable<string>;
}
export interface User extends UsersBase {
  Weird: HasOneThrough<User, 'id', 'Whatever', Post, 'authorId'>;
}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
};
`,
      'through relations without a pull cache entry support exactly one ' +
        'near and one far column',
    );

    await expectError(
      'authored through relation whose near column is not a BelongsTo',
      `export interface Post extends PostsBase {
  blob: Nullable<string>;
}
export interface User extends UsersBase {
  Weird: HasOneThrough<User, 'id', 'Whatever', Post, 'title' | 'blob'>;
}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
};
`,
      "cosmo: relation user.Weird: no BelongsTo on 'post' uses '",
    );

    await t.step('missing entry file', async () => {
      const result = await runCli([
        'generate',
        '--entry',
        join(dir, 'nope.ts'),
        '--base',
        base,
      ]);
      assert(result.code === 1, 'missing entry exit code');
      assertContains(result.err, 'cosmo: entry file not found:');
    });

    await t.step('generate without --entry', async () => {
      const result = await runCli(['generate', '--base', base], { cwd: dir });
      assert(result.code === 1, 'no-entry exit code');
      assertContains(result.err, 'cosmo: no entry file');
    });

    await t.step('generate without --base', async () => {
      Deno.writeTextFileSync(
        entry,
        header + `export interface User extends UsersBase {}
export type Models = { user: ModelEntry<User> };
`,
      );
      const result = await runCli(['generate', '--entry', entry], {
        cwd: dir,
      });
      assert(result.code === 1, 'no-base exit code');
      assertContains(result.err, 'cosmo: generate needs the base path');
    });

    await t.step('--check without a metadata path', async () => {
      const result = await runCli([
        'generate',
        '--entry',
        entry,
        '--base',
        base,
        '--import',
        importSource,
        '--check',
      ]);
      assert(result.code === 1, 'check-no-metadata exit code');
      assertContains(result.err, 'cosmo: --check needs a metadata path');
    });

    await t.step('cache missing next to the base', async () => {
      const orphanDir = makeProjectDir();
      const orphanBase = join(orphanDir, 'models.base.ts');
      Deno.copyFileSync(base, orphanBase);
      const result = await runCli([
        'generate',
        '--entry',
        entry,
        '--base',
        orphanBase,
      ]);
      assert(result.code === 1, 'missing cache exit code');
      assertContains(result.err, 'cosmo: no introspection cache next to');
      await Deno.remove(orphanDir, { recursive: true });
    });

    await t.step('unsupported cacheVersion', async () => {
      const orphanDir = makeProjectDir();
      const orphanBase = join(orphanDir, 'models.base.ts');
      Deno.copyFileSync(base, orphanBase);
      Deno.writeTextFileSync(
        join(orphanDir, 'models.base.meta.json'),
        '{ "cacheVersion": 2 }\n',
      );
      const result = await runCli([
        'generate',
        '--entry',
        entry,
        '--base',
        orphanBase,
      ]);
      assert(result.code === 1, 'bad cacheVersion exit code');
      assertContains(
        result.err,
        'cosmo: unsupported introspection cache version',
      );
      await Deno.remove(orphanDir, { recursive: true });
    });

    await Deno.remove(dir, { recursive: true });
  });
});
