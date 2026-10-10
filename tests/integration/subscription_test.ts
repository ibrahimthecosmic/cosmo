// `cosmo subscription-setup` e2e: publication creation/idempotence,
// replica-identity changes, and `--tenant-key` provisioning (specs/cli.md,
// specs/subscription-index.md "Tenant-key replica identity"), verified
// against pg_catalog and through a subsequent `pull`.
import { test } from '../runtime.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { join } from 'node:path';
import { createClient } from '../../src/mod.ts';
import { refuseWalLevel, tenantIndexName } from '../../src/cli/subscription.ts';
import {
  assert,
  assertContains,
  importSourceFor,
  makeProjectDir,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const LONG_TABLE = `Long_${'x'.repeat(58)}`;

const FIXTURE = `
  CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL);
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id serial PRIMARY KEY, level integer NOT NULL);

  -- --tenant-key matrix (org_id is the tenant column):
  CREATE TABLE orgs (id serial PRIMARY KEY, name text NOT NULL);
  -- provisioned: PK + NOT NULL tenant column. Its own business key overlaps
  -- the identity index we are about to create on (id, org_id) — the shape
  -- B49 came from.
  CREATE TABLE projects (
    id serial PRIMARY KEY,
    org_id integer NOT NULL REFERENCES orgs (id),
    title text NOT NULL,
    CONSTRAINT project_org_title UNIQUE (org_id, title)
  );
  -- provisioned from a pre-existing (non-identity) index of our name
  CREATE TABLE invoices (
    id serial PRIMARY KEY,
    org_id integer NOT NULL,
    total numeric NOT NULL
  );
  CREATE UNIQUE INDEX invoices_cosmo_ri ON invoices (id, org_id);
  -- …beside a unique on the same columns: ours, which exists, stays the
  -- identity, and the re-run says how to drop the duplicate (B316)
  ALTER TABLE invoices
    ADD CONSTRAINT invoices_org_id_id_key UNIQUE (org_id, id);
  -- reused: a unique the schema has on the same columns, in another order,
  -- is the identity — no second index beside it (B316). INCLUDE columns are
  -- not part of it.
  CREATE TABLE members (
    id serial PRIMARY KEY,
    org_id integer NOT NULL,
    name text NOT NULL,
    CONSTRAINT members_org_id_id_key UNIQUE (org_id, id) INCLUDE (name)
  );
  -- none of these uniques can be the identity, so ours is created:
  -- deferrable, partial, wider, over an expression
  CREATE TABLE notes (
    id serial PRIMARY KEY,
    org_id integer NOT NULL,
    body text NOT NULL,
    CONSTRAINT notes_deferred UNIQUE (org_id, id) DEFERRABLE,
    CONSTRAINT notes_wider UNIQUE (org_id, id, body)
  );
  CREATE UNIQUE INDEX notes_partial ON notes (id, org_id) WHERE body <> '';
  CREATE UNIQUE INDEX notes_lower ON notes (id, org_id, lower(body));
  -- left alone: already FULL
  CREATE TABLE audits (id serial PRIMARY KEY, org_id integer NOT NULL);
  ALTER TABLE audits REPLICA IDENTITY FULL;
  -- skipped: no primary key
  CREATE TABLE tokens (token text NOT NULL, org_id integer NOT NULL);
  -- skipped: nullable tenant column
  CREATE TABLE drafts (id serial PRIMARY KEY, org_id integer);
  -- default identity already exposes it: PK contains the tenant column
  CREATE TABLE settings (
    org_id integer NOT NULL,
    key text NOT NULL,
    value text,
    PRIMARY KEY (org_id, key)
  );
  -- skipped: PK contains it, but the identity was set to NOTHING
  CREATE TABLE quotas (
    org_id integer NOT NULL,
    kind text NOT NULL,
    PRIMARY KEY (org_id, kind)
  );
  ALTER TABLE quotas REPLICA IDENTITY NOTHING;
  -- skipped: PK contains it, identity is another index
  CREATE TABLE seats (
    org_id integer NOT NULL,
    seat integer NOT NULL,
    code text NOT NULL UNIQUE,
    PRIMARY KEY (org_id, seat)
  );
  ALTER TABLE seats REPLICA IDENTITY USING INDEX seats_code_key;
  -- another schema carrying the column (ordering + qualification)
  CREATE TABLE auth.sessions (id serial PRIMARY KEY, org_id integer NOT NULL);
  -- a 63-byte name: <table>_cosmo_ri would truncate back to the table's own
  -- name (B168)
  CREATE TABLE "${LONG_TABLE}" (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    org_id integer NOT NULL
  );
`;

test('subscription-setup', async (t) => {
  await withDatabase('subscription', FIXTURE, async (url) => {
    const sql = postgres(url, { prepare: false });
    // Postgres 18 added `publish_generated_columns` and the write refusal it
    // guards against (backlog B82); older servers have neither.
    const [{ num }] = await sql<{ num: number }[]>`
      SELECT current_setting('server_version_num')::int AS num
    `;
    const pg18 = num >= 180000;
    /** relreplident + identity index name per table. */
    const identityOf = async (schema: string, table: string) => {
      const rows = await sql`
        SELECT c.relreplident::text AS ident,
               (SELECT ic.relname FROM pg_index i
                  JOIN pg_class ic ON ic.oid = i.indexrelid
                WHERE i.indrelid = c.oid AND i.indisreplident) AS index
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema} AND c.relname = ${table}
      `;
      return rows[0] as { ident: string; index: string | null };
    };
    const artifactDir = makeProjectDir();
    try {
      // A metadata artifact the reconcile reads (only `models[*].{kind,
      // schema, table, i18n}` matter): two schemas, an i18n shadow table, a
      // shadow that is also a model's table (dedup), a view (unpublishable)
      // and a table the database does not have (metadata ahead of schema).
      const artifact = (name: string, source: string) => {
        const path = join(artifactDir, name);
        writeFileSync(path, source);
        return path;
      };
      const model = (
        schema: string,
        table: string,
        kind = 'table',
        extra = '',
      ) =>
        `{ schema: '${schema}', table: '${table}', kind: '${kind}'${extra} }`;
      const artifactPath = artifact(
        'cosmo.metadata.ts',
        `export const metadata = { version: 2, models: {
          user: ${model('public', 'users')},
          authUser: ${model('auth', 'users')},
          project: ${
          model(
            'public',
            'projects',
            'table',
            ", i18n: { schema: 'auth', table: 'sessions' }",
          )
        },
          org: ${
          model(
            'public',
            'orgs',
            'table',
            ", i18n: { schema: 'public', table: 'users' }",
          )
        },
          stats: ${model('public', 'stats', 'view')},
          ghost: ${model('public', 'ghost', 'partitionedTable')},
        } };\n`,
      );
      const MODEL_TABLES = [
        'auth.sessions',
        'auth.users',
        'public.orgs',
        'public.projects',
        'public.users',
      ];
      const published = async (publication: string) => {
        const rows = await sql<{ name: string }[]>`
          SELECT n.nspname || '.' || c.relname AS name
          FROM pg_publication_rel r
            JOIN pg_publication p ON p.oid = r.prpubid
            JOIN pg_class c ON c.oid = r.prrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE p.pubname = ${publication}
          ORDER BY 1
        `;
        return rows.map((row) => row.name);
      };
      const publicationRow = async (publication: string) => {
        const rows = await sql<
          {
            allTables: boolean;
            viaRoot: boolean;
            truncate: boolean;
            generated: string | null;
          }[]
        >`
          SELECT puballtables AS "allTables", pubviaroot AS "viaRoot",
                 pubtruncate AS "truncate",
                 to_jsonb(p) ->> 'pubgencols' AS generated
          FROM pg_publication p WHERE pubname = ${publication}
        `;
        return rows[0];
      };
      /** What subscription-setup leaves the publication publishing: stored
       * generated columns on 18, nothing to set on older servers. */
      const publishesGenerated = async (publication: string, out: string) => {
        const row = await publicationRow(publication);
        assert(
          row.generated === (pg18 ? 's' : null),
          `pubgencols ${row.generated}`,
        );
        assert(
          out.includes(
            `publication "${publication}" → publish_generated_columns = stored`,
          ) === pg18,
          `the option is set, and logged, exactly on 18: ${out}`,
        );
      };
      /** Undo the option, so a later run has something to reconcile. */
      const unpublishGenerated = async (publication: string) => {
        if (pg18) {
          await sql.unsafe(
            `ALTER PUBLICATION ${publication} SET (publish_generated_columns = none)`,
          );
        }
      };

      await t.step(
        '--all-tables creates a FOR ALL TABLES publication',
        async () => {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--all-tables',
          ]);
          assert(result.code === 0, `setup failed: ${result.err}`);
          assertContains(
            result.out,
            'created publication "cosmo" (FOR ALL TABLES)',
          );
          const row = await publicationRow('cosmo');
          assert(row !== undefined, 'publication row exists');
          assert(row.allTables === true, 'FOR ALL TABLES');
          assert(row.truncate === true, 'truncate covered');
          await publishesGenerated('cosmo', result.out);
        },
      );

      await t.step(
        'an existing FOR ALL TABLES publication is left alone',
        async () => {
          // Membership is left alone; the generated-columns option is not
          // membership, and is reconciled on both paths.
          await unpublishGenerated('cosmo');
          const plain = await runCli(['subscription-setup', '--url', url]);
          assert(plain.code === 0, `setup failed: ${plain.err}`);
          assertContains(
            plain.out,
            'publication "cosmo" exists (FOR ALL TABLES; pass --narrow to publish only the model tables)',
          );
          await publishesGenerated('cosmo', plain.out);
          await unpublishGenerated('cosmo');
          const again = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--all-tables',
          ]);
          assert(again.code === 0, `setup failed: ${again.err}`);
          assertContains(
            again.out,
            'publication "cosmo" exists — --all-tables applies only when creating',
          );
          await publishesGenerated('cosmo', again.out);
          assert((await publicationRow('cosmo')).allTables, 'still FOR ALL');
        },
      );

      await t.step(
        'a new publication needs the metadata artifact',
        async () => {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--publication',
            'live_queries',
          ]);
          assert(result.code === 4, 'no metadata is an error');
          assertContains(result.err, 'no metadata artifact configured');
          assertContains(result.err, '--all-tables');
          assert(
            (await publicationRow('live_queries')) === undefined,
            'nothing created',
          );
        },
      );

      await t.step(
        '--metadata creates a table list over the model tables',
        async () => {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--publication',
            'live_queries',
            '--metadata',
            artifactPath,
          ]);
          assert(result.code === 0, `setup failed: ${result.err}`);
          assertContains(
            result.out,
            'public.ghost: skipped — not in the database',
          );
          assertContains(
            result.out,
            'created publication "live_queries" for 5 model tables',
          );
          const row = await publicationRow('live_queries');
          assert(row.allTables === false, 'a table list');
          assert(row.viaRoot === true, 'publish_via_partition_root');
          assert(row.truncate === true, 'truncate covered');
          await publishesGenerated('live_queries', result.out);
          assert(
            JSON.stringify(await published('live_queries')) ===
              JSON.stringify(MODEL_TABLES),
            `published ${(await published('live_queries')).join(', ')}`,
          );
        },
      );

      await t.step(
        '--narrow recreates FOR ALL TABLES as a table list',
        async () => {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--narrow',
            '--metadata',
            artifactPath,
          ]);
          assert(result.code === 0, `setup failed: ${result.err}`);
          assertContains(
            result.out,
            'dropped publication "cosmo" (FOR ALL TABLES) to recreate it as a table list',
          );
          assertContains(
            result.out,
            'created publication "cosmo" for 5 model tables',
          );
          assert((await publicationRow('cosmo')).allTables === false, 'narrow');
        },
      );

      await t.step('a current publication is reported up to date', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--metadata',
          artifactPath,
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(
          result.out,
          'publication "cosmo" is up to date (5 model tables)',
        );
      });

      await t.step('reconcile: add, drop, partition root', async () => {
        await sql`ALTER PUBLICATION cosmo DROP TABLE users`;
        await sql`ALTER PUBLICATION cosmo ADD TABLE tokens`;
        await sql`ALTER PUBLICATION cosmo SET (publish_via_partition_root = false)`;
        await unpublishGenerated('cosmo');
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--metadata',
          artifactPath,
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'public.users → added');
        assertContains(
          result.out,
          'public.tokens → dropped (no model covers it)',
        );
        assertContains(
          result.out,
          'publication "cosmo" → publish_via_partition_root',
        );
        assert(!result.out.includes('up to date'), 'changes were reported');
        assert(
          JSON.stringify(await published('cosmo')) ===
            JSON.stringify(MODEL_TABLES),
          'membership restored',
        );
        assert((await publicationRow('cosmo')).viaRoot, 'root publishing on');
        await publishesGenerated('cosmo', result.out);
      });

      await t.step('a single model table reads singular', async () => {
        const solo = artifact(
          'solo.metadata.ts',
          `export const metadata = { version: 2, models: { org: ${
            model('public', 'orgs')
          } } };\n`,
        );
        const flags = [
          '--url',
          url,
          '--publication',
          'solo',
          '--metadata',
          solo,
        ];
        const created = await runCli(['subscription-setup', ...flags]);
        assert(created.code === 0, `setup failed: ${created.err}`);
        assertContains(
          created.out,
          'created publication "solo" for 1 model table',
        );
        const again = await runCli(['subscription-setup', ...flags]);
        assert(again.code === 0, `setup failed: ${again.err}`);
        assertContains(
          again.out,
          'publication "solo" is up to date (1 model table)',
        );
      });

      await t.step(
        '--check: whether live queries can stream here, changing nothing (B434)',
        async () => {
          const check = (...flags: string[]) =>
            runCli(['subscription-setup', '--url', url, '--check', ...flags]);
          const before = await published('cosmo');
          const solo = join(artifactDir, 'solo.metadata.ts');
          const ready = await check(
            '--publication',
            'solo',
            '--metadata',
            solo,
          );
          assert(ready.code === 0, `ready: ${ready.out}${ready.err}`);
          assertContains(
            ready.out,
            'cosmo subscription-setup --check: ready — publication "solo" covers the 1 table the models read',
          );

          // Every model table published, one not in the database.
          const ghost = await check('--metadata', artifactPath);
          assert(ghost.code === 1, `a gap exits 1: ${ghost.err}`);
          assertContains(
            ghost.out,
            'public.ghost: not in the database — run `cosmo migrate`',
          );
          assertContains(ghost.out, '1 gap — run `cosmo subscription-setup`');

          // A view's base table outside the publication and without a key, a
          // partitioned model while the publication publishes partitions
          // under their own names; a materialized view reads no stream.
          const gaps = artifact(
            'gaps.metadata.ts',
            `export const metadata = { version: 2, models: {
              user: ${model('public', 'users')},
              feed: ${
              model(
                'public',
                'feed',
                'view',
                ", reads: [{ schema: 'public', table: 'tokens' }]",
              )
            },
              board: ${model('public', 'board', 'materializedView')},
              ghost: ${model('public', 'ghost', 'partitionedTable')},
            } };\n`,
          );
          await sql`ALTER PUBLICATION cosmo SET (publish_via_partition_root = false)`;
          try {
            const many = await check('--metadata', gaps);
            assert(many.code === 1, `gaps exit 1: ${many.err}`);
            for (
              const line of [
                'public.tokens: not in publication "cosmo"',
                'public.tokens: no replica identity (no primary key)',
                'public.ghost: not in the database',
                'publication "cosmo" does not publish via the partition root',
                '4 gaps — run `cosmo subscription-setup`',
              ]
            ) assertContains(many.out, line);
            assert(
              !many.out.includes('public.users:'),
              `a published table with a key is no gap: ${many.out}`,
            );
            // Publishing leaves matters only to a partitioned model.
            const leaves = await check('--metadata', solo);
            assert(leaves.code === 0, `no partitioned model: ${leaves.out}`);
          } finally {
            await sql`ALTER PUBLICATION cosmo SET (publish_via_partition_root = true)`;
          }

          // FOR ALL TABLES covers every table, partitions through their root.
          await sql`CREATE PUBLICATION everything FOR ALL TABLES`;
          try {
            const two = artifact(
              'two.metadata.ts',
              `export const metadata = { version: 2, models: {
                user: ${model('public', 'users')},
                org: ${model('public', 'orgs')},
              } };\n`,
            );
            const all = await check(
              '--publication',
              'everything',
              '--metadata',
              two,
            );
            assert(all.code === 0, `ready: ${all.out}`);
            assertContains(all.out, 'covers the 2 tables the models read');
            const parts = await check(
              '--publication',
              'everything',
              '--metadata',
              gaps,
            );
            assert(
              !parts.out.includes('partition root'),
              `FOR ALL TABLES publishes no table list: ${parts.out}`,
            );
          } finally {
            await sql`DROP PUBLICATION everything`;
          }

          // No publication: one gap, and no table reads as unpublished.
          const none = await check(
            '--publication',
            'nosuch',
            '--metadata',
            solo,
          );
          assert(
            none.code === 1,
            `no publication exits 1: ${none.code} ${none.out}${none.err}`,
          );
          assertContains(none.out, 'publication "nosuch" does not exist');
          assert(!none.out.includes('not in publication'), none.out);
          assert(
            (await publicationRow('nosuch')) === undefined,
            'nothing created',
          );

          // A tenant key: each table setup would still give an identity
          // holding it is a gap (B437); the ones setup skips or leaves alone
          // are its to report, not the check's.
          const tenant = await check(
            '--publication',
            'solo',
            '--metadata',
            solo,
            '--tenant-key',
            'org_id',
          );
          assert(tenant.code === 1, `a tenant gap exits 1: ${tenant.out}`);
          assertContains(
            tenant.out,
            "cosmo subscription-setup --check: public.projects: its replica identity does not hold org_id (--tenant-key) — an update's old row would not name its tenant to a tenant-scoped live query; `cosmo subscription-setup --tenant-key org_id` provisions it",
          );
          for (
            const name of [
              'auth.sessions',
              'public.invoices',
              'public.members',
              'public.notes',
              `public.${LONG_TABLE}`,
            ]
          ) {
            assertContains(
              tenant.out,
              `${name}: its replica identity does not hold org_id`,
            );
          }
          assertContains(tenant.out, '6 gaps — run');
          for (
            const name of ['audits', 'tokens', 'drafts', 'settings', 'quotas']
          ) {
            assert(
              !tenant.out.includes(`public.${name}:`),
              `${name} is setup's to report: ${tenant.out}`,
            );
          }
          // From the config, the bare command provisions it.
          const config = artifact(
            'tenant.cosmo.json',
            JSON.stringify({ tenantKey: 'org_id' }),
          );
          const configured = await check(
            '--config',
            config,
            '--publication',
            'solo',
            '--metadata',
            solo,
          );
          assert(configured.code === 1, `configured: ${configured.out}`);
          assertContains(
            configured.out,
            "public.projects: its replica identity does not hold org_id (tenantKey) — an update's old row would not name its tenant to a tenant-scoped live query; `cosmo subscription-setup` provisions it",
          );

          // What it cannot do.
          const asked = await check('--metadata', solo, '--narrow');
          assert(asked.code === 2, 'a change beside --check is a usage error');
          assertContains(
            asked.err,
            '--check changes nothing, so --narrow would be ignored',
          );
          const bare = await check();
          assert(bare.code === 4, 'no artifact is an error');
          assertContains(bare.err, 'no metadata artifact configured');
          assert(
            JSON.stringify(await published('cosmo')) === JSON.stringify(before),
            'the check changed nothing',
          );
        },
      );

      await t.step('unusable artifacts are errors', async () => {
        const viewsOnly = artifact(
          'views.metadata.ts',
          `export const metadata = { version: 2, models: { stats: ${
            model('public', 'stats', 'view')
          } } };\n`,
        );
        const noExport = artifact(
          'nothing.metadata.ts',
          'export const other = 1;\n',
        );
        const missing = join(artifactDir, 'absent.metadata.ts');
        // Every model table absent: an empty table list is no publication
        // (it used to reach Postgres as a syntax error).
        const ghosts = artifact(
          'ghosts.metadata.ts',
          `export const metadata = { version: 2, models: { ghost: ${
            model('public', 'ghost')
          } } };\n`,
        );
        const cases: [string, string][] = [
          [viewsOnly, 'declares no table-backed model — nothing to publish'],
          [
            ghosts,
            'none of the model tables is in the database — run `cosmo migrate` first',
          ],
          [noExport, 'does not export a cosmo metadata artifact'],
          [missing, 'cannot load the metadata artifact'],
        ];
        for (const [path, message] of cases) {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--publication',
            'unusable',
            '--metadata',
            path,
          ]);
          assert(result.code === 4, `${path} is an error`);
          assertContains(result.err, message);
        }
        assert(
          (await publicationRow('unusable')) === undefined,
          'nothing created',
        );
      });

      await t.step('--replica-identity-full applies (repeatable)', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--metadata',
          artifactPath,
          '--replica-identity-full',
          'users',
          '--replica-identity-full',
          'auth.users',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'users → REPLICA IDENTITY FULL');
        const rows = await sql`
          SELECT n.nspname, c.relreplident
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname = 'users' ORDER BY n.nspname
        `;
        assert(rows.length === 2, 'both users tables found');
        assert(
          rows.every((row) => row.relreplident === 'f'),
          `replica identity not FULL: ${JSON.stringify(rows)}`,
        );
      });

      await t.step(
        '--replica-identity-full never leaves a table unwritable (B82)',
        async () => {
          // Postgres 18 refuses UPDATE and DELETE on a table whose identity
          // holds a generated column a covering publication does not
          // publish, and FULL holds every column. A stored column is
          // published by the publication this command manages, not
          // necessarily by another; a virtual one (18's new kind — and the
          // kind a bare GENERATED ALWAYS AS gets there) by none.
          await sql.unsafe(`
            CREATE TABLE searchable (
              id serial PRIMARY KEY,
              title text NOT NULL,
              loud text GENERATED ALWAYS AS (upper(title)) STORED
            );
            CREATE TABLE ledger (
              id integer PRIMARY KEY,
              amount integer NOT NULL,
              doubled integer GENERATED ALWAYS AS (amount * 2) STORED
            ) PARTITION BY RANGE (id);
            CREATE TABLE ledger_2026 PARTITION OF ledger
              FOR VALUES FROM (0) TO (1000);
            INSERT INTO searchable (title) VALUES ('one'), ('two');
            INSERT INTO ledger (id, amount) VALUES (1, 10), (2, 20);
            -- Not this command's: the default publish_generated_columns, and
            -- the leaf reached only through its parent.
            CREATE PUBLICATION legacy FOR TABLE searchable, ledger
              WITH (publish_via_partition_root = true);
          `);
          if (pg18) {
            await sql.unsafe(`
              CREATE TABLE computed (
                id serial PRIMARY KEY,
                price integer NOT NULL,
                gross integer GENERATED ALWAYS AS (price * 2) VIRTUAL,
                net integer GENERATED ALWAYS AS (price / 2)
              );
              INSERT INTO computed (price) VALUES (10), (20);
            `);
          }
          const generatedArtifact = artifact(
            'generated.metadata.ts',
            `export const metadata = { version: 2, models: {
              searchable: ${model('public', 'searchable')},
              ledger: ${model('public', 'ledger', 'partitionedTable')},
              ${pg18 ? `computed: ${model('public', 'computed')},` : ''}
            } };\n`,
          );
          const args = [
            'subscription-setup',
            '--url',
            url,
            '--publication',
            'generated',
            '--metadata',
            generatedArtifact,
            '--replica-identity-full',
            'searchable',
            '--replica-identity-full',
            'ledger_2026',
            ...(pg18 ? ['--replica-identity-full', 'computed'] : []),
          ];
          const refused =
            'skipped — REPLICA IDENTITY FULL would make Postgres refuse every UPDATE and DELETE on it: ';
          const first = await runCli(args);
          assert(first.code === 0, `setup failed: ${first.err}`);
          await publishesGenerated('generated', first.out);
          if (pg18) {
            for (const table of ['searchable', 'ledger_2026']) {
              assertContains(
                first.out,
                `${table}: ${refused}its stored generated columns are not published by "legacy" (ALTER PUBLICATION … SET (publish_generated_columns = stored) on each first)`,
              );
              assert(
                (await identityOf('public', table)).ident === 'd',
                `${table} keeps its identity`,
              );
            }
            await sql`ALTER PUBLICATION legacy SET (publish_generated_columns = stored)`;
            const second = await runCli(args);
            assert(second.code === 0, `setup failed: ${second.err}`);
            assertContains(
              second.out,
              'publication "generated" is up to date (3 model tables)',
            );
            for (const run of [first, second]) {
              assertContains(
                run.out,
                `computed: ${refused}the identity would hold virtual generated columns (gross, net), which no publication can carry; the default identity or --tenant-key keeps it writable`,
              );
            }
            assertContains(second.out, 'searchable → REPLICA IDENTITY FULL');
            assertContains(second.out, 'ledger_2026 → REPLICA IDENTITY FULL');
            assert(
              (await identityOf('public', 'computed')).ident === 'd',
              'computed keeps its identity',
            );
          } else {
            assertContains(first.out, 'searchable → REPLICA IDENTITY FULL');
            assertContains(first.out, 'ledger_2026 → REPLICA IDENTITY FULL');
          }
          for (const table of ['searchable', 'ledger_2026']) {
            assert(
              (await identityOf('public', table)).ident === 'f',
              `${table} is FULL`,
            );
          }
          // Every table that was asked for still takes both writes.
          await sql`UPDATE searchable SET title = 'three' WHERE id = 1`;
          await sql`DELETE FROM searchable WHERE id = 2`;
          await sql`UPDATE ledger SET amount = 11 WHERE id = 1`;
          await sql`DELETE FROM ledger WHERE id = 2`;
          if (pg18) {
            await sql`UPDATE computed SET price = 11 WHERE id = 1`;
            await sql`DELETE FROM computed WHERE id = 2`;
            // …and the refusal the skip avoids is Postgres's, not a guess.
            await sql`ALTER TABLE computed REPLICA IDENTITY FULL`;
            let refusal: unknown;
            try {
              await sql`UPDATE computed SET price = 12 WHERE id = 1`;
            } catch (error) {
              refusal = error;
            }
            assertContains(
              String((refusal as { detail?: string })?.detail),
              'Replica identity must not contain unpublished generated columns',
            );
          }
          await sql.unsafe(`
            DROP PUBLICATION legacy, generated;
            DROP TABLE searchable, ledger;
            DROP TABLE IF EXISTS computed;
          `);
        },
      );

      await t.step('--tenant-key: the provisioning matrix', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--metadata',
          artifactPath,
          '--tenant-key',
          'org_id',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        const { out } = result;
        // Provisioned: index created over (pk…, org_id), identity set.
        assertContains(
          out,
          'public.projects → REPLICA IDENTITY USING INDEX projects_cosmo_ri (created on (id, org_id))',
        );
        assertContains(
          out,
          'auth.sessions → REPLICA IDENTITY USING INDEX sessions_cosmo_ri (created on (id, org_id))',
        );
        // Provisioned from a pre-existing index of our name.
        assertContains(
          out,
          'public.invoices → REPLICA IDENTITY USING INDEX invoices_cosmo_ri (existing index)',
        );
        // A covering unique is the identity; one Postgres would refuse is
        // not (B316).
        assertContains(
          out,
          'public.members → REPLICA IDENTITY USING INDEX members_org_id_id_key (existing unique index)',
        );
        assertContains(
          out,
          'public.notes → REPLICA IDENTITY USING INDEX notes_cosmo_ri (created on (id, org_id))',
        );
        // Reported, not touched.
        assertContains(
          out,
          'public.audits: left alone (REPLICA IDENTITY FULL already exposes org_id)',
        );
        assertContains(out, 'public.tokens: skipped — no primary key');
        assertContains(
          out,
          'public.drafts: skipped — org_id is nullable (ALTER TABLE "public"."drafts" ALTER COLUMN "org_id" SET NOT NULL first)',
        );
        assertContains(
          out,
          'public.settings: primary key already contains org_id — the default identity exposes it',
        );
        assertContains(
          out,
          'public.quotas: skipped — primary key contains org_id but the identity is NOTHING; ALTER TABLE "public"."quotas" REPLICA IDENTITY DEFAULT restores it',
        );
        assertContains(
          out,
          'public.seats: skipped — primary key contains org_id but the identity is USING INDEX seats_code_key;',
        );
        // A long name keeps a prefix and gains a hash, within 63 bytes.
        const longIndex = tenantIndexName(LONG_TABLE);
        assert(
          longIndex.length === 63 && longIndex.startsWith('Long_xxx') &&
            longIndex.endsWith('_cosmo_ri'),
          `long index name: ${longIndex}`,
        );
        assertContains(
          out,
          `public.${LONG_TABLE} → REPLICA IDENTITY USING INDEX ${longIndex} (created on (id, org_id))`,
        );
        assert(
          (await identityOf('public', LONG_TABLE)).index === longIndex,
          'the long table’s identity',
        );
        // Tables without the column are never mentioned.
        assert(!out.includes('public.users'), 'users has no org_id');
        assert(!out.includes('public.orgs'), 'orgs has no org_id');

        // Catalog state matches the report.
        for (
          const [schema, table] of [
            ['public', 'projects'],
            ['public', 'invoices'],
            ['public', 'notes'],
            ['auth', 'sessions'],
          ]
        ) {
          const identity = await identityOf(schema, table);
          assert(
            identity.ident === 'i' && identity.index === `${table}_cosmo_ri`,
            `${schema}.${table} identity: ${JSON.stringify(identity)}`,
          );
        }
        assert(
          (await identityOf('public', 'members')).index ===
            'members_org_id_id_key',
          'the covering unique is the identity',
        );
        const [def] = await sql`
          SELECT indexdef FROM pg_indexes
          WHERE schemaname = 'public' AND indexname = 'projects_cosmo_ri'
        `;
        assertContains(def.indexdef as string, 'UNIQUE INDEX');
        assertContains(def.indexdef as string, '(id, org_id)');
        assert(
          (await identityOf('public', 'audits')).ident === 'f',
          'FULL kept',
        );
        assert(
          (await identityOf('public', 'drafts')).ident === 'd',
          'nullable untouched',
        );
        assert(
          (await identityOf('public', 'tokens')).ident === 'd',
          'PK-less untouched',
        );
        assert(
          (await identityOf('public', 'settings')).ident === 'd',
          'PK-contains untouched',
        );
        assert(
          (await identityOf('public', 'quotas')).ident === 'n',
          'NOTHING untouched',
        );
        assert(
          (await identityOf('public', 'seats')).index === 'seats_code_key',
          'foreign identity index untouched',
        );
      });

      let rerun = '';
      await t.step('--tenant-key: idempotent re-run', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--metadata',
          artifactPath,
          '--tenant-key',
          'org_id',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        rerun = result.out;
        for (
          const table of [
            'public.projects',
            'public.invoices',
            'public.notes',
            'auth.sessions',
          ]
        ) {
          assertContains(
            result.out,
            `${table}: already provisioned (REPLICA IDENTITY USING INDEX ${
              table.split('.')[1]
            }_cosmo_ri)`,
          );
        }
        assert(
          !result.out.includes('→ REPLICA IDENTITY USING INDEX'),
          'nothing re-applied',
        );
        // Provisioned, the check finds no tenant gap (B437).
        const checked = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--publication',
          'solo',
          '--metadata',
          join(artifactDir, 'solo.metadata.ts'),
          '--check',
          '--tenant-key',
          'org_id',
        ]);
        assert(checked.code === 0, `ready: ${checked.out}${checked.err}`);
        const [{ n }] = await sql`
          SELECT count(*)::int AS n FROM pg_indexes WHERE indexname LIKE '%_cosmo_ri'
        `;
        assert(n === 5, `exactly the five indexes exist, got ${n}`);
        assertContains(
          result.out,
          'public.members: already provisioned (REPLICA IDENTITY USING INDEX members_org_id_id_key)',
        );
        assertContains(
          result.out,
          'public.invoices: already provisioned (REPLICA IDENTITY USING INDEX invoices_cosmo_ri); invoices_org_id_id_key covers the same columns, so invoices_cosmo_ri only costs writes — ALTER TABLE "public"."invoices" REPLICA IDENTITY USING INDEX "invoices_org_id_id_key"; DROP INDEX CONCURRENTLY "public"."invoices_cosmo_ri" removes it',
        );
        assert(
          !result.out.includes(
            'public.projects: already provisioned (REPLICA IDENTITY USING INDEX projects_cosmo_ri);',
          ),
          'no hint without a covering unique',
        );
      });

      await t.step(
        '--tenant-key: the duplicate hint runs as printed; a stale index of ours gives way to a covering unique (B316)',
        async () => {
          const hint = /public\.invoices: .* — (ALTER TABLE .*) removes it/
            .exec(rerun)?.[1];
          assert(hint !== undefined, `the hint: ${rerun}`);
          // DROP INDEX CONCURRENTLY runs outside a transaction: one
          // statement per call.
          for (const statement of hint.split('; ')) {
            await sql.unsafe(statement);
          }
          // A build of ours that died leaves an INVALID index behind.
          await sql.unsafe(`
            CREATE TABLE badges (
              id serial PRIMARY KEY,
              org_id integer NOT NULL,
              CONSTRAINT badges_org_id_id_key UNIQUE (org_id, id)
            );
            INSERT INTO badges (org_id) VALUES (1), (1);
          `);
          await sql
            .unsafe(
              'CREATE UNIQUE INDEX CONCURRENTLY badges_cosmo_ri ON badges (org_id)',
            )
            .then(
              () => assert(false, 'the duplicate org_id fails the build'),
              () => undefined,
            );
          try {
            const result = await runCli([
              'subscription-setup',
              '--url',
              url,
              '--metadata',
              artifactPath,
              '--tenant-key',
              'org_id',
            ]);
            assert(result.code === 0, `setup failed: ${result.err}`);
            assertContains(
              result.out,
              'public.invoices: already provisioned (REPLICA IDENTITY USING INDEX invoices_org_id_id_key)',
            );
            assert(
              !result.out.includes('invoices_cosmo_ri'),
              `the duplicate is gone: ${result.out}`,
            );
            assertContains(
              result.out,
              'public.badges: dropped INVALID index badges_cosmo_ri (an earlier build failed or was killed)\n',
            );
            assertContains(
              result.out,
              'public.badges → REPLICA IDENTITY USING INDEX badges_org_id_id_key (existing unique index)',
            );
            const [{ n }] = await sql`
              SELECT count(*)::int AS n FROM pg_indexes
              WHERE indexname = 'badges_cosmo_ri'
            `;
            assert(n === 0, 'nothing of ours left on badges');
          } finally {
            await sql.unsafe('DROP TABLE badges');
          }
        },
      );

      await t.step('the server’s notices are relayed as lines', async () => {
        // An event trigger stands in for the notices a real server sends
        // (a truncated name, a publication wal_level cannot feed): the CLI
        // prints them, where the driver's default dumped raw objects.
        await sql.unsafe(`
          CREATE FUNCTION say_ddl() RETURNS event_trigger LANGUAGE plpgsql AS
            $$ BEGIN RAISE NOTICE 'ddl: %', tg_tag; END $$;
          CREATE EVENT TRIGGER say_ddl ON ddl_command_end
            EXECUTE FUNCTION say_ddl();
        `);
        try {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--metadata',
            artifactPath,
            '--replica-identity-full',
            'public.orgs',
          ]);
          assert(result.code === 0, `setup failed: ${result.err}`);
          assertContains(
            result.out,
            'cosmo subscription-setup: server NOTICE: ddl: ALTER TABLE',
          );
        } finally {
          await sql.unsafe(`
            DROP EVENT TRIGGER say_ddl;
            DROP FUNCTION say_ddl();
            ALTER TABLE orgs REPLICA IDENTITY DEFAULT;
          `);
        }
      });

      await t.step('a server without logical decoding is refused', () => {
        refuseWalLevel('logical');
        let message = '';
        try {
          refuseWalLevel('replica');
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(
          message,
          'the server runs with wal_level = replica, and live queries need wal_level = logical',
        );
      });

      await t.step('--tenant-key: a column no table carries', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--metadata',
          artifactPath,
          '--tenant-key',
          'tenant_uuid',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'no table carries a column "tenant_uuid"');
      });

      await t.step('cosmo.json subscription.tenantKey, flag wins', async () => {
        const dir = makeProjectDir();
        writeFileSync(
          join(dir, 'cosmo.json'),
          JSON.stringify({
            metadata: artifactPath,
            subscription: { tenantKey: 'org_id' },
          }),
        );
        // Config-driven: the same provisioning report (already done).
        let result = await runCli(['subscription-setup', '--url', url], {
          cwd: dir,
        });
        assert(result.code === 0, `config run failed: ${result.err}`);
        assertContains(result.out, 'public.projects: already provisioned');
        // Flag overrides the config key.
        result = await runCli(
          ['subscription-setup', '--url', url, '--tenant-key', 'nowhere'],
          { cwd: dir },
        );
        assert(result.code === 0, `flag run failed: ${result.err}`);
        assertContains(result.out, 'no table carries a column "nowhere"');
        assert(!result.out.includes('projects'), 'config key not applied');
        rmSync(dir, { recursive: true });
      });

      await t.step(
        '--drop-slot: a missing slot is reported, exit 0',
        async () => {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--drop-slot',
            'cosmo_e2e_nowhere',
          ]);
          assert(result.code === 0, `drop failed: ${result.err}`);
          assertContains(
            result.out,
            'replication slot "cosmo_e2e_nowhere" does not exist — nothing to drop',
          );
          // --drop-slot runs alone: no publication work in the same invocation.
          assert(!result.out.includes('publication'), 'nothing else ran');
        },
      );

      await t.step('--drop-slot: an inactive slot is dropped', async () => {
        await sql`select pg_create_logical_replication_slot('cosmo_e2e_idle', 'pgoutput')`;
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--drop-slot',
          'cosmo_e2e_idle',
        ]);
        assert(result.code === 0, `drop failed: ${result.err}`);
        assertContains(result.out, 'dropped replication slot "cosmo_e2e_idle"');
        const [{ n }] = await sql`
          select count(*)::int as n from pg_replication_slots
          where slot_name = 'cosmo_e2e_idle'
        `;
        assert(n === 0, 'slot gone from the catalog');
      });

      await t.step(
        '--drop-slot: an active slot is an error naming the pid',
        async () => {
          const consumer = postgres(url, {
            publications: 'cosmo',
            slot: 'cosmo_e2e_busy',
            fetch_types: false,
          });
          const handle = await consumer.subscribe('transaction', () => {});
          try {
            const result = await runCli([
              'subscription-setup',
              '--url',
              url,
              '--drop-slot',
              'cosmo_e2e_busy',
            ]);
            assert(result.code === 4, 'active slot is an error');
            assertContains(
              result.err,
              'replication slot "cosmo_e2e_busy" is active (pid ',
            );
            assertContains(result.err, 'stop that consumer first');
          } finally {
            await handle.drop();
            await consumer.end();
          }
        },
      );

      await t.step('pull records the provisioned identity index', async () => {
        const dir = makeProjectDir();
        const base = join(dir, 'models.base.ts');
        const result = await runCli([
          'pull',
          '--url',
          url,
          '--base',
          base,
          '--no-scaffold',
        ]);
        assert(result.code === 0, `pull failed: ${result.err}`);
        const cache = readFileSync(join(dir, 'models.base.meta.json'), 'utf8');
        assertContains(cache, '"index:projects_cosmo_ri"');
        // A covering unique is read as the identity it is (B316).
        assertContains(cache, '"index:invoices_org_id_id_key"');
        assertContains(cache, '"index:members_org_id_id_key"');
        // The identity index puts org_id in a second unique constraint; the
        // business key it already had survives beside it (B49).
        assertContains(
          readFileSync(base, 'utf8'),
          "orgId: Unique<FKey<Numeric<number>>, 'projectOrgTitle' | 'projectsCosmoRi'>;",
        );
        rmSync(dir, { recursive: true });
      });
    } finally {
      rmSync(artifactDir, { recursive: true });
      await sql.end();
    }
  });
});

/** Every event a subscription emits, with a wait for the next one of a
 * type from a given index — so an event that lands while another await is
 * pending is never missed. */
function collect(sub: Loose) {
  const events: { type: string; arg: unknown }[] = [];
  const waiters: (() => void)[] = [];
  for (const type of ['data', 'error']) {
    sub.on(type, (arg: unknown) => {
      events.push({ type, arg });
      for (const wake of waiters.splice(0)) wake();
    });
  }
  return {
    events,
    async since(from: number, ms: number) {
      const deadline = Date.now() + ms;
      for (;;) {
        const hit = events.slice(from).find((e) =>
          e.type === 'data' || e.type === 'error'
        );
        if (hit !== undefined) return hit;
        const left = deadline - Date.now();
        if (left <= 0) return { type: 'nothing', arg: undefined };
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

// A table dropped and recreated under a running client leaves the
// table-list publication; its live queries would stay silent while reads
// keep working (specs/subscriptions.md "A table dropped and recreated while
// live"). A new subscribe() on a table the stream never named re-checks
// membership and fails loudly; `subscription-setup` repairs it and the old
// subscriptions resume.
test('subscription-setup: a recreated table under a running client', async (t) => {
  await withDatabase(
    'subscription_recreate',
    `CREATE TABLE posts (id serial PRIMARY KEY, title text NOT NULL);
     CREATE TABLE tags (id serial PRIMARY KEY, label text NOT NULL);
     INSERT INTO posts (title) VALUES ('one');`,
    async (url) => {
      const dir = makeProjectDir();
      const admin = postgres(url, { prepare: false });
      const flags = [
        '--url',
        url,
        '--base',
        join(dir, 'models.base.ts'),
        '--entry',
        join(dir, 'models.ts'),
        '--import',
        importSourceFor(dir),
      ];
      const metadataPath = join(dir, 'cosmo.metadata.ts');
      const pull = await runCli(['pull', ...flags]);
      assert(pull.code === 0, `pull: ${pull.err}`);
      const generated = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
      ]);
      assert(generated.code === 0, `generate: ${generated.err}`);
      const setupArgs = [
        'subscription-setup',
        '--url',
        url,
        '--publication',
        'cosmo',
        '--metadata',
        metadataPath,
      ];
      const setup = await runCli(setupArgs);
      assert(setup.code === 0, `setup: ${setup.err}`);
      const metadata = (await import(`file://${metadataPath}`)).metadata;
      const sql = postgres(url, { max: 2, publications: 'cosmo' });
      const client = createClient({
        connection: sql,
        metadata,
        subscribe: { throttle: 40 },
      }) as Loose;
      const recreate = `DROP TABLE posts;
        CREATE TABLE posts (id serial PRIMARY KEY, title text NOT NULL)`;
      try {
        const before = collect(client.post.findMany({ subscribe: true }));
        const first = await before.since(0, 8000);
        assert(first.type === 'data', `initial data, got ${first.type}`);
        // The streaming walsender is the "transport is up" gate.
        await untilStreaming(admin);

        await t.step(
          'a new subscription on the recreated table fails loudly',
          async () => {
            await admin.unsafe(recreate);
            const rows = await admin`
            select tablename from pg_publication_tables where pubname = 'cosmo'
          `;
            assert(
              !rows.some((row) => row.tablename === 'posts'),
              'the recreated table has left the publication',
            );
            const after = collect(client.post.findMany({ subscribe: true }));
            const event = await after.since(0, 8000);
            const error = after.events.find((e) => e.type === 'error') ??
              (event.type === 'error' ? event : await after.since(1, 8000));
            assert(
              error.type === 'error',
              `expected the loud error, got ${
                after.events.map((e) => e.type).join(',')
              }`,
            );
            assertContains(
              (error.arg as Error).message,
              'publication "cosmo" does not cover "public.posts" — run `cosmo subscription-setup --publication cosmo`',
            );
            // Reads on the same client are unaffected.
            assert((await client.post.count()) === 0, 'the new table reads');
          },
        );

        await t.step(
          'subscription-setup repairs it and the old subscription resumes',
          async () => {
            const repaired = await runCli(setupArgs);
            assert(repaired.code === 0, `setup: ${repaired.err}`);
            assertContains(repaired.out, 'public.posts → added');
            const from = before.events.length;
            await admin`insert into posts (title) values ('after repair')`;
            const resumed = await before.since(from, 8000);
            assert(
              resumed.type === 'data',
              `the old subscription refreshes, got ${resumed.type}`,
            );
            assert(
              (resumed.arg as Loose).data.length === 1,
              "with the recreated table's row",
            );
            // The table has streamed now: a fresh subscription on it does
            // not re-check, and refreshes like any other.
            const fresh = collect(client.post.findMany({ subscribe: true }));
            const initial = await fresh.since(0, 8000);
            assert(
              initial.type === 'data',
              `fresh initial, got ${initial.type}`,
            );
            const mark = fresh.events.length;
            await admin`insert into posts (title) values ('again')`;
            const next = await fresh.since(mark, 8000);
            assert(next.type === 'data', `fresh refresh, got ${next.type}`);
            assert(
              !fresh.events.some((e) => e.type === 'error'),
              'no error on a published table',
            );
          },
        );
      } finally {
        await client.$disconnect();
        await new Promise((resolve) => setTimeout(resolve, 100));
        await sql.end();
        await admin.end();
        rmSync(dir, { recursive: true });
      }
    },
  );
});
