// Schema shapes the main fixture does not carry (the 2026-09-17 sweep,
// backlog B50–B57): identifiers TypeScript will not take bare, a stored
// generated column, a join table with a surrogate key, relation names that
// used to collide or read wrong, legacy inheritance, and the two type
// mappings that fell back to `Opaque`. One scratch database, driven the
// whole way: pull → check → generate → a client that reads and writes.
import { test } from '../runtime.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  denoTool,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';

const DENO_JSON = new URL('../../deno.json', import.meta.url).pathname;

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
-- Identifiers that are not TypeScript identifiers (B51).
CREATE TABLE "2023_archive" (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  note text
);
CREATE TABLE devices (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "2fa_enabled" boolean NOT NULL DEFAULT false,
  "first name" text,
  "order#" integer,
  "_" text,
  archive_id integer REFERENCES "2023_archive" (id)
);
-- A table whose entry name is what the scaffold imports, and an enum whose
-- name shadows a built-in type (B51, B57).
CREATE TYPE json AS ENUM ('a', 'b');
CREATE TABLE "ModelEntry" (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind json NOT NULL
);

-- A stored generated column (B52).
CREATE TABLE order_lines (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  quantity integer NOT NULL,
  unit_price numeric(12,2) NOT NULL,
  total numeric(12,2) GENERATED ALWAYS AS (quantity * unit_price) STORED
);

-- A join table with a surrogate key (B53).
CREATE TABLE posts (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL
);
CREATE TABLE tags (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  label text NOT NULL
);
CREATE TABLE post_tags (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_id integer NOT NULL REFERENCES posts (id),
  tag_id integer NOT NULL REFERENCES tags (id),
  UNIQUE (post_id, tag_id)
);

-- A self-referencing FK and an FK to a natural key (B56), and mutual FKs
-- whose names used to meet on one model (B54).
CREATE TABLE categories (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id integer REFERENCES categories (id),
  name text NOT NULL
);
CREATE TABLE warehouses (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE
);
CREATE TABLE shipments (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  warehouse_code text NOT NULL REFERENCES warehouses (code)
);
CREATE TABLE profiles (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id integer
);
CREATE TABLE users (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  profiles_id integer REFERENCES profiles (id)
);
ALTER TABLE profiles ADD FOREIGN KEY (user_id) REFERENCES users (id);

-- Legacy inheritance: skipped, and said out loud (B55).
CREATE TABLE events (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL
);
CREATE TABLE click_events (url text NOT NULL) INHERITS (events);

-- Two mappings that used to fall back to Opaque (B57).
CREATE TABLE exotica (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ids uuid[],
  age interval year to month
);

-- Columns named after Object.prototype members (B50).
CREATE TABLE odd_props (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "constructor" text,
  "toString" text
);

-- Database text inside generated string literals (B152): a label with a
-- backslash, a trailing one, a quote and a newline; quotes in a table, a
-- schema, a unique constraint and a foreign-key column.
CREATE TYPE mood AS ENUM ('plain', 'it''s', 'back\\slash', 'trail\\', 'multi
line');
CREATE TABLE "q't" (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  m mood
);
CREATE SCHEMA "sch'ema";
CREATE TABLE "sch'ema".things (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE owners (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE pets (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "own'er_id" integer REFERENCES owners (id),
  a integer,
  b integer,
  CONSTRAINT "uq'label" UNIQUE (a, b)
);

-- Names with a dot (B157): one identifier each, never two.
CREATE TABLE "v1.2" (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "a.b" text
);
CREATE TABLE dotted_refs (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "x.y" integer REFERENCES "v1.2" (id)
);

-- Tables whose entry names differ only by what camelCase drops (B168).
CREATE TABLE "foo bar" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE foo_bar (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE "FooBar" (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);

-- A second schema, for the --schema filter below.
CREATE SCHEMA archive;
CREATE TABLE archive.snapshots (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  taken_at timestamptz NOT NULL
);

-- Partial and expression unique indexes address no single row, so neither
-- may become a Unique tag (checked by the sweep, pinned here).
CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN');
CREATE TYPE "order" AS ENUM ('asc', 'desc');
CREATE TYPE archive."Level" AS ENUM ('low', 'high');
CREATE DOMAIN "Email" AS text;
CREATE TABLE "Member" (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  role "Role" NOT NULL,
  roles "Role"[],
  sort "order",
  level archive."Level",
  email "Email"
);

CREATE TABLE memberships (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id integer NOT NULL,
  email text NOT NULL,
  deleted_at timestamptz
);
CREATE UNIQUE INDEX memberships_live ON memberships (org_id, email)
  WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX memberships_email_lower ON memberships (lower(email));

-- Foreign keys partitions declare and the parent does not (B115): the pre-11
-- shape dump and restore keep. Lifted, with how many partitions carry it.
CREATE TABLE customers (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE staff (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
CREATE TABLE payments (
  id integer GENERATED ALWAYS AS IDENTITY,
  customer_id integer NOT NULL,
  staff_id integer,
  paid_on date NOT NULL,
  PRIMARY KEY (id, paid_on)
) PARTITION BY RANGE (paid_on);
CREATE TABLE payments_2026_01 PARTITION OF payments
  FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
CREATE TABLE payments_2026_02 PARTITION OF payments
  FOR VALUES FROM ('2026-02-01') TO ('2026-03-01');
ALTER TABLE payments_2026_01
  ADD FOREIGN KEY (customer_id) REFERENCES customers (id);
ALTER TABLE payments_2026_02
  ADD FOREIGN KEY (customer_id) REFERENCES customers (id);
-- One column, two targets across the partitions: no single reference to
-- lift.
ALTER TABLE payments_2026_01 ADD FOREIGN KEY (staff_id) REFERENCES staff (id);
ALTER TABLE payments_2026_02
  ADD FOREIGN KEY (staff_id) REFERENCES customers (id);
-- The parent's own foreign key, declared again by hand on its partition:
-- it stays the parent's, one relation.
CREATE TABLE refunds (
  id integer GENERATED ALWAYS AS IDENTITY,
  customer_id integer NOT NULL REFERENCES customers (id),
  made_on date NOT NULL,
  PRIMARY KEY (id, made_on)
) PARTITION BY RANGE (made_on);
CREATE TABLE refunds_all PARTITION OF refunds DEFAULT;
ALTER TABLE refunds_all ADD CONSTRAINT refunds_all_customer_again
  FOREIGN KEY (customer_id) REFERENCES customers (id);
`;

test('schema shapes: pull, generate and query the awkward ones', async (t) => {
  await withDatabase('shapes', SCHEMA, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const base = join(dir, 'models.base.ts');
    const entry = join(dir, 'models.ts');
    const metadataPath = join(dir, 'cosmo.metadata.ts');
    const classesPath = join(dir, 'models.classes.ts');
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

    const pull = await runCli(['pull', ...flags]);
    assert(pull.code === 0, `pull failed: ${pull.err}\n${pull.out}`);
    const baseText = readFileSync(base, 'utf8');
    const entryText = readFileSync(entry, 'utf8');

    await t.step('a legacy inheritance child is skipped out loud', () => {
      assertContains(
        pull.err,
        'cosmo pull: skipped public.click_events — it inherits public.events',
      );
      assert(!baseText.includes('ClickEvents'), 'no child model');
      // The parent is an ordinary model.
      assertContains(baseText, 'export interface EventsBase {');
    });

    await t.step('emitted names TypeScript will take', () => {
      // Property positions quote; type positions sanitize (B51).
      assertContains(baseText, "  '2faEnabled': Auto<boolean>;");
      assertContains(baseText, "  'order#': Nullable<Numeric<number>>;");
      // An empty camelCase falls back to the column's own spelling, which
      // is a TS identifier here — and, unlike `''`, a legal SQL alias.
      assertContains(baseText, '  _: Nullable<string>;');
      assertContains(baseText, 'export interface _2023ArchiveBase {');
      assertContains(entryText, 'export interface _2023Archive extends');
      assertContains(entryText, "  '2023Archive': ModelEntry<_2023Archive>;");
      // An entry name dodges the scaffold's own import…
      assertContains(entryText, 'export interface ModelEntry_ extends');
      assertContains(entryText, '  modelEntry: ModelEntry<ModelEntry_>;');
      // …and an enum alias dodges the type layer's (B51), while the column
      // still maps to the user's enum, not the built-in (B57).
      assertContains(baseText, "export type JsonEnum = 'a' | 'b';");
      assertContains(baseText, '  kind: Enum<JsonEnum>;');
    });

    await t.step('database text reads back exactly (B152)', () => {
      // `\s` used to read as `s` and a trailing `\` closed nothing.
      assertContains(
        baseText,
        [
          'export type Mood =',
          "  | 'plain'",
          '  | "it\'s"',
          "  | 'back\\\\slash'",
          "  | 'trail\\\\'",
          "  | 'multi\\u000aline';",
        ].join('\n'),
      );
      assertContains(baseText, '  (table: never): "public.q\'t";');
      assertContains(baseText, '  (table: never): "sch\'ema.things";');
      assertContains(baseText, '"uq\'label">');
      assertContains(baseText, '"Own\'er"');
    });

    await t.step('Models keys never repeat (B168)', () => {
      for (const key of ['fooBar', 'fooBar_', 'fooBar__']) {
        assertContains(entryText, `\n  ${key}: ModelEntry<`);
      }
    });

    await t.step('…and only when the pull covers its schema', async () => {
      // The warning follows the same filter the models do: a child outside
      // the pulled schemas is not this pull's business (B55).
      const scoped = await runCli([
        'pull',
        '--url',
        url,
        '--base',
        join(dir, 'archive.base.ts'),
        '--import',
        importSource,
        '--no-scaffold',
        '--schema',
        'archive',
      ]);
      assert(scoped.code === 0, `scoped pull failed: ${scoped.err}`);
      assert(
        !scoped.err.includes('click_events'),
        `warned outside the pulled schema: ${scoped.err}`,
      );
      assertContains(
        readFileSync(join(dir, 'archive.base.ts'), 'utf8'),
        'export interface ArchiveSnapshotsBase {',
      );
    });

    await t.step('the emitted files are fmt- and check-clean', async () => {
      const check = await denoTool(['check', base, entry]);
      assert(check.ok, `deno check failed:\n${check.output}`);
      const fmt = await denoTool([
        'fmt',
        '--check',
        '--config',
        DENO_JSON,
        base,
        entry,
      ]);
      assert(fmt.ok, `deno fmt --check failed:\n${fmt.output}`);
    });

    await t.step('a type whose name needs quoting maps (B211)', () => {
      // Prisma names its enums like its models; format_type quotes them.
      const block = /export interface MemberBase \{[^}]*\}/.exec(baseText);
      assert(block !== null, 'MemberBase emitted');
      assertContains(block[0], '  role: Enum<Role>;');
      assertContains(block[0], '  sort: Nullable<Enum<Order>>;');
      assertContains(block[0], '  level: Nullable<Enum<ArchiveLevel>>;');
      assertContains(block[0], '  email: Nullable<string>;');
      // An enum array passes through as its text, as every enum array does
      // (`mood[]` too), under the spelling a scalars codec keys on.
      assertContains(block[0], `  roles: Nullable<Opaque<'"Role"[]'>>;`);
    });

    await t.step('a generated column is Generated, not Auto', () => {
      assertContains(baseText, '  total: Generated<Nullable<Decimal>>;');
    });

    await t.step('mappings with a family of their own', () => {
      assertContains(baseText, '  ids: Nullable<ScalarList<string>>;');
      assertContains(baseText, '  age: Nullable<Interval>;');
    });

    await t.step('relation names read right and never repeat', () => {
      // A surrogate-keyed join table still produces through relations (B53).
      assertContains(baseText, 'TagsViaPostTags: HasManyThrough<');
      assertContains(baseText, 'PostsViaPostTags: HasManyThrough<');
      // A self FK names its children after the FK, not after the model (B56).
      assertContains(baseText, 'CategoriesViaParent: HasMany<');
      assert(
        !baseText.includes('  Categories: HasMany<'),
        'the self inverse kept the plain model name',
      );
      // An FK to a natural key drops the referenced column, and a fallback
      // is singular (B56).
      assertContains(baseText, 'Warehouse: BelongsTo<');
      // A belongsTo and an inverse on one model take different names (B54).
      const usersBlock = /export interface UsersBase \{[^}]*\}/.exec(baseText);
      assert(usersBlock !== null, 'UsersBase emitted');
      assertContains(usersBlock[0], 'Profiles: BelongsTo<');
      assertContains(usersBlock[0], 'ProfilesViaUser: HasMany<');
    });

    await t.step(
      'a foreign key its partitions declare is lifted (B115)',
      () => {
        const block = (name: string) => {
          const found = new RegExp(`export interface ${name}Base \\{[^}]*\\}`)
            .exec(baseText);
          assert(found !== null, `${name}Base emitted`);
          return found[0];
        };
        const note =
          'From a foreign key declared on partitions of public.payments (2 of 2), not on the table itself.';
        const payments = block('Payments');
        assertContains(
          payments,
          `  /** ${note} */\n  Customer: BelongsTo<`,
        );
        assert(!payments.includes('Staff'), 'a column with two targets is not');
        const customers = block('Customers');
        assertContains(
          customers,
          `  /** ${note} */\n  Payments: HasMany<PaymentsBase, 'Customer'>;`,
        );
        const refunds = block('Refunds');
        assertContains(refunds, '  Customer: BelongsTo<');
        assert(
          !refunds.includes('From a foreign key') &&
            !refunds.includes('CustomerRef'),
          'the parent’s own key, once',
        );
        assert(!block('Staff').includes('Payments'), 'no inverse either');
      },
    );

    await t.step('a Unique tag from a partial index on IS NULL alone', () => {
      const block = /export interface MembershipsBase \{[^}]*\}/.exec(baseText);
      assert(block !== null, 'MembershipsBase emitted');
      // `WHERE deleted_at IS NULL` is soft delete's uniqueness among live
      // rows (B251); the expression index on lower(email) gives none.
      assertContains(
        block[0],
        "orgId: Unique<Numeric<number>, 'membershipsLive'>",
      );
      assertContains(block[0], "email: Unique<string, 'membershipsLive'>");
    });

    const generate = await runCli([
      'generate',
      ...flags,
      '--metadata',
      metadataPath,
      '--classes',
      classesPath,
    ]);
    assert(generate.code === 0, `generate: ${generate.err}\n${generate.out}`);
    const metadata = (await import(`file://${metadataPath}`)).metadata;

    await t.step('the artifact records what pull found', () => {
      assert(
        metadata.models.orderLine.columns.total.generated === true,
        'generated flag',
      );
      assert(
        metadata.models.post.relations.TagsViaPostTags.through === 'postTag',
        'through relation in the artifact',
      );
      assert(
        metadata.models.device.columns['2faEnabled'].column === '2fa_enabled',
        'the quoted property maps back to its column',
      );
      assert(metadata.models.device.columns._.column === '_', 'fallback name');
      assert(
        metadata.models.exotica.columns.ids.decode === 'scalarList:string',
        'uuid[] decode',
      );
      assert(
        metadata.models.exotica.columns.age.decode === 'interval',
        'interval decode',
      );
      assert(
        Object.keys(metadata.models.membership.uniques).length === 0,
        'no unique group: the scaffold tags no DeletedAt, so the partial one is left out',
      );
    });

    await t.step('…and the artifact knows its members (B211)', () => {
      const decodes = metadata.models.member.columns;
      assert(
        decodes.role.decode.startsWith('enum:') &&
          decodes.level.decode.startsWith('enum:'),
        `enum decodes: ${JSON.stringify(decodes)}`,
      );
      const members = Object.values(metadata.enums).map((meta) =>
        (meta as { members?: string[] }).members?.join(',')
      );
      for (const expected of ['USER,ADMIN', 'asc,desc', 'low,high']) {
        assert(members.includes(expected), `enum members: ${members}`);
      }
    });

    await t.step('--classes quotes its fields too', async () => {
      const classes = readFileSync(classesPath, 'utf8');
      assertContains(classes, "  declare '2faEnabled': boolean;");
      assertContains(classes, '  declare _: string | null;'); // `pull` suffixes a column named after an Object member (B354), so
      // the class field is a plain one (naming_test pins the computed
      // `['constructor']` form an entry-declared key still gets).
      assertContains(classes, '  declare constructor_: string | null;');
      const check = await denoTool(['check', classesPath]);
      assert(check.ok, `deno check failed:\n${check.output}`);
      // The class module is imported at runtime, so it must parse with a
      // hostile enum in it (B152).
      assertContains(classes, "  | 'trail\\\\'");
      const module = await import(`file://${classesPath}`);
      const keyed = Object.values(module).map((cls) =>
        (cls as { cosmoModel?: string }).cosmoModel
      );
      assert(keyed.includes('device'), `classes: ${keyed.join(', ')}`);
    });

    const sql = postgres(url, { prepare: false });
    const client = createClient({
      cache: CACHE_OPTIONS,
      connection: sql,
      metadata,
    } as never) as Loose;
    try {
      await t.step('quoted columns round-trip', async () => {
        const device = await client.device.create({
          data: { 'order#': 7, _: 'underscore', firstName: 'Ada' },
        });
        assert(device['order#'] === 7, `order#: ${JSON.stringify(device)}`);
        assert(device._ === 'underscore', 'the column named `_`');
        const found = await client.device.findMany({
          where: { 'order#': { gte: 1 } },
          orderBy: { '2faEnabled': 'asc' },
          select: { 'order#': true, _: true },
        });
        assert(found.length === 1 && found[0]._ === 'underscore', 'select');
      });

      await t.step('a quoted enum writes, reads and is checked', async () => {
        const row = await client.member.create({
          data: { role: 'ADMIN', sort: 'desc', level: 'high', email: 'a@b' },
        });
        assert(
          row.role === 'ADMIN' && row.level === 'high' && row.sort === 'desc',
          `written: ${JSON.stringify(row)}`,
        );
        assert(
          (await client.member.count({ where: { role: 'ADMIN' } })) === 1,
          'filtered',
        );
        let message = '';
        try {
          await client.member.findMany({ where: { role: 'ADMN' } });
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(message, 'ADMN');
      });

      await t.step('a lifted relation reads both ways (B115)', async () => {
        const ada = await client.customer.create({ data: { name: 'Ada' } });
        await client.payment.createMany({
          data: [
            { customerId: ada.id, paidOn: new Date('2026-01-05') },
            { customerId: ada.id, paidOn: new Date('2026-02-05') },
          ],
        });
        const found = await client.customer.findMany({
          where: { Payments: { _count: 2 } },
          select: { name: true, _count: { select: { Payments: true } } },
        });
        assert(
          found.length === 1 && found[0]._count.Payments === 2,
          `through the inverse: ${JSON.stringify(found)}`,
        );
        const paid = await client.payment.findMany({
          where: { Customer: { name: 'Ada' } },
          select: { Customer: { select: { name: true } } },
        });
        assert(
          paid.length === 2 && paid[0].Customer.name === 'Ada',
          `through the belongsTo: ${JSON.stringify(paid)}`,
        );
      });

      await t.step('a generated column reads but never writes', async () => {
        const line = await client.orderLine.create({
          data: { quantity: 3, unitPrice: '4.00' },
        });
        assert(line.total === '12.00', `computed: ${line.total}`);
        let message = '';
        try {
          await client.orderLine.create({
            data: { quantity: 1, unitPrice: '1.00', total: '99.00' },
          });
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(message, 'is a generated column');
        message = '';
        try {
          await client.orderLine.update({
            where: { id: line.id },
            data: { total: '99.00' },
          });
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(message, 'is a generated column');
        // …and it filters like any column.
        const found = await client.orderLine.findMany({
          where: { total: { gt: '10' } },
        });
        assert(found.length === 1, 'filtered by the computed value');
      });

      await t.step(
        'a through relation over a surrogate-keyed join',
        async () => {
          const post = await client.post.create({ data: { title: 'first' } });
          const tag = await client.tag.create({ data: { label: 'news' } });
          await client.postTag.create({
            data: { postId: post.id, tagId: tag.id },
          });
          const rows = await client.post.findMany({
            include: { TagsViaPostTags: true },
          });
          assert(
            rows[0].TagsViaPostTags[0].label === 'news',
            `through: ${JSON.stringify(rows[0])}`,
          );
        },
      );

      const keyOf = (table: string) =>
        Object.keys(metadata.models).find((key) =>
          metadata.models[key].table === table
        ) as string;

      await t.step(
        'an enum label with a backslash round-trips (B152)',
        async () => {
          const model = client[keyOf("q't")];
          await model.createMany({
            data: [{ m: 'back\\slash' }, { m: 'trail\\' }, {
              m: 'multi\nline',
            }],
          });
          const found = await model.findMany({
            where: { m: { in: ['back\\slash', 'trail\\'] } },
            orderBy: { id: 'asc' },
          });
          assert(
            found.length === 2 && found[1].m === 'trail\\',
            `enum values: ${JSON.stringify(found)}`,
          );
        },
      );

      await t.step(
        'a dot in a table or column name is one identifier (B157)',
        async () => {
          const versions = client[keyOf('v1.2')];
          const refs = client[keyOf('dotted_refs')];
          const row = await versions.create({ data: { 'a.b': 'first' } });
          assert(row['a.b'] === 'first', `created: ${JSON.stringify(row)}`);
          await versions.update({
            where: { id: row.id },
            data: { 'a.b': 'second' },
          });
          await refs.create({ data: { 'x.y': row.id } });
          const relation = Object.keys(
            metadata.models[keyOf('dotted_refs')].relations,
          )[0];
          const found = await refs.findMany({
            where: { 'x.y': row.id },
            select: { 'x.y': true, [relation]: { select: { 'a.b': true } } },
          });
          assert(
            found.length === 1 && found[0][relation]['a.b'] === 'second',
            `through the dotted FK: ${JSON.stringify(found)}`,
          );
          const inverse = await versions.findMany({
            where: { 'a.b': { startsWith: 'sec' } },
            select: { _count: true },
          });
          assert(inverse.length === 1, `filtered: ${JSON.stringify(inverse)}`);
          await refs.deleteMany({ where: {} });
          const gone = await versions.deleteMany({
            where: { 'a.b': 'second' },
          });
          assert(gone === 1, `deleted: ${JSON.stringify(gone)}`);
        },
      );

      await t.step(
        'subscription-setup publishes a dotted table (B157)',
        async () => {
          const setup = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--metadata',
            metadataPath,
          ]);
          assert(setup.code === 0, `setup failed: ${setup.err}\n${setup.out}`);
          const published = await sql<{ tablename: string }[]>`
          SELECT tablename FROM pg_publication_tables
          WHERE pubname = 'cosmo' AND tablename IN ('v1.2', 'q''t')
          ORDER BY tablename
        `;
          assert(
            published.map((row) => row.tablename).join() === "q't,v1.2",
            `published: ${JSON.stringify(published)}`,
          );
        },
      );

      await t.step('columns named after prototype members', async () => {
        const row = await client.oddProp.create({
          data: { constructor_: 'ctor', toString_: 'str' },
        });
        assert(row.toString_ === 'str', `written: ${JSON.stringify(row)}`);
        assert(row.constructor_ === 'ctor', 'and the other one');
        const found = await client.oddProp.findMany({
          where: { toString_: 'str' },
          select: { constructor_: true },
        });
        assert(found[0].constructor_ === 'ctor', 'filtered and projected');
        // On a model without them, such a key is an unknown column, not a
        // crash — the plain-JS path the types never see (B50).
        let message = '';
        try {
          await client.post.findMany({ where: { toString: 'x' } });
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(message, 'unknown column post.toString');
        message = '';
        try {
          await client.post.findMany({ include: { toString: true } });
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(message, 'unknown relation post.toString');
      });
    } finally {
      await client.$disconnect();
      await sql.end();
    }
  });
});

test('schema shapes: a hand-declared Generated column is cosmo-owned', async (t) => {
  // The tag, not the catalog: a trigger-maintained column an entry declares
  // `Generated<…>` is recorded as generated and refused by the payloads.
  await withDatabase(
    'shapes_declared',
    `CREATE TABLE widgets (
       id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       name text NOT NULL,
       stamped_at timestamptz
     );`,
    async (url) => {
      const dir = makeProjectDir();
      const importSource = importSourceFor(dir);
      const base = join(dir, 'models.base.ts');
      const entry = join(dir, 'models.ts');
      const metadataPath = join(dir, 'cosmo.metadata.ts');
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
      const pull = await runCli(['pull', ...flags, '--no-scaffold']);
      assert(pull.code === 0, `pull failed: ${pull.err}`);
      writeFileSync(
        entry,
        `import type { Generated, ModelEntry, Nullable } from '${importSource}';
import type { WidgetsBase } from './models.base.ts';
export interface Widget extends WidgetsBase {
  stampedAt: Nullable<Generated<Date>>;
}
export type Models = { widget: ModelEntry<Widget> };
`,
      );
      const generate = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
      ]);
      assert(generate.code === 0, `generate: ${generate.err}`);
      const metadata = (await import(`file://${metadataPath}`)).metadata;

      await t.step('the artifact takes the tag', () => {
        assert(
          metadata.models.widget.columns.stampedAt.generated === true,
          'declared generated',
        );
      });

      await t.step('and the compiler refuses to write it', async () => {
        const sql = postgres(url, { prepare: false });
        const client = createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
        } as never) as Loose;
        try {
          let message = '';
          try {
            await client.widget.create({
              data: { name: 'w', stampedAt: new Date() },
            });
          } catch (error) {
            message = (error as Error).message;
          }
          assertContains(message, 'is a generated column');
          const row = await client.widget.create({ data: { name: 'w' } });
          assert(row.stampedAt === null, 'the column still reads');
        } finally {
          await client.$disconnect();
          await sql.end();
        }
      });
    },
  );
});
