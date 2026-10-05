// Validators e2e (specs/validators.md): validators built from a real
// generated artifact, and the payload they hand back used verbatim as `data`
// — a JSON-shaped body of strings becomes a row in Postgres. The rejections
// are paired with the database's own answer: what the validator refuses, the
// server refuses too, which is the only thing that makes the checks worth
// having.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, createValidators } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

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

/** The codes of a failed parse, in order. */
function codes(result: Loose): string[] {
  return (result.issues ?? []).map((issue: Loose) =>
    `${issue.code} ${issue.path.join('.')}`
  );
}

test('validators: a parsed payload is a payload', async (t) => {
  await withDatabase(
    'validate',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const sql = postgres(url, { max: 2 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: CUSTOM as never,
        defaultLang: 'en',
      } as never);
      const v: Loose = createValidators(metadata);

      try {
        await t.step('one entry per writable model, none for views', () => {
          assert('user' in v, 'tables are there');
          assert('pageView' in v, 'so are partitioned tables');
          assert(
            !('articleStats' in v),
            'a view has no writable payload',
          );
          assert(
            !('trendingArticle' in v),
            'nor does a materialized view',
          );
        });

        await t.step('a JSON body becomes a row', async () => {
          // Everything a request body can carry: strings for numbers and
          // booleans, a nested object for jsonb, an array for text[].
          const body = {
            name: 'Parsed',
            email: 'parsed@example.com',
            tags: ['a', 'b'],
            settings: { theme: 'dark', tabs: [1, 2] },
            tiny: '7',
            ratio: '1.5',
            approx: '0.25',
            nickname: 'parsy',
            countryCode: 'BD',
            scores: ['1', '2'],
            flags: ['true', 'false'],
          };
          const data = v.user.create.parse(body);
          // The parsed payload carries the converted values, so it goes
          // straight in.
          assertSame(data.tiny, 7, 'coerced to a number');
          assertSame(data.flags[0], true, 'coerced element');
          const created = await client.user.create({
            data,
            select: {
              id: true,
              tiny: true,
              ratio: true,
              approx: true,
              nickname: true,
              countryCode: true,
              scores: true,
              flags: true,
              settings: true,
            },
          });
          assertSame(created.tiny, 7, 'smallint round-trip');
          assertSame(created.ratio, 1.5, 'double precision');
          assertSame(created.approx, 0.25, 'real');
          assertSame(created.countryCode, 'BD', 'character(2)');
          assertSame(created.scores, [1, 2], 'integer[]');
          assertSame(created.flags, [true, false], 'boolean[]');
          assertSame(created.settings.theme, 'dark', 'jsonb');
        });

        await t.step('the exotic families too', async () => {
          const user = await client.user.findOne({
            where: { email: 'parsed@example.com' },
            select: { id: true },
          });
          const body = {
            userId: user.id,
            amount: '10.25',
            fee: '900',
            processingTime: '3 days',
            settlesAt: '10:30:00',
            paidOn: '2026-02-03T00:00:00.000Z',
            localTs: '2026-02-03T04:05:06.000Z',
            status: 'settled',
            receipt: 'AQID',
          };
          const data = v.payment.create.parse(body);
          assertSame(data.fee, 900n, 'bigint from a string');
          assert(data.paidOn instanceof Date, 'date from an ISO string');
          assert(data.receipt instanceof Uint8Array, 'bytea from base64');
          const created = await client.payment.create({
            data,
            select: {
              id: true,
              amount: true,
              fee: true,
              paidOn: true,
              status: true,
              receipt: true,
              processingTime: true,
            },
          });
          assertSame(created.amount, '10.25', 'numeric');
          assertSame(created.fee, 900n, 'bigint');
          assertSame(created.status, 'settled', 'enum');
          assertSame([...created.receipt], [1, 2, 3], 'bytea');
          // The uuid primary key has a default, so the payload never named it.
          assert(typeof created.id === 'string', 'defaulted uuid');
        });

        await t.step('nested writes, validated then executed', async () => {
          // A belongsTo connect, and a through relation whose join row the
          // chain fills in — both validated against the target models.
          const data = v.article.create.parse({
            title: 'Validated',
            content: 'body',
            meta: { description: 'd', keywords: ['k'] },
            slug: 'validated',
            tags: ['t'],
            User: { connect: { where: { email: 'parsed@example.com' } } },
            LabelsViaArticleLabels: {
              create: { data: [{ relation: { name: 'fresh-label' } }] },
            },
          });
          const created = await client.article.create({
            lang: 'en',
            data,
            include: {
              LabelsViaArticleLabels: { select: { name: true } },
              User: { select: { email: true } },
            },
          });
          assertSame(created.title, 'Validated', 'the row');
          assertSame(
            created.LabelsViaArticleLabels,
            [{ name: 'fresh-label' }],
            'the nested row',
          );
          assertSame(
            created.User.email,
            'parsed@example.com',
            'the connect wired the FK',
          );
        });

        await t.step('update payloads, ops and all', async () => {
          const data = v.user.update.parse({
            tags: { push: 'c' },
            settings: { patch: [{ path: '.theme', value: 'light' }] },
            tiny: { increment: '2' },
          });
          const updated = await client.user.update({
            where: { email: 'parsed@example.com' },
            data,
            select: { tags: true, settings: true, tiny: true },
          });
          assertSame(updated.tags, ['a', 'b', 'c'], 'push');
          assertSame(updated.settings.theme, 'light', 'patch');
          assertSame(updated.tiny, 9, 'increment');
          // The database clock is the server code's to write (B286).
          const clocked = v.payment.update.safeParse({
            localTs: { now: true },
          });
          assert(!clocked.ok, 'refused');
          assertSame(
            clocked.issues.map((issue: Loose) => issue.code),
            ['type'],
            'a type issue',
          );
          assert(
            clocked.issues[0].message.includes('not the database clock'),
            clocked.issues[0].message,
          );
        });

        // What the validator refuses, Postgres refuses too — each case run
        // both ways, so the check is pinned to the server's own behavior and
        // not to our opinion of it.
        await t.step('a smallint overflow, both ways', async () => {
          const body = {
            name: 'Overflow',
            email: 'overflow@example.com',
            tags: [],
            settings: {},
            tiny: 40000,
          };
          assertSame(
            codes(v.user.create.safeParse(body)),
            ['range tiny'],
            'the validator says no',
          );
          await assertThrows(
            () => client.user.create({ data: body, select: { id: true } }),
            'out of range',
            'and so does the server',
          );
        });

        // A varchar overflow, both ways (backlog B145): payload parameters
        // are cast to the column's type without its typmod, so the server's
        // assignment cast raises 22001 where an explicit `::varchar(120)`
        // used to cut the string. The validator is only the earlier refusal.
        await t.step('a varchar overflow, both ways', async () => {
          const body = {
            name: 'Long',
            email: 'long@example.com',
            tags: [],
            settings: {},
            nickname: 'x'.repeat(121),
          };
          assertSame(
            codes(v.user.create.safeParse(body)),
            ['length nickname'],
            'the validator says no',
          );
          await assertThrows(
            () => client.user.create({ data: body, select: { id: true } }),
            'value too long',
            'and so does the server, instead of truncating',
          );
        });

        await t.step('a label outside the enum, both ways', async () => {
          const user = await client.user.findOne({
            where: { email: 'parsed@example.com' },
            select: { id: true },
          });
          const body = {
            userId: user.id,
            amount: '1',
            fee: '1',
            processingTime: '1 day',
            settlesAt: '10:00:00',
            paidOn: new Date('2026-01-01T00:00:00Z'),
            localTs: new Date('2026-01-01T00:00:00Z'),
            status: 'bogus',
          };
          assertSame(
            codes(v.payment.create.safeParse(body)),
            ['enum status'],
            'the validator says no',
          );
          await assertThrows(
            () => client.payment.create({ data: body, select: { id: true } }),
            'bogus',
            'and so does the server',
          );
        });

        await t.step('a missing NOT NULL column, both ways', async () => {
          const body = {
            name: 'NoSettings',
            email: 'nos@example.com',
            tags: [],
          };
          assertSame(
            codes(v.user.create.safeParse(body)),
            ['required settings'],
            'the validator says no',
          );
          await assertThrows(
            () => client.user.create({ data: body, select: { id: true } }),
            'settings',
            'and so does the server',
          );
        });

        await t.step(
          'cosmo-owned and generated columns are not writable',
          () => {
            // article carries UpdatedAt, Version, DeletedAt and a TsVector.
            assertSame(
              codes(v.article.create.safeParse({
                title: 't',
                content: 'c',
                meta: { description: 'd', keywords: [] },
                slug: 's',
                tags: [],
                userId: 1,
                updatedAt: new Date(),
                version: 1,
                deletedAt: null,
                search: 'x',
              })),
              [
                'unknown updatedAt',
                'unknown version',
                'unknown deletedAt',
                'unknown search',
              ],
              'all four refused',
            );
          },
        );

        await t.step('a real artifact keeps its unique groups', () => {
          // users has a DB unique (email), a cosmo-declared one (nickname)
          // and the identity primary key: any of the three connects.
          for (
            const where of [
              { id: 1 },
              { email: 'parsed@example.com' },
              { nickname: 'parsy' },
            ]
          ) {
            assertSame(
              codes(
                v.article.update.safeParse({ User: { connect: { where } } }),
              ),
              [],
              `connect by ${Object.keys(where)[0]}`,
            );
          }
          assertSame(
            codes(
              v.article.update.safeParse({
                User: { connect: { where: { name: 'Parsed' } } },
              }),
            ),
            ['format User.connect.where'],
            'a non-unique column is not a connect',
          );
        });

        await t.step('the join model addresses its compound key', () => {
          assertSame(
            codes(
              v.article.update.safeParse({
                LabelsViaArticleLabels: { set: [{ id: 1 }] },
              }),
            ),
            [],
            'the far side by its own id',
          );
          // articleLabel's primary key is (articleId, labelId): whole, or
          // not at all.
          assertSame(
            codes(
              v.article.update.safeParse({
                ArticleLabels: {
                  connect: { where: [{ articleId: 1, labelId: 1 }] },
                },
              }),
            ),
            [],
            'the whole compound key',
          );
          assertSame(
            codes(
              v.article.update.safeParse({
                ArticleLabels: { connect: { where: [{ articleId: 1 }] } },
              }),
            ),
            ['format ArticleLabels.connect.where.0'],
            'half of it is not a connect',
          );
        });
      } finally {
        await client.$disconnect();
        await sql.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
