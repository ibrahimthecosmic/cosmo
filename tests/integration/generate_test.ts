// `cosmo generate` error-matrix e2e: every CliError the extraction pipeline
// can raise, driven through real entry-file variants against one pulled
// cache.
import { test } from '../runtime.ts';
import {
  copyFileSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_FORMAT } from '../../src/client/schema.ts';
import { VERSION } from '../../src/version.ts';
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
    kind text NOT NULL DEFAULT 'post',
    -- A NOT NULL stamp and a nullable counter: what DeletedAt and Version
    -- respectively must refuse (B71).
    created_at timestamptz NOT NULL DEFAULT now(),
    rev integer,
    blob xml
  );
  CREATE TABLE posts_i18n (
    post_id integer NOT NULL REFERENCES posts(id),
    lang text NOT NULL,
    title text NOT NULL,
    PRIMARY KEY (post_id, lang)
  );
  -- Join table: derives HasManyThrough posts <-> users.
  CREATE TABLE memberships (
    user_id integer NOT NULL REFERENCES users(id),
    post_id integer NOT NULL REFERENCES posts(id),
    PRIMARY KEY (user_id, post_id)
  );
  -- Naming edges: already-plural stays put, y->ies, +s, +es, and the
  -- PascalCase collision (two spellings of FooBar / FooBox).
  CREATE TABLE category (
    id serial PRIMARY KEY,
    parent_id integer REFERENCES category(id)
  );
  CREATE TABLE box (
    id serial PRIMARY KEY,
    label text NOT NULL,
    category_id integer NOT NULL REFERENCES category(id)
  );
  -- An i18n shadow with no lang column (single-lang legacy layout).
  CREATE TABLE box_i18n (
    box_id integer PRIMARY KEY REFERENCES box(id),
    label text NOT NULL
  );
  CREATE TABLE item (
    id serial PRIMARY KEY,
    box_id integer NOT NULL REFERENCES box(id),
    legacy_payload_column_with_an_extremely_long_name d_weird_xml
  );
  -- Polymorphic rows (B105): owner_type / owner_id carry no foreign key.
  CREATE TABLE tag_links (
    id serial PRIMARY KEY,
    box_id integer NOT NULL REFERENCES box(id),
    owner_type text NOT NULL,
    owner_id integer NOT NULL
  );
  CREATE TABLE foo_bar (id serial PRIMARY KEY);
  CREATE TABLE foobar (id serial PRIMARY KEY);
  CREATE TABLE "FooBar" (id serial PRIMARY KEY);
  CREATE TYPE "FooBox" AS ENUM ('crate');
  CREATE TABLE foo_box (id serial PRIMARY KEY);
  CREATE TYPE empty_states AS ENUM ();
  -- Weightless generated tsvector, long enough to force line wrapping.
  CREATE TABLE notes_for_full_text_search (
    id serial PRIMARY KEY,
    title text NOT NULL,
    body text NOT NULL,
    summary text NOT NULL,
    search tsvector GENERATED ALWAYS AS (
      to_tsvector('english', title || ' ' || body || ' ' || summary)
    ) STORED,
    -- setweight whose weight is not a recognizable literal.
    search2 tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('english', title), chr(68)::"char")
    ) STORED,
    -- Disagreeing regconfigs across segments: no config is recoverable.
    search3 tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('simple', title), 'A') ||
      to_tsvector('english', body)
    ) STORED,
    -- CASE without a literal ELSE (renders ELSE NULL::regconfig): not a
    -- recognized config shape.
    search4 tsvector GENERATED ALWAYS AS (
      to_tsvector(CASE title WHEN 'ml' THEN 'simple'::regconfig END, title)
    ) STORED
  );
  CREATE VIEW v_posts AS SELECT id, title FROM posts;
`;

// The domain must exist before the table that uses it.
const PRELUDE = 'CREATE DOMAIN d_weird_xml AS xml;';

test('generate error matrix', async (t) => {
  await withDatabase('generate', PRELUDE + FIXTURE, async (url) => {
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
      '--entry',
      entry,
      '--import',
      importSource,
    ]);
    assert(pulled.code === 0, `pull failed: ${pulled.err}`);

    await t.step('pull emissions: naming, collisions, edge types', () => {
      const baseText = readFileSync(base, 'utf8');
      // pluralize: already-plural passthrough is pinned by roundtrip; here
      // the +s / +es / y->ies rules.
      assertContains(baseText, 'Items: HasMany<');
      assertContains(baseText, 'Boxes: HasMany<');
      // `category.parent_id` points at its own table, so the inverse takes
      // the `Via` form — the pluralizer's y→ies rule still runs (B56).
      assertContains(baseText, 'CategoriesViaParent: HasMany<');
      assert(
        !baseText.includes('  Categories: HasMany<'),
        "a self inverse never takes the model's own name",
      );
      // PascalCase collisions: tables claim first, later table gets `_`,
      // enums dodge with `Enum`.
      assertContains(baseText, 'export interface FooBar_Base {');
      assertContains(baseText, 'export type FooBoxEnum =');
      // Zero-member enums are legal in Postgres and have no inhabitants.
      assertContains(baseText, 'export type EmptyStates = never;');
      // A domain over a type with no family is Opaque under the domain's
      // own name (specs/extensible-scalars.md); the long line wraps.
      assertContains(baseText, "Opaque<'d_weird_xml'>");
      assertContains(baseText, "blob: Nullable<Opaque<'xml'>>;");
      assert(
        !baseText.includes('unknown'),
        'no column is left unknown any more',
      );
      // Weightless tsvector: every source gets weight D; the long line wraps.
      assertContains(baseText, 'search: TsVector<\n');
      assertContains(baseText, 'NotesForFullTextSearchBase');
      assertContains(baseText, "{ title: 'D'; body: 'D'; summary: 'D' }");
    });

    const header = `import type {
  BelongsTo,
  Custom,
  CustomSql,
  DeletedAt,
  HasMany,
  HasManyThrough,
  HasOneThrough,
  I18nTable,
  Hidden,
  ModelEntry,
  Nullable,
  Numeric,
  PKey,
  TsVector,
  UpdatedAt,
  Version,
  View,
} from '${importSource}';
import type {
  BoxBase,
  MembershipsBase,
  NotesForFullTextSearchBase,
  PostsBase,
  TagLinksBase,
  UsersBase,
  VPostsBase,
} from './models.base.ts';
`;
    /** Write an entry variant and run generate against it, expecting the
     * given error fragment on stderr with exit 4. */
    async function expectError(
      name: string,
      body: string,
      fragment: string,
    ): Promise<void> {
      await t.step(name, async () => {
        writeFileSync(entry, header + body);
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
          result.code === 4,
          `expected failure, got ${result.code}: ${result.out}\n${result.err}`,
        );
        assertContains(result.err, fragment);
      });
    }

    await expectError(
      'an import that resolves nowhere is said first (B168)',
      `import type { ModelEntry as Entry } from '${importSource}/types';
export interface User extends UsersBase {}
export type Models = { user: Entry<User> };
`,
      'error TS2307: Cannot find module',
    );

    await t.step(
      'a pulled table Models leaves out is named (B162)',
      async () => {
        writeFileSync(
          entry,
          header + `export interface User extends UsersBase {}
export type Models = { user: ModelEntry<User> };
`,
        );
        const result = await runCli([
          'generate',
          '--entry',
          entry,
          '--base',
          base,
          '--import',
          importSource,
        ]);
        assert(result.code === 0, `generate failed: ${result.err}`);
        // Ad-hoc mode's stdout is the artifact alone: the advisories are
        // stderr's.
        JSON.parse(result.out);
        assertContains(
          result.err,
          'cosmo generate: public.posts is pulled but not registered in Models — so user.Posts, user.PostsViaMemberships are left out of the artifact; to use it, add `interface Post extends PostsBase {}` and `post: ModelEntry<Post>` to the entry file, then run `cosmo generate` again — and `cosmo subscription-setup`, which publishes its table, if the app uses live queries',
        );
        assertContains(
          result.err,
          'cosmo generate: public.memberships is pulled but not registered in Models — so user.Memberships, user.PostsViaMemberships are left out of the artifact',
        );
        assertContains(
          result.err,
          'cosmo generate: public.foo_box is pulled but not registered in Models; to use it',
        );
        assertContains(
          result.err,
          '`vPost: ModelEntry<View<VPost>>` to the entry file',
        );
      },
    );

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
      'a relation renamed by Omit says what works (B165)',
      `export interface User extends Omit<UsersBase, 'Posts'> {}
export type Models = { user: ModelEntry<User> };
`,
      "cosmo: Models entry 'user' extends Omit<UsersBase, …> — an entry extends its pulled base whole; Omit of a pulled column or relation is not supported. To name a relation differently, keep the pulled one and declare yours beside it",
    );

    await expectError(
      'a Pick of the base, the same',
      `export interface User extends Pick<UsersBase, 'id'> {}
export type Models = { user: ModelEntry<User> };
`,
      "cosmo: Models entry 'user' extends Pick<UsersBase, …>",
    );

    await expectError(
      'an Omit of something else is no pulled base at all',
      `export interface Loose extends Omit<{ id: number; x: string }, 'x'> {}
export type Models = { loose: ModelEntry<Loose> };
`,
      "Models entry 'loose' does not extend a pulled base interface",
    );

    await expectError(
      'UpdatedAt on a non-timestamp column',
      `export interface User extends UsersBase {
  email: UpdatedAt<Date>;
}
export type Models = { user: ModelEntry<User> };
`,
      "cosmo: user.email: UpdatedAt needs a timestamp column, got 'text'",
    );

    await expectError(
      'Version on a non-integer column',
      `export interface User extends UsersBase {
  email: Version<number>;
}
export type Models = { user: ModelEntry<User> };
`,
      "cosmo: user.email: Version needs an integer column, got 'text'",
    );

    await expectError(
      'DeletedAt on a non-timestamp column',
      `export interface User extends UsersBase {
  email: DeletedAt<Date>;
}
export type Models = { user: ModelEntry<User> };
`,
      "cosmo: user.email: DeletedAt needs a timestamp column, got 'text'",
    );

    await expectError(
      'DeletedAt on a NOT NULL column',
      `export interface Post extends PostsBase {
  createdAt: DeletedAt<Date>;
}
export type Models = { post: ModelEntry<Post> };
`,
      'cosmo: post.createdAt: DeletedAt needs a nullable column',
    );

    // Type-legal, unlike the two above: `Version<…>` is never nullable, so it
    // is assignable to the nullable column it must not be declared on.
    await expectError(
      'Version on a nullable column',
      `export interface Post extends PostsBase {
  rev: Version<number>;
}
export type Models = { post: ModelEntry<Post> };
`,
      'cosmo: post.rev: Version needs a NOT NULL column',
    );

    await expectError(
      'Hidden on a primary-key column',
      `export interface User extends UsersBase {
  id: PKey<Hidden<Numeric<number>>>;
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: user.id: a primary-key column cannot be Hidden',
    );

    await expectError(
      'Hidden on a Custom column',
      `export interface User extends UsersBase {
  computed: Hidden<Custom<number>>;
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: user.computed: Hidden marks a scalar column',
    );

    await expectError(
      'Hidden on a TsVector column',
      `export interface Note extends NotesForFullTextSearchBase {
  search: Hidden<TsVector<Note, { title: 'D' }>>;
}
export type Models = { note: ModelEntry<Note> };
`,
      'cosmo: note.search: Hidden marks a scalar column',
    );

    await expectError(
      'Hidden on a relation',
      `export interface User extends UsersBase {
  Posts: Hidden<HasMany<Post, 'Author'>>;
}
export interface Post extends PostsBase {
  Author: BelongsTo<User, 'id', 'Posts', Post, 'authorId'>;
}
export type Models = { user: ModelEntry<User>; post: ModelEntry<Post> };
`,
      'cosmo: user.Posts: Hidden marks a scalar column',
    );

    // `string & CustomTag` is assignable to the pulled `email: string`, so
    // tsc takes it; the resolver would shadow the stored column on every
    // read, and every create would fail on it (B214).
    await expectError(
      'a Custom over a real column',
      `export interface User extends UsersBase {
  email: Custom<string>;
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: user.email is declared Custom, but public.users has a column email (added since?) — drop the Custom declaration and its resolver, or rename the custom column',
    );

    await t.step('…and pull says the same when it sees it', async () => {
      writeFileSync(
        entry,
        header + `export interface User extends UsersBase {
  readonly email: Custom<string>;
  /** Not a column: fine. */
  vip: CustomSql<boolean>;
}
export interface Post extends PostsBase {
  title: CustomSql<string>;
}
export type Models = { user: ModelEntry<User>; post: ModelEntry<Post> };
`,
      );
      const result = await runCli([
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
      assert(result.code === 0, `pull failed: ${result.err}`);
      assertContains(
        result.err,
        'cosmo: User.email is declared Custom, but public.users has a column email (added since?)',
      );
      assertContains(
        result.err,
        'cosmo: Post.title is declared CustomSql, but public.posts has a column title (added since?) — drop the CustomSql declaration and its expression, or rename the custom column',
      );
      assert(!result.err.includes('vip'), `vip is no column: ${result.err}`);
    });

    await expectError(
      'column missing from the introspection cache',
      // No boolean column for a rename to have come from: no candidates.
      `export interface User extends UsersBase {
  extra: boolean;
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: user.extra names no column of public.users — the database has none, so `cosmo pull` will not add one. If the column was renamed, rename the override; otherwise remove it, or declare it Custom/CustomSql',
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
      `export interface Post extends PostsBase {}
export type PostI18n = I18nTable<Post, 'title', 'id'>;
export type Models = { post: ModelEntry<Post, PostI18n> };
`,
      'cosmo: post: cannot identify the i18n parent key among',
    );

    await expectError(
      'i18n translated column missing from the shadow table',
      `export interface Post extends PostsBase {
  category: string;
}
export type PostI18n = I18nTable<Post, 'title' | 'category', 'postId'>;
export type Models = { post: ModelEntry<Post, PostI18n> };
`,
      "cosmo: post: translated column 'category' is not on 'PostsI18n'",
    );

    await expectError(
      'authored relation to an unregistered model',
      `export interface Post extends PostsBase {}
export interface User extends UsersBase {
  Extra: HasMany<Post, 'Author'>;
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: relation user.Extra: target model is not registered in Models',
    );

    await expectError(
      'authored relation whose reverse does not exist',
      `export interface Post extends PostsBase {}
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

    // B105: a has-relation onto a polymorphic BelongsTo reaches the rows its
    // DiscMap maps to the owner — a map with none is refused here.
    const tagLink = (map: string) =>
      `export interface TagLink extends TagLinksBase {
  Owner: BelongsTo<User | Post, 'id', 'Memberships', TagLink, 'ownerId', 'ownerType', ${map}>;
}
`;
    await expectError(
      'an inverse whose polymorphic map names no value for its owner',
      `${tagLink('{ post: Post }')}export interface User extends UsersBase {
  Links: HasMany<TagLink, 'Owner'>;
}
export interface Post extends PostsBase {}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
  tagLink: ModelEntry<TagLink>;
};
`,
      "cosmo: relation user.Links: tagLink.Owner is polymorphic, and its DiscMap maps no value to 'user'",
    );
    await expectError(
      'a through hop onto a polymorphic end its map does not reach',
      `${tagLink('{ post: Post }')}export interface User extends UsersBase {}
export interface Post extends PostsBase {}
export interface Box extends BoxBase {
  Owners: HasManyThrough<User, 'id', 'Posts', TagLink, 'ownerId' | 'boxId'>;
}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
  box: ModelEntry<Box>;
  tagLink: ModelEntry<TagLink>;
};
`,
      "cosmo: relation box.Owners: tagLink's 'ownerId' is polymorphic, and its DiscMap maps no value to 'user'",
    );

    await expectError(
      'authored through relation with compound columns',
      `export interface Post extends PostsBase {}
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
      `export interface Post extends PostsBase {}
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

    await expectError(
      'authored belongsTo with mismatched key counts',
      `export interface Post extends PostsBase {}
export interface User extends UsersBase {
  Bad: BelongsTo<Post, 'id', 'Posts', User, 'id' | 'email'>;
}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
};
`,
      'cosmo: relation user.Bad: local/foreign key counts differ',
    );

    await expectError(
      'authored through with unregistered target',
      `export interface Box extends BoxBase {}
export interface Post extends PostsBase {
}
export interface User extends UsersBase {
  T1: HasOneThrough<Box, 'id', 'X', Post, 'authorId'>;
}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
};
`,
      'cosmo: relation user.T1: target or through model is not registered',
    );

    await expectError(
      'hand-crafted relation tag with no target reference',
      `export interface User extends UsersBase {
  Fake: { __belongsTo: true };
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: relation user.Fake: target model is not registered in Models',
    );

    await expectError(
      'hand-crafted relation tag with a non-model reference',
      `export interface User extends UsersBase {
  Fake: { __belongsTo: true; __belongsToRef: 'not-a-model' };
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: relation user.Fake: target model is not registered in Models',
    );

    await expectError(
      'hand-crafted relation tag with an intersection non-model reference',
      `export interface User extends UsersBase {
  Fake: { __belongsTo: true; __belongsToRef: { a: true } & { b: true } };
}
export type Models = { user: ModelEntry<User> };
`,
      'cosmo: relation user.Fake: target model is not registered in Models',
    );

    // The compiler's verdict (backlog B71). It runs after the extractor's own
    // checks above, so cosmo's domain messages keep their place, and before
    // anything is written — an artifact extracted from a rejected declaration
    // takes it: dropping `Unique` here empties `uniques` while the database
    // constraint stays.
    await expectError(
      'an override the compiler rejects',
      `export interface User extends UsersBase {
  email: string;
}
export type Models = { user: ModelEntry<User> };
`,
      "models.ts(29,18): error TS2430: Interface 'User' incorrectly extends " +
        "interface 'UsersBase'.",
    );

    await expectError(
      'a second rejected declaration is counted, not printed',
      `export interface User extends UsersBase {
  email: string;
}
export interface Post extends PostsBase {
  title: number;
}
export type Models = { user: ModelEntry<User>; post: ModelEntry<Post> };
`,
      '… and 1 more',
    );

    // Parse errors are reported before extraction: every message the
    // extractor can raise reads off a syntax tree that does not exist here,
    // and `Models` itself is what failed to parse.
    await expectError(
      'an entry file that does not parse',
      `export type Models = {
`,
      "models.ts(30,1): error TS1005: '}' expected.",
    );

    await t.step(
      'success: authored relations, custom carriers, view pk',
      async () => {
        writeFileSync(
          entry,
          header + `interface Mid extends PostsBase {
}
interface SharedA extends Mid {}
interface SharedB extends Mid {}
export interface DPost extends SharedA, SharedB {}
// A named alias hides \`TsVector\`'s own arguments from the checker, so the
// weights come back off the pull cache instead (the \`aliasWeights\` miss).
type NoteSearch = TsVector<
  NotesForFullTextSearchBase,
  { title: 'D'; body: 'D'; summary: 'D' }
>;
export interface Post extends PostsBase {
  // The documented escape hatch: a pulled relation redeclared against the
  // entry models. Legal because \`User\`/\`Post\` extend the bases it names.
  Author: BelongsTo<User, 'id', 'Posts', Post, 'authorId'>;
}
export interface Membership extends MembershipsBase {}
export interface User extends UsersBase {
  flag: Custom<boolean>;
  big: Custom<bigint>;
  when: Custom<Date>;
  score: Custom<{ __w: true } & string>;
  pick: Custom<'a' | 'b'>;
  maybe: Nullable<Custom<string>>;
  maybeInside: Custom<Nullable<string>>;
  search2: Nullable<TsVector<User, { email: 'D' }>>;
  MyPosts: HasManyThrough<Post, 'id', 'Author', Membership, 'userId' | 'postId'>;
  FakeOk: { __belongsTo: true; __belongsToRef: Post };
}
export interface VPosts extends VPostsBase {
  id: PKey<Numeric<number>>;
}
export interface Note extends NotesForFullTextSearchBase {
  search: NoteSearch;
  blob2: Custom<{ a: true } & { b: true }>;
}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
  dpost: ModelEntry<DPost>;
  membership: ModelEntry<Membership>;
  vPosts: ModelEntry<View<VPosts>>;
  note: ModelEntry<Note>;
};
`,
        );
        const mdPath = join(dir, 'md_success.ts');
        const result = await runCli([
          'generate',
          '--entry',
          entry,
          '--base',
          base,
          '--import',
          importSource,
          '--metadata',
          mdPath,
        ]);
        assert(
          result.code === 0,
          `generate failed: ${result.err}\n${result.out}`,
        );
        const { metadata } = await import(`file://${mdPath}`);
        const user = metadata.models.user;
        assert(user.columns.flag.decode === 'boolean', 'boolean carrier');
        assert(user.columns.big.decode === 'bigint', 'bigint carrier');
        assert(user.columns.when.decode === 'date', 'date carrier');
        assert(user.columns.score.decode === 'string', 'branded carrier');
        assert(user.columns.maybe.nullable === true, 'nullable custom');
        // Either tag order means the same column (backlog B46): the extractor
        // reads the tag through the union `Custom<Nullable<…>>` produces, and
        // still records the null.
        assert(
          user.columns.maybeInside.nullable === true,
          'nullable custom, tag outside',
        );
        assert(
          user.columns.maybeInside.custom === 'app',
          'tag survives the null arm',
        );
        assert(
          user.columns.maybeInside.decode === user.columns.maybe.decode,
          'same carrier either way',
        );
        assert(user.columns.pick.nullable === false, 'non-null union custom');
        assert(user.columns.search2.weights?.email === 'D', 'default D weight');
        assert(
          user.relations.MyPosts.kind === 'hasManyThrough',
          'authored through',
        );
        assert(user.relations.MyPosts.through === 'membership', 'through key');
        assert(
          user.relations.FakeOk.kind === 'belongsTo' &&
            user.relations.FakeOk.pairs.length === 0,
          'bare belongsTo tag extracts with no pairs',
        );
        assert(
          metadata.models.post.relations.Author.target === 'user' &&
            metadata.models.post.relations.Author.discriminator === undefined,
          "a redeclared relation keeps the cache's join facts",
        );
        assert(
          metadata.models.dpost.table === 'posts',
          'diamond base resolution',
        );
        assert(
          metadata.models.vPosts.primaryKey.join() === 'id',
          'authored PKey wins when the cache has none',
        );
        const note = metadata.models.note;
        assert(
          note.columns.search.weights?.summary === 'D',
          'cache weights back a redeclare whose alias args are hidden',
        );
        assert(
          note.columns.search2.weights?.title === 'D',
          'unparseable setweight weight defaults to D',
        );
        assert(
          note.columns.search.config === 'english',
          'literal regconfig recovered from the generated expression',
        );
        assert(
          note.columns.search3.config === undefined,
          'disagreeing regconfigs recover nothing',
        );
        assert(
          note.columns.search4.config === undefined,
          'unrecognized CASE regconfig shape recovers nothing',
        );
        assert(
          user.columns.search2.config === undefined,
          'authored tsvector without a DB column has no config',
        );
        assert(
          note.columns.blob2.decode === 'json',
          'json intersection carrier',
        );
      },
    );

    await t.step(
      'success: cached through dropped without its through model',
      async () => {
        writeFileSync(
          entry,
          header + `export interface Post extends PostsBase {}
export interface User extends UsersBase {}
export type Models = {
  user: ModelEntry<User>;
  post: ModelEntry<Post>;
};
`,
        );
        const mdPath = join(dir, 'md_dropped.ts');
        const result = await runCli([
          'generate',
          '--entry',
          entry,
          '--base',
          base,
          '--import',
          importSource,
          '--metadata',
          mdPath,
        ]);
        assert(
          result.code === 0,
          `generate failed: ${result.err}\n${result.out}`,
        );
        const { metadata } = await import(`file://${mdPath}`);
        assert(
          metadata.models.user.relations.PostsViaMemberships === undefined,
          'through relation with unregistered through model survived',
        );
        assert(
          metadata.models.user.relations.Posts?.kind === 'hasMany',
          'plain cached hasMany still present',
        );
      },
    );

    await t.step('success: i18n shadow without a lang column', async () => {
      writeFileSync(
        entry,
        header + `export interface Box extends BoxBase {}
export type BoxI18n = I18nTable<Box, 'label', 'boxId'>;
export type Models = { box: ModelEntry<Box, BoxI18n> };
`,
      );
      const mdPath = join(dir, 'md_langless.ts');
      const result = await runCli([
        'generate',
        '--entry',
        entry,
        '--base',
        base,
        '--import',
        importSource,
        '--metadata',
        mdPath,
      ]);
      assert(
        result.code === 0,
        `generate failed: ${result.err}\n${result.out}`,
      );
      const { metadata } = await import(`file://${mdPath}`);
      assert(
        metadata.models.box.i18n?.langColumn === 'lang',
        'langColumn falls back to the conventional name',
      );
    });

    await t.step(
      '--check against a missing metadata file says it is missing (B137)',
      async () => {
        writeFileSync(
          entry,
          header + `export interface User extends UsersBase {}
export type Models = { user: ModelEntry<User> };
`,
        );
        const result = await runCli([
          'generate',
          '--entry',
          entry,
          '--base',
          base,
          '--import',
          importSource,
          '--metadata',
          join(dir, 'never_written.metadata.ts'),
          '--check',
        ]);
        assert(result.code === 1, 'missing metadata --check exit code');
        assertContains(
          result.out,
          'never_written.metadata.ts does not exist yet — run `cosmo generate`',
        );
      },
    );

    await t.step('--check reads the data file as well', async () => {
      // `entry` is the one-model entry the step above wrote.
      const mdPath = join(dir, 'md_data.ts');
      const dataPath = join(dir, 'md_data.json');
      const args = [
        'generate',
        '--entry',
        entry,
        '--base',
        base,
        '--import',
        importSource,
        '--metadata',
        mdPath,
      ];
      const written = await runCli(args);
      assert(written.code === 0, `generate failed: ${written.err}`);
      assertContains(written.out, `1 models → ${mdPath} + ${dataPath}`);
      const current = await runCli([...args, '--check']);
      assert(current.code === 0, `expected current: ${current.out}`);
      // B346, B348: Git for Windows' CRLF checkout and an editor's BOM are
      // no change — and a current file is not rewritten over them.
      for (const path of [mdPath, dataPath]) {
        writeFileSync(
          path,
          `\ufeff${readFileSync(path, 'utf8').replaceAll('\n', '\r\n')}`,
        );
      }
      const crlf = await runCli([...args, '--check']);
      assert(crlf.code === 0, `CRLF + BOM read as current: ${crlf.out}`);
      // The module only names the data: a current module does not vouch for
      // the file beside it.
      writeFileSync(dataPath, '{}\n');
      const stale = await runCli([...args, '--check']);
      assert(stale.code === 1, 'stale data --check exit code');
      assertContains(stale.out, `${dataPath} is stale`);
      // B97: a current output is not rewritten, so a watcher over the output
      // directory does not re-trigger on generate's own run; a stale one is.
      const mtime = (path: string) => statSync(path).mtimeMs;
      const moduleAt = mtime(mdPath);
      await new Promise((settle) => setTimeout(settle, 20));
      const again = await runCli(args);
      assert(again.code === 0, `generate failed: ${again.err}`);
      assert(mtime(mdPath) === moduleAt, 'the current module was left alone');
      assert(readFileSync(dataPath, 'utf8') !== '{}\n', 'the stale data was');
      const dataAt = mtime(dataPath);
      await new Promise((settle) => setTimeout(settle, 20));
      await runCli(args);
      assert(
        mtime(mdPath) === moduleAt && mtime(dataPath) === dataAt,
        'a second current run writes nothing',
      );
    });

    // B226: the artifact says which cosmo wrote it and in which format.
    // `--check` compares the format, not the writer: a newer cosmo writing
    // the same format finds the artifact current.
    await t.step('the artifact records its format and its writer', async () => {
      const mdPath = join(dir, 'md_format.ts');
      const dataPath = join(dir, 'md_format.json');
      const args = [
        'generate',
        '--entry',
        entry,
        '--base',
        base,
        '--import',
        importSource,
        '--metadata',
        mdPath,
      ];
      const written = await runCli(args);
      assert(written.code === 0, `generate failed: ${written.err}`);
      const data = readFileSync(dataPath, 'utf8');
      assertContains(
        data,
        `{\n  "version": ${ARTIFACT_FORMAT},\n  "generatedBy": "${VERSION}",\n`,
      );
      writeFileSync(
        dataPath,
        data.replace(`"generatedBy": "${VERSION}"`, '"generatedBy": "0.0.1"'),
      );
      const otherWriter = await runCli([...args, '--check']);
      assert(otherWriter.code === 0, `writer only: ${otherWriter.out}`);
      writeFileSync(
        dataPath,
        data.replace(
          `"version": ${ARTIFACT_FORMAT}`,
          `"version": ${ARTIFACT_FORMAT - 1}`,
        ),
      );
      const otherFormat = await runCli([...args, '--check']);
      assert(otherFormat.code === 1, `format: ${otherFormat.out}`);
      assertContains(otherFormat.out, `${dataPath} is stale`);
    });

    await t.step('entry that the compiler cannot load', async () => {
      const txt = join(dir, 'entry.txt');
      writeFileSync(txt, 'not typescript');
      const result = await runCli([
        'generate',
        '--entry',
        txt,
        '--base',
        base,
      ]);
      assert(result.code === 4, 'unloadable entry exit code');
      assertContains(result.err, 'cosmo: cannot load entry file');
    });

    await t.step('missing entry file', async () => {
      const result = await runCli([
        'generate',
        '--entry',
        join(dir, 'nope.ts'),
        '--base',
        base,
      ]);
      assert(result.code === 2, 'missing entry exit code');
      assertContains(result.err, 'cosmo: entry file not found:');
    });

    await t.step('generate without --entry', async () => {
      const result = await runCli(['generate', '--base', base], { cwd: dir });
      assert(result.code === 2, 'no-entry exit code');
      assertContains(result.err, 'cosmo: no entry file');
    });

    await t.step('generate without --base', async () => {
      writeFileSync(
        entry,
        header + `export interface User extends UsersBase {}
export type Models = { user: ModelEntry<User> };
`,
      );
      const result = await runCli(['generate', '--entry', entry], {
        cwd: dir,
      });
      assert(result.code === 2, 'no-base exit code');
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
      assert(result.code === 2, 'check-no-metadata exit code');
      assertContains(result.err, 'cosmo: --check needs a metadata path');
    });

    await t.step('cache missing next to the base', async () => {
      const orphanDir = makeProjectDir();
      const orphanBase = join(orphanDir, 'models.base.ts');
      copyFileSync(base, orphanBase);
      const result = await runCli([
        'generate',
        '--entry',
        entry,
        '--base',
        orphanBase,
      ]);
      assert(result.code === 4, 'missing cache exit code');
      assertContains(result.err, 'cosmo: no introspection cache next to');
      rmSync(orphanDir, { recursive: true });
    });

    await t.step('unsupported cacheVersion', async () => {
      const orphanDir = makeProjectDir();
      const orphanBase = join(orphanDir, 'models.base.ts');
      copyFileSync(base, orphanBase);
      writeFileSync(
        join(orphanDir, 'models.base.meta.json'),
        '{ "cacheVersion": 4 }\n',
      );
      const result = await runCli([
        'generate',
        '--entry',
        entry,
        '--base',
        orphanBase,
      ]);
      assert(result.code === 4, 'bad cacheVersion exit code');
      assertContains(
        result.err,
        'is newer than this cosmo (cache version 4, written by a newer cosmo',
      );
      rmSync(orphanDir, { recursive: true });
    });

    await t.step('a cache before foreign-key actions (B320)', async () => {
      const oldDir = makeProjectDir();
      const oldBase = join(oldDir, 'models.base.ts');
      copyFileSync(base, oldBase);
      const cache = JSON.parse(
        readFileSync(base.replace(/\.ts$/, '.meta.json'), 'utf8'),
      );
      writeFileSync(
        join(oldDir, 'models.base.meta.json'),
        JSON.stringify({ ...cache, cacheVersion: 2 }),
      );
      const result = await runCli([
        'generate',
        '--entry',
        entry,
        '--base',
        oldBase,
        '--metadata',
        join(oldDir, 'cosmo.metadata.ts'),
      ]);
      assert(result.code === 0, `generate: ${result.err}`);
      assertContains(
        result.err,
        'cosmo generate: the introspection cache predates foreign-key actions — re-run `cosmo pull`',
      );
      rmSync(oldDir, { recursive: true });
    });

    // Output paths (backlog B71): both outputs are overwritten without being
    // read, so one that names an input destroys it — and reports success.
    /** Run generate with extra flags, expecting exit 2 and `fragment`. */
    async function expectPathError(
      name: string,
      flags: string[],
      fragment: string,
    ): Promise<void> {
      await t.step(name, async () => {
        const result = await runCli([
          'generate',
          '--entry',
          entry,
          '--base',
          base,
          '--import',
          importSource,
          ...flags,
        ]);
        assert(
          result.code === 2,
          `expected failure, got ${result.code}: ${result.out}\n${result.err}`,
        );
        assertContains(result.err, fragment);
      });
    }

    await expectPathError(
      '--metadata aimed at the entry file',
      ['--metadata', entry],
      `cosmo generate: --metadata ${entry} is the entry file`,
    );

    await expectPathError(
      '--classes aimed at the base file',
      ['--metadata', join(dir, 'md_paths.ts'), '--classes', base],
      `cosmo generate: --classes ${base} is the base file`,
    );

    await expectPathError(
      '--metadata that is not a TypeScript module',
      ['--metadata', join(dir, 'cosmo.metadata.json')],
      'cosmo.metadata.json is not a TypeScript module',
    );

    await expectPathError(
      '--metadata whose data file is the introspection cache',
      ['--metadata', join(dir, 'models.base.meta.ts')],
      `--metadata ${join(dir, 'models.base.meta.ts')} would write its data ` +
        `to ${join(dir, 'models.base.meta.json')}, the introspection cache`,
    );

    await expectPathError(
      'both outputs on one path',
      [
        '--metadata',
        join(dir, 'both.ts'),
        '--classes',
        join(dir, 'both.ts'),
      ],
      'cosmo generate: --metadata and --classes are the same file',
    );

    rmSync(dir, { recursive: true });
  });
});
