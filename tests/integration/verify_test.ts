// specs/metadata.md "Schema verification" e2e: the one catalog statement run
// against a real database — the whole fixture, views, materialized view, i18n
// shadow table, PostGIS and Custom columns included — through `$verify()` and
// through `createClient({ verifySchema: true })`, whose gate every statement
// of the client waits on.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, SchemaMismatchError } from '../../src/mod.ts';
import {
  ADMIN_URL,
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const CUSTOM = {
  user: {
    resolvers: {
      totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
    },
  },
  place: {
    expressions: {
      distance: { sql: (s: Loose) => s`0` },
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

/** The one difference a lookup found (the assertions below are about it
 * being there as much as about what it says). */
function one<T>(value: T | undefined, label: string): T {
  assert(value !== undefined, label);
  return value;
}

/** Run `fn`, return what it threw (fail when it did not throw). */
async function thrown(fn: () => Promise<unknown>): Promise<Loose> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error, got none');
}

test('verify: the artifact against the database it was generated from', async (t) => {
  await withDatabase(
    'verify',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const admin = postgres(url, { prepare: false });
      const sql = postgres(url, { max: 2 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
      });

      await t.step('$verify() passes on a database that matches', async () => {
        // The whole fixture: tables, a view, a materialized view (which
        // `information_schema.columns` does not report at all — the reason
        // the check reads pg_catalog), the i18n shadow table, Custom
        // columns that exist in no table, PostGIS and vector columns.
        await client.$verify();
      });

      await t.step(
        'a widened type modifier is no mismatch (B400)',
        async () => {
          await admin`alter table users alter column nickname type varchar(200)`;
          await client.$verify();
          await admin`alter table users alter column nickname type text`;
          await client.$verify();
          // Narrower than the artifact's varchar(120): old writes can fail.
          await admin`alter table users alter column nickname type varchar(60)`;
          const error = await thrown(() => client.$verify());
          assert(error instanceof SchemaMismatchError, `narrowed: ${error}`);
          assertSame(
            error.differences.map((difference: Loose) => difference.actual),
            ['character varying(60)'],
            'the narrowing',
          );
          await admin`alter table users alter column nickname type varchar(120)`;
          await client.$verify();
        },
      );

      await t.step(
        'a FULL identity over an unpublished generated column: a difference, and a live start warns (B345)',
        async () => {
          const [{ version }] = await admin`
            select current_setting('server_version_num')::int as version`;
          // 13–17 have neither the option nor the rule.
          if (version < 180000) return;
          // What a database set up on 17 looks like once restored on 18: the
          // publication's definition carries no publish_generated_columns.
          await admin`create publication cosmo for table videos
                      with (publish_generated_columns = none)`;
          await admin`alter table videos replica identity full`;
          try {
            const error = await thrown(() => client.$verify());
            assert(error instanceof SchemaMismatchError, String(error));
            const found = one(
              error.differences.find((difference: Loose) =>
                difference.kind === 'replication'
              ),
              'a replication difference',
            );
            assertSame(found.model, 'video', 'the model');
            assertSame(found.relation, 'public.videos', 'the table');
            assert(
              found.message.includes('generated columns (search)') &&
                found.message.includes('cosmo subscription-setup'),
              found.message,
            );
            assert(
              error.message.includes('each line names the change'),
              `a server-side fix, not pull + generate: ${error.message}`,
            );
            // The live engine says so at start, as a warning.
            const warnings: Loose[] = [];
            const live: Loose = createClient({
              cache: CACHE_OPTIONS,
              connection: url,
              metadata,
              defaultLang: 'en',
              custom: CUSTOM as Loose,
              onWarning: (warning: Loose) => warnings.push(warning),
            });
            try {
              const sub = live.video.findMany({ subscribe: true });
              sub.on('error', () => {});
              for (let i = 0; i < 250 && warnings.length === 0; i++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              sub.destroy();
              assertSame(
                warnings.map((warning) => warning.code),
                ['unpublished-generated-columns'],
                'one warning',
              );
              assert(
                warnings[0].message.includes('public.videos'),
                warnings[0].message,
              );
            } finally {
              await live.$disconnect();
            }
            // A virtual column no publication can carry says so instead.
            await admin`alter table videos add column title_length integer
                        generated always as (length(title)) virtual`;
            const virtual = await thrown(() => client.$verify());
            assert(
              virtual.differences.some((difference: Loose) =>
                difference.message.includes(
                  'virtual generated columns (title_length)',
                )
              ),
              virtual.message,
            );
          } finally {
            await admin`alter table videos drop column if exists title_length`;
            await admin`alter table videos replica identity default`;
            await admin`drop publication cosmo`;
          }
          await client.$verify();
        },
      );

      await t.step('$verify() reports every difference at once', async () => {
        await admin`alter table comments drop column parent_id`;
        await admin`alter table users alter column name type varchar(40)`;
        await admin`alter table articles_i18n rename column lang to language`;
        await admin`drop view article_stats`;
        const error = await thrown(() => client.$verify());
        assert(
          error instanceof SchemaMismatchError,
          `a SchemaMismatchError, got ${error?.constructor?.name}`,
        );
        assertSame(error.differences.length, 4, 'four differences');
        assertSame(
          error.differences.map((difference: Loose) => difference.kind).sort(),
          ['column', 'column', 'relation', 'type'],
          'their kinds',
        );
        const byProp = (prop: string) =>
          one(
            error.differences.find((difference: Loose) =>
              difference.prop === prop
            ),
            `a difference for ${prop}`,
          );
        assertSame(byProp('parentId').model, 'comment', 'the model');
        assertSame(byProp('parentId').column, 'parent_id', 'the column');
        assertSame(
          byProp('parentId').relation,
          'public.comments',
          'the relation',
        );
        assertSame(byProp('name').kind, 'type', 'the type change');
        assertSame(byProp('name').expected, 'text', 'what the artifact says');
        assertSame(
          byProp('name').actual,
          'character varying(40)',
          'what the database has',
        );
        // The i18n lang column is named by its role: no property spells it.
        const lang = one(
          error.differences.find((difference: Loose) =>
            difference.column === 'lang'
          ),
          'a difference for the lang column',
        );
        assertSame(lang.prop, undefined, 'no property names it');
        assertSame(
          lang.relation,
          'public.articles_i18n',
          'the shadow table',
        );
        assert(
          lang.message.includes(`article's i18n lang column`),
          `named by its role, got ${lang.message}`,
        );
        const view = one(
          error.differences.find((difference: Loose) =>
            difference.kind === 'relation'
          ),
          'a difference for the dropped view',
        );
        assertSame(view.relation, 'public.article_stats', 'the dropped view');
        assertSame(view.model, 'articleStats', 'its model');
        assert(
          error.message.includes('cosmo pull') &&
            error.message.includes('cosmo generate') &&
            error.message.includes('the schema it was generated from'),
          `both remedies are in the message, got ${error.message}`,
        );
        // Nothing about the client changed: `$verify()` reports, it does
        // not hold anything back.
        assertSame(
          (await client.user.findMany({ where: { id: 1 } })).length,
          1,
          'the client still reads',
        );
      });

      await t.step(
        'enum labels and a loosened NOT NULL are drift too (B215)',
        async () => {
          await admin`alter type payment_status rename value 'settled' to 'cleared'`;
          await admin`alter type payment_status add value 'archived'`;
          await admin`alter table payments alter column fee drop not null`;
          const error = await thrown(() => client.$verify());
          assert(error instanceof SchemaMismatchError, `got ${error}`);
          const enumDiff = one(
            error.differences.find((difference: Loose) =>
              difference.kind === 'enum'
            ),
            'an enum difference',
          );
          assertSame(
            [enumDiff.model, enumDiff.prop, enumDiff.relation],
            ['payment', 'status', 'public.payments'],
            'the first column that uses it',
          );
          assertSame(
            enumDiff.message,
            'enum public.payment_status (payment.status): the database has "cleared", "archived", which the artifact lacks; the artifact has "settled", which the database lacks — re-run `cosmo pull` and `cosmo generate`',
            'both directions, named',
          );
          const loose = one(
            error.differences.find((difference: Loose) =>
              difference.kind === 'nullability'
            ),
            'a nullability difference',
          );
          assertSame(
            [loose.prop, loose.expected, loose.actual],
            ['fee', 'not null', 'nullable'],
            'the loosened column',
          );
          // The old build's query naming the renamed label is drift, not
          // bad data; a label nobody ever had is still the caller's.
          const renamed = await thrown(() =>
            client.payment.count({ where: { status: 'settled' } })
          );
          assertSame(renamed.name, 'SchemaDriftError', `got ${renamed}`);
          assertSame(
            renamed.message,
            'cosmo: the database\'s enum payment_status has no value "settled", which the metadata artifact lists — the schema changed under this client; re-run `cosmo pull` + `cosmo generate`',
            'the drift message',
          );
          const bogus = await thrown(() =>
            client.$execute`select 'bogus'::payment_status`
          );
          assertSame(bogus.name, 'PostgresError', '$execute is not mapped');
        },
      );

      await client.$disconnect();
      await sql.end();
      await admin.end();
      rmSync(dir, { recursive: true });
    },
  );
});

test('verify: verifySchema gates every statement of the client', async (t) => {
  await withDatabase(
    'verify_gate',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const admin = postgres(url, { prepare: false });

      await t.step('a client that matches runs as usual', async () => {
        const sql = postgres(url, { max: 2 });
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          verifySchema: true,
        });
        // The first statement waits for the check, the second finds the
        // gate open — and a streaming read is gated on the same answer.
        const rows: Loose[] = [];
        for await (
          const row of client.user.findMany({
            stream: { chunk: 1 },
            orderBy: { id: 'asc' },
          })
        ) rows.push(row);
        assert(rows.length > 0, 'the stream ran');
        assertSame(
          (await client.user.findMany({ where: { id: 1 } })).length,
          1,
          'and so does a read after it',
        );
        const again: Loose[] = [];
        for await (const row of client.user.findMany({ stream: true })) {
          again.push(row);
        }
        assertSame(again.length, rows.length, 'a second stream, gate open');
        await client.$disconnect();
        await sql.end();
      });

      await t.step('a drifted client fails every statement', async () => {
        await admin`alter table comments drop column parent_id`;
        const sql = postgres(url, { max: 2 });
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          verifySchema: true,
        });
        // A read on a model the change never touched: the artifact as a
        // whole is what the check answers for.
        const first = await thrown(() => client.user.findMany({}));
        assert(
          first instanceof SchemaMismatchError,
          `a SchemaMismatchError, got ${first?.constructor?.name}`,
        );
        assertSame(first.differences.length, 1, 'the one difference');
        assertSame(first.differences[0].prop, 'parentId', 'the property');
        // And it stays shut: the artifact cannot change under a running
        // client, so the answer cannot either.
        const second = await thrown(() =>
          client.user.updateMany({ where: { id: -1 }, data: { name: 'x' } })
        );
        assert(
          second instanceof SchemaMismatchError,
          `a mutation too, got ${second?.constructor?.name}`,
        );
        const streamed = await thrown(async () => {
          for await (const _row of client.user.findMany({ stream: true })) {
            // unreachable: the gate rejects before the cursor opens
          }
        });
        assert(
          streamed instanceof SchemaMismatchError,
          `a stream too, got ${streamed?.constructor?.name}`,
        );
        // `$verify()` is the same check, run fresh — it reports the same
        // thing rather than replaying the gate's answer.
        const asked = await thrown(() => client.$verify());
        assert(
          asked instanceof SchemaMismatchError && asked !== first,
          "a fresh check, not the gate's promise",
        );
        await client.$disconnect();
        await sql.end();
      });

      rmSync(dir, { recursive: true });
      await admin.end();
    },
  );
});

test('verify: a check that could not be made is not drift', async () => {
  await withDatabase(
    'verify_unreachable',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      // A database that does not exist yet: the check's own statement
      // fails, which is not evidence that the artifact is stale. The gate
      // opens, and the statement that follows meets the same failure and
      // reports it as its own — rather than being answered, for the life of
      // the client, with a boot-time connection blip.
      const admin = postgres(ADMIN_URL, { prepare: false });
      const late = `${url}_late`;
      const dbName = late.slice(late.lastIndexOf('/') + 1);
      const sql = postgres(late, { max: 1 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
        verifySchema: true,
      });
      try {
        const missing = await thrown(() => client.user.findMany({}));
        assert(
          !(missing instanceof SchemaMismatchError),
          `the database's own error, got ${missing?.constructor?.name}`,
        );
        assertSame(missing.code, '3D000', 'database does not exist');
        // Now give it the database it was looking for. The client was not
        // poisoned by the failed check, so it simply works.
        await admin.unsafe(`CREATE DATABASE ${dbName}`);
        const seeded = postgres(late, { prepare: false });
        await seeded.unsafe(`${readFixtureSql()}\n${readSeedSql()}`);
        await seeded.end();
        assertSame(
          (await client.user.findMany({ where: { id: 1 } })).length,
          1,
          'the client reads',
        );
      } finally {
        await client.$disconnect();
        await sql.end();
        await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await admin.end();
        rmSync(dir, { recursive: true });
      }
    },
  );
});
