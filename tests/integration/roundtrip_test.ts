// The M1 acceptance test (plans/history/implementation-plan.md): round-trip a
// fixture DB → pull → hand-add entry-file semantics (Custom columns, DeletedAt,
// i18n, polymorphic discriminator) → generate → the emitted models and
// metadata pass `deno check` / `deno fmt --check` untouched; `--check` goes
// red when a model changes without regenerating; re-`pull` after a DB
// migration touches only the base file (append-only entry scaffold).
import { test } from '../runtime.ts';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { join } from 'node:path';
import type { CosmoMetadata } from '../../src/types/mod.ts';
import {
  assert,
  assertContains,
  denoTool,
  fixtureEntrySource,
  importSourceFor,
  makeProjectDir,
  readFixtureSql,
  runCli,
  withDatabase,
} from './util.ts';

const DENO_JSON = new URL('../../deno.json', import.meta.url).pathname;

test('M1 acceptance: fixture round-trip', async (t) => {
  await withDatabase('roundtrip', readFixtureSql(), async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const base = join(dir, 'models.base.ts');
    const entry = join(dir, 'models.ts');
    const metadataPath = join(dir, 'cosmo.metadata.ts');
    const dataPath = join(dir, 'cosmo.metadata.json');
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

    await t.step('pull emits base + cache + scaffold', async () => {
      const result = await runCli(['pull', ...flags]);
      assert(result.code === 0, `pull failed: ${result.err}\n${result.out}`);
      const baseText = readFileSync(base, 'utf8');
      assertContains(baseText, 'export interface UsersBase {');
      assertContains(baseText, 'id: PKey<Auto<Numeric<number>>>;');
      assertContains(baseText, 'email: Unique<string>;');
      assertContains(
        baseText,
        "authorId: Unique<FKey<Numeric<number>>, 'authorTitle'>;",
      );
      // A column in two unique constraints carries both labels; a column that
      // is also its own single-column unique carries '' beside them (B49).
      assertContains(
        baseText,
        "    'ticketWorkspaceNumber' | 'ticketWorkspaceSlug'\n",
      );
      assertContains(
        baseText,
        "slug: Unique<string, '' | 'ticketWorkspaceSlug'>;",
      );
      assertContains(baseText, 'occurredAt: PKey<PartitionKey<Date>>;');
      assertContains(
        baseText,
        "legacyBlob: Nullable<Opaque<'xml'>>;",
      );
      assertContains(baseText, 'tags: ScalarList<string>;');
      assertContains(baseText, 'bigScores: Nullable<ScalarList<bigint>>;');
      assertContains(baseText, "location: Geography<'Point', 4326>;");
      assertContains(
        baseText,
        "footprint: Nullable<Geometry<'Polygon', 3857>>;",
      );
      assertContains(baseText, 'anyGeom: Nullable<Geometry>;');
      assertContains(baseText, "route: Nullable<Geometry<'LineString'>>;");
      assertContains(baseText, 'period: TstzRange;');
      assertContains(baseText, 'balance: Nullable<Decimal>;');
      assertContains(baseText, 'entity: Enum<RevisionTable>;');
      assertContains(baseText, 'export type RevisionTable =');
      assertContains(baseText, "'legacy-note'");
      // Cross-schema homonym prefix + qualified enum.
      assertContains(baseText, 'export interface AuthUsersBase {');
      assertContains(baseText, 'level: Enum<AuthRevisionTable>;');
      // Weighted tsvector parsed from the generated expression.
      assertContains(
        baseText,
        "search: TsVector<ArticlesI18nBase, { title: 'A'; content: 'B' }>;",
      );
      assertContains(
        baseText,
        "search: TsVector<VideosBase, { title: 'A'; meta: 'C' }>;",
      );
      // Relations: belongsTo dedupe, Via-suffixed inverses, throughs.
      assertContains(baseText, 'Coach: BelongsTo<');
      assertContains(baseText, 'CoachRef: BelongsTo<');
      // A belongsTo is optional exactly when its FK columns are (backlog
      // B47) — `comments.parent_id` is nullable, `article_id` is NOT NULL,
      // and both derive off the same table. Line-wrapped declarations mean
      // the check runs against whitespace-collapsed text.
      const flatBase = baseText.replace(/\s+/g, ' ');
      assertContains(flatBase, 'Parent: BelongsTo< Nullable<CommentsBase>,');
      assertContains(
        flatBase,
        "Article: BelongsTo<ArticlesBase, 'id', 'Comments', CommentsBase,",
      );
      // The hasOne inverse keeps its own null (it never depended on the FK).
      assertContains(
        flatBase,
        "Profile: HasOne<Nullable<ProfilesBase>, 'User'>;",
      );
      assertContains(baseText, 'UsersViaFriendShipsFriend: HasManyThrough<');
      assertContains(baseText, 'UsersViaFriendShipsUser: HasManyThrough<');
      assertContains(baseText, 'UserViaAssignments: HasOneThrough<');
      assertContains(baseText, 'ArticlesViaAssignments: HasManyThrough<');
      // Partition children never surface.
      assert(
        !baseText.includes('PageViews2026'),
        'partition child leaked into the base file',
      );
      // Scaffold registered views/matviews with their brands.
      const entryText = readFileSync(entry, 'utf8');
      // …under singular entry names (backlog B3): the base interface stays
      // table-literal, the stub and its `Models` key are singular.
      assertContains(entryText, 'export interface User extends UsersBase {}');
      assertContains(entryText, 'user: ModelEntry<User>;');
      assertContains(
        entryText,
        'export interface PageView extends PageViewsBase',
      );
      assertContains(
        entryText,
        'articleStat: ModelEntry<View<ArticleStat>>;',
      );
      assertContains(
        entryText,
        'trendingArticle: ModelEntry<MaterializedView<TrendingArticle>>;',
      );
    });

    await t.step('hand-authored entry replaces the scaffold', () => {
      writeFileSync(entry, fixtureEntrySource(importSource));
    });

    let metadata: CosmoMetadata;
    await t.step('generate emits the metadata artifact', async () => {
      const result = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
      ]);
      assert(
        result.code === 0,
        `generate failed: ${result.err}\n${result.out}`,
      );
      metadata = (await import(`file://${metadataPath}`)).metadata;
      assert(metadata.version === 4, 'artifact version');
      assert(metadata.sourceHash.length === 64, 'sourceHash is a sha256');
    });

    // The artifact is generated on one machine and `--check`ed on another:
    // `sourceHash` must not depend on where the tree is checked out (it once
    // hashed absolute paths, and CI's first run of examples/blog was "stale").
    await t.step('--check agrees from a different checkout path', async () => {
      const copy = makeProjectDir();
      cpSync(dir, copy, { recursive: true });
      const result = await runCli([
        'generate',
        '--base',
        join(copy, 'models.base.ts'),
        '--entry',
        join(copy, 'models.ts'),
        '--import',
        importSource,
        '--metadata',
        join(copy, 'cosmo.metadata.ts'),
        '--check',
      ]);
      assert(
        result.code === 0,
        `--check on the copied tree failed: ${result.err}\n${result.out}`,
      );
      assertContains(result.out, 'is current');
      rmSync(copy, { recursive: true });
    });

    await t.step('metadata: identity, keys, kinds', () => {
      const user = metadata.models.user;
      assert(user.table === 'users', 'user table');
      assert(user.schema === 'public', 'user schema');
      assert(user.kind === 'table', 'user kind');
      assert(
        user.replicaIdentity === 'index:users_email_key',
        'user replident',
      );
      assert(user.primaryKey.join() === 'id', 'user pk');
      assert(user.deletedAt === 'deletedAt', 'user deletedAt');
      assert(
        metadata.models.friendShip.replicaIdentity === 'full',
        'friendShip replident',
      );
      assert(
        metadata.models.profile.replicaIdentity === 'nothing',
        'profile replident',
      );
      assert(
        metadata.models.friendShip.primaryKey.join() === 'userId,friendId',
        'compound pk order',
      );
      assert(
        metadata.models.pageView.kind === 'partitionedTable',
        'pageView kind',
      );
      assert(
        metadata.models.pageView.partitionKey?.join() === 'occurredAt',
        'pageView partition key',
      );
      assert(metadata.models.articleStats.kind === 'view', 'view kind');
      assert(metadata.models.articleStats.primaryKey.length === 0, 'view pk');
      assert(
        metadata.models.trendingArticle.kind === 'materializedView',
        'matview kind',
      );
      assert(metadata.models.authUser.table === 'users', 'authUser table');
      assert(metadata.models.authUser.schema === 'auth', 'authUser schema');
    });

    await t.step('metadata: columns and decode families', () => {
      const columns = metadata.models.user.columns;
      assert(columns.id.decode === 'number' && columns.id.auto, 'id decode');
      assert(columns.tags.decode === 'scalarList:string', 'tags decode');
      assert(
        columns.bigScores.decode === 'scalarList:bigint',
        'bigScores decode',
      );
      assert(columns.settings.decode === 'json', 'settings decode');
      assert(columns.balance.decode === 'decimal', 'domain decode');
      assert(columns.legacyBlob.decode === 'opaque', 'xml is opaque');
      assert(columns.legacyBlob.pgType === 'xml', 'xml pgType');
      assert(columns.legacyBlob.column === 'legacy_blob', 'column mapping');
      assert(columns.totalFBFriends.custom === 'app', 'custom app');
      assert(
        columns.mutualFriends.custom === 'app',
        'args-bearing custom app',
      );
      const payment = metadata.models.payment.columns;
      assert(payment.id.decode === 'uuid' && payment.id.auto, 'uuid pk');
      assert(payment.amount.decode === 'decimal', 'numeric decode');
      assert(payment.fee.decode === 'bigint', 'bigint decode');
      assert(payment.receipt.decode === 'bytes', 'bytea decode');
      assert(payment.processingTime.decode === 'interval', 'interval decode');
      assert(payment.settlesAt.decode === 'time', 'time decode');
      assert(payment.settlesAtTz.decode === 'time', 'timetz decode');
      assert(payment.paidOn.decode === 'date', 'date decode');
      assert(payment.localTs.decode === 'date', 'timestamp decode');
      assert(payment.isTest.decode === 'boolean', 'boolean decode');
      assert(payment.status.decode === 'enum:paymentStatus', 'enum decode');
      const place = metadata.models.place.columns;
      assert(
        place.location.decode === 'geography' && place.location.srid === 4326,
        'geography srid',
      );
      assert(
        place.footprint.decode === 'geometry' && place.footprint.srid === 3857,
        'geometry srid',
      );
      // A bare `geometry` column carries the tagger's assumed default SRID
      // (specs/postgis.md: 4326 unless the column pins one).
      assert(
        place.anyGeom.decode === 'geometry' && place.anyGeom.srid === 4326,
        'bare geometry',
      );
      assert(place.plainSearch.decode === 'tsvector', 'plain tsvector');
      assert(place.distance.custom === 'sql', 'custom sql');
      assert(place.nameLength.custom === 'sql', 'argless custom sql');
      const booking = metadata.models.booking.columns;
      for (
        const [prop, flavor] of [
          ['period', 'tstz'],
          ['seats', 'int4'],
          ['price', 'num'],
          ['stay', 'date'],
          ['ticketBlock', 'int8'],
          ['localWindow', 'ts'],
        ] as const
      ) {
        assert(
          booking[prop].decode === `range:${flavor}`,
          `range decode ${prop}`,
        );
      }
      const video = metadata.models.video.columns;
      assert(video.search.generated, 'generated tsvector flag');
      assert(
        video.search.weights?.title === 'A' &&
          video.search.weights?.meta === 'C',
        'video tsvector weights',
      );
      assert(video.search.config === 'simple', 'literal regconfig');
      assert(video.search.configs === undefined, 'no per-lang map on videos');
      const articleSearch = metadata.models.article.columns.search;
      assert(
        articleSearch.config === 'english' &&
          articleSearch.configs?.bn === 'simple',
        'per-lang regconfig map from the shadow CASE',
      );
      assert(
        articleSearch.generated,
        'shadow-resident tsvector reads pull facts',
      );
      assert(
        metadata.models.place.columns.plainSearch.config === undefined,
        'non-generated tsvector has no config',
      );
    });

    await t.step('metadata: uniques, enums, i18n, relations', () => {
      assert(
        metadata.models.video.uniques.authorTitle?.join() === 'authorId,title',
        'compound unique order',
      );
      assert(
        metadata.models.user.uniques.email?.join() === 'email',
        'single unique',
      );
      assert(
        metadata.models.user.uniques.nickname?.join() === 'nickname',
        'authored wide-group unique',
      );
      // Every constraint a column belongs to survives the tag, so a shared
      // column lands in both groups instead of the last one written (B49).
      assert(
        metadata.models.ticket.uniques.ticketWorkspaceNumber?.join() ===
          'workspaceId,number',
        'first overlapping group keeps both columns',
      );
      assert(
        metadata.models.ticket.uniques.ticketWorkspaceSlug?.join() ===
          'workspaceId,slug',
        'second overlapping group keeps both columns',
      );
      assert(
        metadata.models.ticket.uniques.slug?.join() === 'slug',
        "the '' label still means a single-column group of its own",
      );
      const revisionEnum = metadata.enums.revisionTable;
      assert(
        revisionEnum.kind === 'enum' &&
          revisionEnum.members.join() === 'Article,Video,Comment,legacy-note',
        'enum members ordered',
      );
      const domain = metadata.enums.moneyAmount;
      assert(
        domain.kind === 'domain' && domain.baseType === 'numeric(12,2)',
        'domain baseType',
      );
      assert(
        metadata.enums.authRevisionTable !== undefined,
        'qualified enum emitted',
      );

      const i18n = metadata.models.article.i18n;
      assert(i18n !== undefined, 'article i18n wiring');
      assert(i18n.table === 'articles_i18n', 'i18n table');
      assert(i18n.langColumn === 'lang', 'i18n lang column');
      assert(i18n.parentColumn === 'article_id', 'i18n parent column');
      assert(i18n.columns.join() === 'title,meta,content', 'i18n columns');
      assert(
        metadata.models.article.columns.title.column === 'title',
        'virtual column meta from shadow',
      );

      const record = metadata.models.revision.relations.Record;
      assert(record.kind === 'belongsTo', 'polymorphic kind');
      assert(
        record.pairs.map((p) => p.join()).join(';') === 'recordId,id',
        'polymorphic pairs',
      );
      assert(
        record.discriminator?.column === 'entity',
        'discriminator column',
      );
      assert(
        record.discriminator?.map['legacy-note'] === 'comment' &&
          record.discriminator?.map['Article'] === 'article',
        'discriminator map',
      );
      const friends = metadata.models.user.relations.UsersViaFriendShipsFriend;
      assert(friends.kind === 'hasManyThrough', 'through kind');
      assert(friends.through === 'friendShip', 'through model');
      assert(
        friends.pairs.map((p) => p.join()).join(';') === 'id,userId' &&
          friends.targetPairs?.map((p) => p.join()).join(';') === 'friendId,id',
        'through pairs',
      );
      const editor = metadata.models.article.relations.UserViaAssignments;
      assert(editor.kind === 'hasOneThrough', 'hasOneThrough kind');
      const authored = metadata.models.article.relations.Revisions;
      assert(
        authored.kind === 'hasMany' &&
          authored.pairs.map((p) => p.join()).join(';') === 'id,recordId',
        'authored hasMany derived from reverse BelongsTo',
      );
      // The shadow table is not registered: its relations are dropped.
      assert(
        metadata.models.article.relations.ArticlesI18ns === undefined,
        'shadow relation dropped',
      );
    });

    await t.step(
      'emitted files pass deno check + fmt --check untouched',
      async () => {
        // The module's JSON import is part of what `deno check` resolves;
        // both JSON files are what `deno fmt` would otherwise reflow — its
        // layout is theirs, so a formatted project never sees a diff.
        const check = await denoTool(['check', base, entry, metadataPath]);
        assert(check.ok, `deno check failed:\n${check.output}`);
        const fmt = await denoTool([
          'fmt',
          '--check',
          '--config',
          DENO_JSON,
          base,
          entry,
          metadataPath,
          dataPath,
          join(dir, 'models.base.meta.json'),
        ]);
        assert(fmt.ok, `deno fmt --check failed:\n${fmt.output}`);
      },
    );

    // `sourceHash` fingerprints the extracted metadata, not the source bytes
    // (backlog B4): only a change the runtime would see is drift.
    const check = () =>
      runCli(['generate', ...flags, '--metadata', metadataPath, '--check']);
    const regenerate = async () => {
      const result = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
      ]);
      assert(result.code === 0, `regenerate: ${result.err}\n${result.out}`);
    };
    const entrySource = readFileSync(entry, 'utf8');
    const baseSource = readFileSync(base, 'utf8');

    await t.step('--check: green when current', async () => {
      const green = await check();
      assert(green.code === 0, `expected green --check: ${green.out}`);
      assertContains(green.out, 'is current');
    });

    await t.step('--check: a formatter pass is not drift', async () => {
      const artifact = readFileSync(dataPath, 'utf8');
      // What Prettier or `deno fmt` with other settings would do: quotes,
      // indentation, blank lines, comments — nothing the checker sees.
      writeFileSync(
        entry,
        '/* formatted */\n' +
          entrySource.replace(/'([^']*)'/g, '"$1"').replace(/\n\n+/g, '\n'),
      );
      writeFileSync(
        base,
        baseSource.replace(/\n {2}/g, '\n    ') +
          '\n// trailing comment\n',
      );
      const green = await check();
      assert(green.code === 0, `expected green --check: ${green.out}`);
      assertContains(green.out, 'is current');
      await regenerate();
      assert(
        readFileSync(dataPath, 'utf8') === artifact,
        'formatting left the artifact byte-identical',
      );
    });

    await t.step('--check: a compile-time-only edit is not drift', async () => {
      // A narrowed Json shape lives in the types only; the runtime routes
      // the column the same way.
      writeFileSync(
        entry,
        entrySource.replace(
          'meta: Json<{ description: string; keywords: string[] }>;',
          'meta: Json<{ description: string }>;',
        ),
      );
      const green = await check();
      assert(green.code === 0, `expected green --check: ${green.out}`);
    });

    await t.step(
      '--check: a new column is drift, regenerating heals',
      async () => {
        writeFileSync(
          entry,
          entrySource.replace(
            'export interface Profile extends ProfilesBase {}',
            'export interface Profile extends ProfilesBase {\n' +
              '  avatar: Custom<string>;\n}',
          ),
        );
        const red = await check();
        assert(red.code === 1, 'expected red --check');
        assertContains(red.out, 'is stale');
        await regenerate();
        const healed = await check();
        assert(
          healed.code === 0,
          `expected green after regenerate: ${healed.out}`,
        );
        // Back to the authored fixture for the steps below.
        writeFileSync(entry, entrySource);
        writeFileSync(base, baseSource);
        await regenerate();
      },
    );

    await t.step('re-pull after a migration: append-only entry', async () => {
      const db = postgres(url, { prepare: false });
      try {
        await db.unsafe(
          'CREATE TABLE badges (id serial PRIMARY KEY, label text NOT NULL)',
        );
      } finally {
        await db.end();
      }
      const entryBefore = readFileSync(entry, 'utf8');
      const result = await runCli(['pull', ...flags]);
      assert(result.code === 0, `re-pull failed: ${result.err}`);
      assertContains(result.out, 'appended 1 entry stub(s)');
      const entryAfter = readFileSync(entry, 'utf8');
      assert(
        entryAfter.startsWith(entryBefore),
        're-pull modified existing entry lines',
      );
      assertContains(
        entryAfter,
        '// Models entry: badge: ModelEntry<Badge>\n' +
          'export interface Badge extends BadgesBase {}',
      );
      assertContains(
        readFileSync(base, 'utf8'),
        'export interface BadgesBase {',
      );
      // Idempotent: nothing to append the second time.
      const again = await runCli(['pull', ...flags]);
      assert(again.code === 0, 're-pull twice');
      assert(
        readFileSync(entry, 'utf8') === entryAfter,
        'second re-pull touched the entry file',
      );
    });

    await t.step(
      'an entry checked out CRLF gets CRLF stubs (B352)',
      async () => {
        const db = postgres(url, { prepare: false });
        try {
          await db.unsafe(
            'CREATE TABLE stamps (id serial PRIMARY KEY, label text NOT NULL)',
          );
        } finally {
          await db.end();
        }
        writeFileSync(
          entry,
          readFileSync(entry, 'utf8').replaceAll('\n', '\r\n'),
        );
        const result = await runCli(['pull', ...flags]);
        assert(result.code === 0, `re-pull failed: ${result.err}`);
        assertContains(result.out, 'appended 1 entry stub(s)');
        const text = readFileSync(entry, 'utf8');
        assertContains(
          text,
          'export interface Stamp extends StampsBase {}\r\n',
        );
        assert(!/[^\r]\n/.test(text), 'no LF-only line in the file');
      },
    );

    rmSync(dir, { recursive: true });
  });
});
