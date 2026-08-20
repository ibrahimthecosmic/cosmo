// The M1 acceptance test (plans/implementation-plan.md): round-trip a fixture
// DB → pull → hand-add entry-file semantics (Custom columns, DeletedAt,
// i18n, polymorphic discriminator) → generate → the emitted models and
// metadata pass `deno check` / `deno fmt --check` untouched; `--check` goes
// red when a model changes without regenerating; re-`pull` after a DB
// migration touches only the base file (append-only entry scaffold).
import postgres from 'postgres';
import { join } from 'node:path';
import type { CosmoMetadata } from '../../src/types/mod.ts';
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

function entrySource(importSource: string): string {
  return `// user-owned entry file (test fixture)
import type {
  BelongsTo,
  Custom,
  CustomSql,
  DeletedAt,
  GeoArg,
  HasMany,
  I18nTable,
  Json,
  MaterializedView,
  ModelEntry,
  Nullable,
  TsVector,
  Unique,
  View,
} from '${importSource}';
import type {
  ArticlesBase,
  ArticleStatsBase,
  AssignmentsBase,
  AuthUsersBase,
  BookingsBase,
  CommentsBase,
  EdgeCasesBase,
  FriendShipsBase,
  PageViewsBase,
  PaymentsBase,
  PlacesBase,
  ProfilesBase,
  RevisionsBase,
  TrendingArticlesBase,
  UsersBase,
  VideosBase,
} from './models.base.ts';

export interface User extends UsersBase {
  totalFBFriends: Custom<number>;
  mutualFriends: Custom<number, { withUserId: number }>;
  legacyBlob: Nullable<string>;
  legacyTimes: Nullable<Date[]>;
  nickname: Nullable<Unique<string, string>>;
  deletedAt: DeletedAt<Date>;
}
export interface Profile extends ProfilesBase {}
export interface Article extends ArticlesBase {
  deletedAt: DeletedAt<Date>;
  title: string;
  meta: Json<{ description: string; keywords: string[] }>;
  content: string;
  search: TsVector<Article, { title: 'A'; content: 'B' }>;
  Revisions: HasMany<Revision, 'Record'>;
}
export type ArticleI18n = I18nTable<
  Article,
  'title' | 'meta' | 'content',
  'articleId'
>;
export interface Video extends VideosBase {
  Revisions: HasMany<Revision, 'Record'>;
}
export interface Comment extends CommentsBase {
  Revisions: HasMany<Revision, 'Record'>;
}
export interface FriendShip extends FriendShipsBase {}
export interface Assignment extends AssignmentsBase {}
export interface Revision extends RevisionsBase {
  Record: BelongsTo<
    Article | Video | Comment,
    'id',
    'Revisions',
    Revision,
    'recordId',
    'entity',
    {
      Article: Article;
      Video: Video;
      Comment: Comment;
      'legacy-note': Comment;
    }
  >;
}
export interface Payment extends PaymentsBase {}
export interface Place extends PlacesBase {
  distance: CustomSql<number, { from: GeoArg<4326> }>;
  nameLength: CustomSql<number>;
}
export interface Booking extends BookingsBase {}
export interface PageView extends PageViewsBase {}
export interface ArticleStats extends ArticleStatsBase {}
export interface TrendingArticle extends TrendingArticlesBase {}
export interface AuthUser extends AuthUsersBase {}
export interface EdgeCase extends EdgeCasesBase {}

export type Models = {
  user: ModelEntry<User>;
  profile: ModelEntry<Profile>;
  article: ModelEntry<Article, ArticleI18n>;
  video: ModelEntry<Video>;
  comment: ModelEntry<Comment>;
  friendShip: ModelEntry<FriendShip>;
  assignment: ModelEntry<Assignment>;
  revision: ModelEntry<Revision>;
  payment: ModelEntry<Payment>;
  place: ModelEntry<Place>;
  booking: ModelEntry<Booking>;
  pageView: ModelEntry<PageView>;
  articleStats: ModelEntry<View<ArticleStats>>;
  trendingArticle: ModelEntry<MaterializedView<TrendingArticle>>;
  authUser: ModelEntry<AuthUser>;
  edgeCase: ModelEntry<EdgeCase>;
};
`;
}

Deno.test('M1 acceptance: fixture round-trip', async (t) => {
  await withDatabase('roundtrip', readFixtureSql(), async (url) => {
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

    await t.step('pull emits base + cache + scaffold', async () => {
      const result = await runCli(['pull', ...flags]);
      assert(result.code === 0, `pull failed: ${result.err}\n${result.out}`);
      const baseText = Deno.readTextFileSync(base);
      assertContains(baseText, 'export interface UsersBase {');
      assertContains(baseText, 'id: PKey<Auto<Numeric<number>>>;');
      assertContains(baseText, 'email: Unique<string>;');
      assertContains(
        baseText,
        "authorId: Unique<FKey<Numeric<number>>, 'authorTitle'>;",
      );
      assertContains(baseText, 'occurredAt: PKey<PartitionKey<Date>>;');
      assertContains(
        baseText,
        'legacyBlob: unknown; // cosmo: unmapped type xml',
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
      assertContains(baseText, 'UsersViaFriendShipsFriend: HasManyThrough<');
      assertContains(baseText, 'UsersViaFriendShipsUser: HasManyThrough<');
      assertContains(baseText, 'UsersViaAssignments: HasOneThrough<');
      assertContains(baseText, 'ArticlesViaAssignments: HasManyThrough<');
      // Partition children never surface.
      assert(
        !baseText.includes('PageViews2026'),
        'partition child leaked into the base file',
      );
      // Scaffold registered views/matviews with their brands.
      const entryText = Deno.readTextFileSync(entry);
      assertContains(
        entryText,
        'articleStats: ModelEntry<View<ArticleStats>>;',
      );
      assertContains(
        entryText,
        'trendingArticles: ModelEntry<MaterializedView<TrendingArticles>>;',
      );
    });

    await t.step('hand-authored entry replaces the scaffold', () => {
      Deno.writeTextFileSync(entry, entrySource(importSource));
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
      assert(metadata.version === 1, 'artifact version');
      assert(metadata.sourceHash.length === 64, 'sourceHash is a sha256');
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
      assert(columns.legacyBlob.decode === 'string', 'narrowed xml decode');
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
      const editor = metadata.models.article.relations.UsersViaAssignments;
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
        ]);
        assert(fmt.ok, `deno fmt --check failed:\n${fmt.output}`);
      },
    );

    await t.step('--check: green when current, red on drift', async () => {
      const green = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
        '--check',
      ]);
      assert(green.code === 0, `expected green --check: ${green.out}`);
      assertContains(green.out, 'is current');
      Deno.writeTextFileSync(
        entry,
        Deno.readTextFileSync(entry) + '\n// edited without regenerating\n',
      );
      const red = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
        '--check',
      ]);
      assert(red.code === 1, 'expected red --check');
      assertContains(red.out, 'is stale');
      // Regenerate to restore green for the steps below.
      const regen = await runCli([
        'generate',
        ...flags,
        '--metadata',
        metadataPath,
      ]);
      assert(regen.code === 0, 'regenerate');
    });

    await t.step('re-pull after a migration: append-only entry', async () => {
      const db = postgres(url, { prepare: false });
      try {
        await db.unsafe(
          'CREATE TABLE badges (id serial PRIMARY KEY, label text NOT NULL)',
        );
      } finally {
        await db.end();
      }
      const entryBefore = Deno.readTextFileSync(entry);
      const result = await runCli(['pull', ...flags]);
      assert(result.code === 0, `re-pull failed: ${result.err}`);
      assertContains(result.out, 'appended 1 entry stub(s)');
      const entryAfter = Deno.readTextFileSync(entry);
      assert(
        entryAfter.startsWith(entryBefore),
        're-pull modified existing entry lines',
      );
      assertContains(
        entryAfter,
        'export interface Badges extends BadgesBase {}',
      );
      assertContains(
        Deno.readTextFileSync(base),
        'export interface BadgesBase {',
      );
      // Idempotent: nothing to append the second time.
      const again = await runCli(['pull', ...flags]);
      assert(again.code === 0, 're-pull twice');
      assert(
        Deno.readTextFileSync(entry) === entryAfter,
        'second re-pull touched the entry file',
      );
    });

    await Deno.remove(dir, { recursive: true });
  });
});
