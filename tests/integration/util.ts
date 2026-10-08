// Shared harness for the e2e suite: drives the CLI through `main()`
// in-process (so `deno test --coverage` sees every line) against a real
// Postgres, one scratch database per test file.
import postgres from 'postgres';
import type { Sql } from 'postgres';
import process from 'node:process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { main } from '../../src/cli/main.ts';
import type { CosmoMetadata } from '../../src/types/mod.ts';
import { denoExecutable, spawnCapture } from '../runtime.ts';

export const ADMIN_URL = process.env.COSMO_TEST_ADMIN_URL ??
  'postgres://postgres:postgres@127.0.0.1:5432/postgres';

/** Statement-cache options every e2e client is built with
 * (specs/statement-cache.md "Differential mode"): `COSMO_SHADOW_CACHE=1`
 * turns on shadow mode, so each cache hit in the corpus is also a fresh
 * compile compared bit-for-bit — the whole suite becomes the cache's
 * equivalence proof. The deno tasks set it; a plain run leaves it off. */
export const CACHE_OPTIONS = {
  shadow: process.env.COSMO_SHADOW_CACHE === '1',
};

export interface RunResult {
  code: number;
  /** console.log output, joined. */
  out: string;
  /** console.error output, joined. */
  err: string;
}

/** Run the CLI in-process with captured console + controlled cwd/env. */
export async function runCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const prevLog = console.log;
  const prevError = console.error;
  const prevCwd = process.cwd();
  const prevEnv = new Map<string, string | undefined>();
  console.log = (...parts: unknown[]) => out.push(parts.join(' '));
  console.error = (...parts: unknown[]) => err.push(parts.join(' '));
  // `process.env` is the live environment on both runtimes (Deno mirrors it
  // onto `Deno.env`), which is what `src/runtime/env.ts` reads.
  try {
    if (options.cwd !== undefined) process.chdir(options.cwd);
    for (const [name, value] of Object.entries(options.env ?? {})) {
      prevEnv.set(name, process.env[name]);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const code = await main(args);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = prevLog;
    console.error = prevError;
    process.chdir(prevCwd);
    for (const [name, value] of prevEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Create a scratch database, load `fixtureSql` into it, hand its URL to
 * `fn`, and drop it afterwards. */
/** `DROP DATABASE … WITH (FORCE)`, retried while a replication slot is still
 * active: a client ending its stream closes the socket, but the walsender
 * releases its slot only as it exits, so the drop can race it (55006
 * object_in_use — specs/durable-slots.md edge cases). */
async function dropDatabase(admin: Sql, dbName: string): Promise<void> {
  for (let attempt = 0;; attempt++) {
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== '55006' || attempt >= 50) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** A replication slot as the suite reads it: `undefined` when there is no
 * slot row at all. */
export interface SlotState {
  activePid: number | null;
  /** The holder is past `CREATE_REPLICATION_SLOT` and streaming. */
  streaming: boolean;
}

export async function slotState(
  admin: Sql,
  name: string,
): Promise<SlotState | undefined> {
  const rows = await admin<{ activePid: number | null; streaming: boolean }[]>`
    select s.active_pid as "activePid",
           coalesce(r.state, '') = 'streaming' as streaming
    from pg_replication_slots s
    left join pg_stat_replication r on r.pid = s.active_pid
    where s.slot_name = ${name}
  `;
  return rows.length === 0 ? undefined : rows[0];
}

/** Wait until `name` is a slot the server will keep — the only sound "the
 * live transport is up" gate, and the fix for backlog B10.
 *
 * A slot row is not yet a durable slot. `CREATE_REPLICATION_SLOT` creates it
 * EPHEMERAL and persists it only as the command returns, so a session that
 * goes away in between takes the slot with it — which is what an
 * `active_pid is not null` gate let a following `$disconnect` do. Neither
 * cheaper signal works: `confirmed_flush_lsn` goes non-null while the slot
 * is still ephemeral, and `active_pid` drops back to null for a moment
 * between the two replication commands (the holder releases the persisted
 * slot before `START_REPLICATION` re-acquires it). `pg_stat_replication`
 * reports `startup` for the walsender until it streams. */
export async function untilSlotStreaming(
  admin: Sql,
  name: string,
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if ((await slotState(admin, name))?.streaming) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for slot "${name}" to stream`);
}

/** A point a statement can be held at, in place of a fixed `pg_sleep`
 * (backlog B151). A statement whose SQL evaluates
 * `pg_advisory_xact_lock_shared(<key>)` blocks there while the gate is shut, its snapshot already taken, so a test can commit
 * writes "while the refresh runs" and know that they did, however slow the
 * machine. A `pg_sleep(0.4)` hog promised the same only when the writes and
 * their replication fit inside the 0.4 s. */
export interface StatementGate {
  shut(): Promise<void>;
  open(): Promise<void>;
  /** Resolves once `n` statements are waiting at the gate. */
  untilHeld(n?: number): Promise<void>;
  end(): Promise<void>;
}

export function statementGate(url: string, key: number): StatementGate {
  // A session lock on a connection of its own: the waiters take the key
  // shared, per transaction, so each is released as its statement ends.
  const holder = postgres(url, { max: 1, onnotice: () => {} });
  return {
    async shut() {
      await holder`select pg_advisory_lock(${key})`;
    },
    async open() {
      await holder`select pg_advisory_unlock(${key})`;
    },
    async untilHeld(n = 1) {
      for (let attempt = 0; attempt < 800; attempt++) {
        const [{ waiting }] = await holder<{ waiting: number }[]>`
          select count(*)::int as waiting from pg_locks
          where locktype = 'advisory' and objid = ${key} and objsubid = 1
            and database = (select oid from pg_database
                            where datname = current_database())
            and not granted
        `;
        if (waiting >= n) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`timed out waiting for ${n} statement(s) at the gate`);
    },
    end: () => holder.end(),
  };
}

/** Wait until a walsender streams from this database: the "transport is up"
 * gate for a test that needs the write to arrive as a change. One committed
 * before the stream starts reaches a live query only through the re-read at
 * its start (B194). Scoped to the database, because
 * `pg_stat_replication` lists the whole cluster: a stream some other file's
 * client left running passed an unscoped gate before this one's was up
 * (backlog B151). */
export async function untilStreaming(admin: Sql): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const [{ n }] = await admin<{ n: number }[]>`
      select count(*)::int as n
      from pg_replication_slots s
      join pg_stat_replication r on r.pid = s.active_pid
      where s.database = current_database() and r.state = 'streaming'
    `;
    if (n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for the replication stream to start');
}

/** A TCP proxy a test puts between a client and a server (round 9, B195–
 * B204): `stall` stops forwarding on the open connections it picks, both
 * ways, without closing anything — the half-open link a partition, a NAT
 * dropping state or a failover that moved the address leaves behind.
 * Connections opened after a stall pass through. `turns` counts round trips
 * the client started: client data after silence or a server answer. */
export interface FaultProxy {
  port: number;
  turns: number;
  /** `replication`: only Postgres replication connections (their startup
   * message carries `replication`); `app`: every other one. */
  stall(which?: 'all' | 'replication' | 'app'): void;
  /** Rewrites what a client sends before the server sees it: each chunk
   * goes through it (B380 swaps a COMMIT for a statement that cancels
   * itself). Unset, chunks pass unchanged. */
  rewrite: ((chunk: Uint8Array) => Uint8Array) | undefined;
  close(): Promise<void>;
}

export async function faultProxy(
  target: number,
  host = '127.0.0.1',
): Promise<FaultProxy> {
  interface Pair {
    client: net.Socket;
    upstream: net.Socket;
    stalled: boolean;
    replication: boolean | undefined;
    /** The last chunk went client → server. */
    asking: boolean;
  }
  const pairs = new Set<Pair>();
  const server = net.createServer((client) => {
    const upstream = net.connect(target, host);
    const pair: Pair = {
      client,
      upstream,
      stalled: false,
      replication: undefined,
      asking: false,
    };
    pairs.add(pair);
    client.on('data', (chunk) => {
      pair.replication ??= chunk.includes('replication\0database');
      if (pair.stalled) return;
      if (!pair.asking) proxy.turns++;
      pair.asking = true;
      upstream.write(proxy.rewrite ? proxy.rewrite(chunk as Buffer) : chunk);
    });
    upstream.on('data', (chunk) => {
      if (pair.stalled) return;
      pair.asking = false;
      client.write(chunk);
    });
    const end = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      socket.on('error', end);
      socket.on('close', end);
    }
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  const proxy: FaultProxy = {
    port: (server.address() as net.AddressInfo).port,
    turns: 0,
    rewrite: undefined,
    stall(which = 'all') {
      for (const pair of pairs) {
        if (
          which === 'all' ||
          (which === 'replication') === (pair.replication === true)
        ) pair.stalled = true;
      }
    },
    close() {
      for (const pair of pairs) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return proxy;
}

/** `url` with its host and port swapped for a local proxy's. */
export function throughProxy(url: string, port: number): string {
  const parsed = new URL(url);
  parsed.hostname = '127.0.0.1';
  parsed.port = String(port);
  return parsed.toString();
}

/** The port a Postgres URL names (5432 when it names none). */
export function portOf(url: string): number {
  return Number(new URL(url).port || 5432);
}

export async function withDatabase(
  name: string,
  fixtureSql: string | undefined,
  fn: (url: string) => Promise<void>,
  options: { encoding?: string } = {},
): Promise<void> {
  const dbName = `cosmo_e2e_${name}`;
  const admin = postgres(ADMIN_URL, { prepare: false });
  try {
    await dropDatabase(admin, dbName);
    await admin.unsafe(
      options.encoding === undefined
        ? `CREATE DATABASE ${dbName}`
        : `CREATE DATABASE ${dbName} ENCODING '${options.encoding}' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`,
    );
    const url = ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
    if (fixtureSql !== undefined) {
      const db = postgres(url, { prepare: false });
      try {
        await db.unsafe(fixtureSql);
      } finally {
        await db.end();
      }
    }
    try {
      await fn(url);
    } finally {
      await dropDatabase(admin, dbName);
    }
  } finally {
    await admin.end();
  }
}

export function readFixtureSql(): string {
  return readFileSync(new URL('./fixture.sql', import.meta.url), 'utf8');
}

/** A scratch project directory (auto-created under the system temp dir). */
export function makeProjectDir(): string {
  return mkdtempSync(join(tmpdir(), 'cosmo_e2e_'));
}

/** The import specifier emitted files should use to reach the repo's type
 * layer from `dir` (tests can't resolve the package name `cosmo`). */
export function importSourceFor(dir: string): string {
  const target = new URL('../../src/types/mod.ts', import.meta.url).pathname;
  const rel = relative(dir, target).replaceAll('\\', '/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/** The specifier reaching the repo's public entry (`src/mod.ts`) from `dir`
 * — what an emitted file needs for the runtime exports (`defineSeed`). */
export function clientSourceFor(dir: string): string {
  const target = new URL('../../src/mod.ts', import.meta.url).pathname;
  const rel = relative(dir, target).replaceAll('\\', '/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/** Run a deno subcommand (check / fmt --check) on files, returning success.
 * Used to assert emitted code type-checks and is fmt-clean untouched — on
 * both runtimes, since Deno is the checker of record for emitted files. */
export async function denoTool(
  args: string[],
): Promise<{ ok: boolean; output: string }> {
  const result = await spawnCapture(denoExecutable(), args);
  return { ok: result.code === 0, output: result.stdout + result.stderr };
}

/** The hand-authored entry file matching fixture.sql — the M1 round-trip's
 * "user-owned" half (Custom columns, DeletedAt, i18n, the polymorphic
 * discriminator), shared by the roundtrip and read-path suites. */
export function fixtureEntrySource(importSource: string): string {
  return `// user-owned entry file (test fixture)
import type {
  BelongsTo,
  Custom,
  CustomSql,
  DeletedAt,
  GeoArg,
  HasMany,
  HasManyThrough,
  I18nTable,
  Json,
  MaterializedView,
  ModelEntry,
  Nullable,
  Opaque,
  TsVector,
  Unique,
  UpdatedAt,
  Version,
  View,
} from '${importSource}';
import type {
  ApiKeysBase,
  ArticleLabelsBase,
  ArticlesBase,
  ArticleStatsBase,
  AssignmentsBase,
  AuthUsersBase,
  BookingsBase,
  CommentsBase,
  CountersBase,
  DocumentsBase,
  EdgeCasesBase,
  FriendShipsBase,
  LabelsBase,
  PageViewsBase,
  PaymentsBase,
  PlacesBase,
  ProfilesBase,
  RevisionsBase,
  TaggingsBase,
  TicketsBase,
  TopicsBase,
  TrendingArticlesBase,
  UsersBase,
  VideosBase,
} from './models.base.ts';

export interface User extends UsersBase {
  /** Resolved in the app; counts the user's friends on Facebook. */
  totalFBFriends: Custom<number>;
  mutualFriends: Custom<number, { withUserId: number }>;
  nickname: Nullable<Unique<string, string>>;
  deletedAt: DeletedAt<Date>;
}
/** A user's public profile (entry-file doc). */
export interface Profile extends ProfilesBase {}
export interface Article extends ArticlesBase {
  deletedAt: DeletedAt<Date>;
  updatedAt: UpdatedAt<Date>;
  version: Version<number>;
  title: string;
  meta: Json<{ description: string; keywords: string[] }>;
  content: string;
  search: TsVector<Article, { title: 'A'; content: 'B' }>;
  Revisions: HasMany<Revision, 'Record'>;
  Taggings: HasMany<Tagging, 'Taggable'>;
  Topics: HasManyThrough<
    Topic,
    'id',
    'Articles',
    Tagging,
    'taggableId' | 'topicId'
  >;
}
export type ArticleI18n = I18nTable<
  Article,
  'title' | 'meta' | 'content',
  'articleId'
>;
export interface Video extends VideosBase {
  Revisions: HasMany<Revision, 'Record'>;
  Taggings: HasMany<Tagging, 'Taggable'>;
  Topics: HasManyThrough<
    Topic,
    'id',
    'Videos',
    Tagging,
    'taggableId' | 'topicId'
  >;
}
export interface Topic extends TopicsBase {
  Articles: HasManyThrough<
    Article,
    'id',
    'Topics',
    Tagging,
    'topicId' | 'taggableId'
  >;
  Videos: HasManyThrough<
    Video,
    'id',
    'Topics',
    Tagging,
    'topicId' | 'taggableId'
  >;
}
export interface Tagging extends TaggingsBase {
  Taggable: BelongsTo<
    Article | Video,
    'id',
    'Taggings',
    Tagging,
    'taggableId',
    'taggableType',
    { Article: Article; Video: Video }
  >;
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
export interface ApiKey extends ApiKeysBase {}
export interface Counter extends CountersBase {}
export interface Label extends LabelsBase {}
export interface ArticleLabel extends ArticleLabelsBase {}
// The ltree carrier narrowed past text: the client's scalars.ltree codec
// turns 'docs.api' into ['docs', 'api'] and back
// (specs/extensible-scalars.md).
export interface Document extends DocumentsBase {
  path: Opaque<'ltree', string[]>;
}
// A column in two unique constraints: workspaceId's tag carries both labels
// (B49). Nothing is re-declared here — the pulled base is the whole model.
export interface Ticket extends TicketsBase {}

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
  apiKey: ModelEntry<ApiKey>;
  counter: ModelEntry<Counter>;
  label: ModelEntry<Label>;
  articleLabel: ModelEntry<ArticleLabel>;
  document: ModelEntry<Document>;
  ticket: ModelEntry<Ticket>;
  topic: ModelEntry<Topic>;
  tagging: ModelEntry<Tagging>;
};
`;
}

export function readSeedSql(): string {
  return readFileSync(new URL('./seed.sql', import.meta.url), 'utf8');
}

/** pull + hand-authored entry + generate against `url`, in a scratch
 * project dir; returns the imported metadata artifact. Callers remove
 * `dir` when done. */
export async function generateFixtureArtifacts(
  url: string,
  entrySource: (importSource: string) => string = fixtureEntrySource,
): Promise<{ dir: string; metadataPath: string; metadata: CosmoMetadata }> {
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
  assert(pull.code === 0, `pull failed: ${pull.err}\n${pull.out}`);
  writeFileSync(entry, entrySource(importSource));
  const generate = await runCli([
    'generate',
    ...flags,
    '--metadata',
    metadataPath,
  ]);
  assert(
    generate.code === 0,
    `generate failed: ${generate.err}\n${generate.out}`,
  );
  const metadata = (await import(`file://${metadataPath}`)).metadata;
  return { dir, metadataPath, metadata };
}

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

export function assertContains(
  haystack: string,
  needle: string,
): void {
  if (!haystack.includes(needle)) {
    throw new Error(
      `expected output to contain ${JSON.stringify(needle)}, got:\n${haystack}`,
    );
  }
}
