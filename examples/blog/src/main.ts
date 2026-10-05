// A small blog on cosmo, driven end to end: writes with nested relations,
// translated columns, typed reads, aggregates, soft delete, a transaction, a
// paginated result and a live query. The same file runs on both runtimes:
//   node src/main.ts            (Node ≥ 26 strips the types natively)
//   deno task start
// It asserts as it goes and exits non-zero on the first surprise, so it doubles
// as a smoke test of the installed package.
import assert from 'node:assert/strict';
import process from 'node:process';
import {
  createClient,
  type Subscription,
  type SubscriptionData,
  VersionConflictError,
} from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const url = process.env.DATABASE_URL;
if (url === undefined) throw new Error('DATABASE_URL is not set');

// `langs` is the set of translations this app writes; `defaultLang` is what an
// omitted `lang` resolves to on translated models (specs/i18n.md).
const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  { connection: url, metadata, custom, defaultLang: 'en' },
);

/** Resolve on the subscription's next `data` event. `SubscriptionData` names
 * the payload for any reactive surface (rows + count for a paginated result,
 * the bare result otherwise). */
// deno-lint-ignore no-explicit-any
function nextData<S extends Subscription<any, unknown>>(
  sub: S,
): Promise<SubscriptionData<S>> {
  return new Promise((resolve) =>
    sub.on('data', (data) => resolve(data as SubscriptionData<S>))
  );
}

// The example owns its database: start from empty. Bulk mutations always
// spell their `where`; soft-deletable rows are invisible to mutations by
// default, so `withDeleted` + `force` hard-deletes all of them (the FKs cascade
// to comments and translations).
await client.post.deleteMany({ where: {}, withDeleted: true, force: true });
await client.author.deleteMany({ where: {} });

// ── Writes: nested creates, translated columns ───────────────────────────────

const ada = await client.author.create({
  data: {
    email: 'ada@example.blog',
    name: 'Ada',
    Posts: {
      create: {
        data: [
          {
            slug: 'hello-cosmo',
            title: 'Hello, cosmo',
            body: 'A type-first ORM for Postgres.',
            tags: ['postgres', 'typescript'],
            meta: { readingMinutes: 3 },
            publishedAt: new Date('2026-09-01T09:00:00Z'),
            createdAt: new Date('2026-08-25T00:00:00Z'),
          },
          {
            slug: 'drafts-are-fine',
            title: 'Drafts are fine',
            body: 'Not published yet.',
            tags: ['meta'],
            createdAt: new Date('2026-08-30T00:00:00Z'),
          },
        ],
      },
    },
  },
  include: { Posts: { select: { id: true, slug: true, title: true } } },
});
assert.equal(ada.Posts.length, 2);
const hello = ada.Posts.find((p) => p.slug === 'hello-cosmo')!;
console.log(`created ${ada.name} with ${ada.Posts.length} posts`);

const lin = await client.author.create({
  data: { email: 'lin@example.blog', name: 'Lin' },
});

// Translated columns are written per lang: `update` upserts that lang's row.
await client.post.update({
  where: { id: hello.id },
  data: { title: 'হ্যালো, cosmo', body: 'Postgres-এর জন্য একটি ORM।' },
  lang: 'bn',
});
const inBengali = await client.post.findOne({
  where: { id: hello.id },
  lang: 'bn',
  select: { title: true },
});
assert.equal(inBengali?.title, 'হ্যালো, cosmo');
// The other post has no bn row: reads fall back to the default lang.
const fallback = await client.post.findOne({
  where: { slug: 'drafts-are-fine' },
  lang: 'bn',
  select: { title: true },
});
assert.equal(fallback?.title, 'Drafts are fine');
assert.deepEqual(
  await client.post.$translations({ where: { id: hello.id } }),
  ['bn', 'en'],
);
console.log('translations: bn written, fallback to en verified');

const commentCount = await client.comment.createMany({
  data: [
    { postId: hello.id, authorId: lin.id, body: 'Nice!' },
    { postId: hello.id, authorId: ada.id, body: 'Thanks.' },
    { postId: hello.id, authorId: lin.id, body: 'When is part two?' },
  ],
});
assert.equal(commentCount, 3);

// ── Reads: filters, includes, counts, aggregates ─────────────────────────────

const published = await client.post.findMany({
  where: {
    publishedAt: { isNull: false },
    tags: { contains: ['postgres'] },
  },
  include: {
    Author: { select: { name: true } },
    _count: { select: { Comments: true } },
  },
  orderBy: { publishedAt: 'desc' },
});
assert.equal(published.length, 1);
assert.equal(published[0].Author.name, 'Ada');
assert.equal(published[0]._count.Comments, 3);
assert.equal(published[0].meta.readingMinutes, 3);
console.log(
  `published: "${published[0].title}" by ${published[0].Author.name}, ${
    published[0]._count.Comments
  } comments`,
);

const byAuthor = await client.comment.groupBy({
  by: ['authorId'],
  _count: true,
  orderBy: { authorId: 'asc' },
});
assert.deepEqual(
  byAuthor.map((g) => [g.authorId, g._count]),
  [[ada.id, 1], [lin.id, 2]],
);

const stats = await client.post.aggregate({
  _count: true,
  _min: { createdAt: true },
});
assert.equal(stats._count, 2);
assert.ok(stats._min.createdAt instanceof Date);

// ── Custom columns: an app resolver and a SQL expression ─────────────────────

// Both are opt-in: a default read never runs the resolver or the expression.
const withAvatar = await client.author.findOne({
  where: { email: 'ada@example.blog' },
  select: { name: true, avatarUrl: true },
});
assert.match(
  withAvatar!.avatarUrl,
  /^https:\/\/avatars\.example\/[0-9a-f]{64}$/,
);
// The expression takes its argument at every site — select, where, orderBy.
const asOf = new Date('2026-09-04T00:00:00Z');
const byAge = await client.post.findMany({
  select: { slug: true, ageDays: { args: { asOf } } },
  orderBy: { ageDays: { args: { asOf }, dir: 'asc' } },
});
assert.deepEqual(
  byAge.map((p) => [p.slug, p.ageDays]),
  [['drafts-are-fine', 5], ['hello-cosmo', 10]],
);
const olderThanAWeek = await client.post.count({
  where: { ageDays: { args: { asOf }, gte: 7 } },
});
assert.equal(olderThanAWeek, 1);
console.log('custom columns: avatar resolved, posts ordered by age');

// ── Hidden columns: written, filtered, never read by accident ────────────────

// `passwordHash` is `Hidden<…>` in models.ts, so no default projection
// carries it — the row type has no such property to read.
await client.author.update({
  where: { email: 'ada@example.blog' },
  data: { passwordHash: 'argon2id$stub' },
});
const plain = await client.author.findOne({
  where: { email: 'ada@example.blog' },
});
assert.ok(!('passwordHash' in plain!));
// Naming it in `select` is the way to it, and it filters like any column.
const secret = await client.author.findOne({
  where: { email: 'ada@example.blog' },
  select: { name: true, passwordHash: true },
});
assert.equal(secret!.passwordHash, 'argon2id$stub');
assert.equal(
  await client.author.count({ where: { passwordHash: { isNull: false } } }),
  1,
);
console.log('hidden column: written and selectable, absent by default');

// ── Updates: scalar-list ops, JSON patch ─────────────────────────────────────

const retagged = await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: {
    tags: { push: ['orm'] },
    // JSON patches are path-addressed and typed against the column's shape.
    meta: { patch: [{ path: '.cover', value: 'hello.png' }] },
  },
  select: { tags: true, meta: true },
});
assert.deepEqual(retagged.tags, ['postgres', 'typescript', 'orm']);
assert.deepEqual(retagged.meta, { readingMinutes: 3, cover: 'hello.png' });
console.log(`retagged: ${retagged.tags.join(', ')}`);

// ── Soft delete ──────────────────────────────────────────────────────────────

await client.post.delete({ where: { slug: 'drafts-are-fine' } });
assert.equal(await client.post.count(), 1);
assert.equal(await client.post.count({ withDeleted: true }), 2);
const trashed = await client.post.findMany({
  onlyDeleted: true,
  select: { id: true, slug: true, deletedAt: true },
});
assert.equal(trashed[0].slug, 'drafts-are-fine');
assert.ok(trashed[0].deletedAt instanceof Date);
// The slug is unique among live posts only (a partial index), so it may
// repeat among deleted ones: a restore addresses the row by its key.
await client.post.restore({ where: { id: trashed[0].id } });
assert.equal(await client.post.count(), 2);
console.log('soft delete: excluded by default, restored');

// ── Timestamps and versions ──────────────────────────────────────────────────

// `updatedAt` and `version` are cosmo's: born at 1, bumped by every update
// above — the soft delete and the restore included — and `ifVersion` fails
// with a typed error when the row has moved on (specs/timestamps-versions.md).
const versioned = await client.post.findOne({
  where: { slug: 'drafts-are-fine' },
  select: { id: true, version: true, updatedAt: true },
});
assert.equal(versioned!.version, 3);
assert.ok(versioned!.updatedAt instanceof Date);
await assert.rejects(
  () =>
    client.post.update({
      where: { id: versioned!.id },
      ifVersion: 2, // stale
      data: { tags: { push: 'never' } },
    }),
  VersionConflictError,
);
const guarded = await client.post.update({
  where: { id: versioned!.id },
  ifVersion: 3,
  data: { tags: { push: 'fresh' } },
  select: { version: true },
});
assert.equal(guarded.version, 4);
console.log('versions: stale writer rejected, guarded update at 4');

// ── Transaction ──────────────────────────────────────────────────────────────

const moved = await client.$transaction(async (tx) => {
  const post = await tx.post.update({
    where: { slug: 'drafts-are-fine' },
    data: { Author: { connect: { where: { email: 'lin@example.blog' } } } },
    select: { authorId: true },
  });
  const count = await tx.post.count({ where: { authorId: lin.id } });
  return { post, count };
});
assert.equal(moved.post.authorId, lin.id);
assert.equal(moved.count, 1);
console.log('transaction: post reassigned');

// ── Retry, timeouts, cancellation ────────────────────────────────────────────

// The transaction knobs: a retry budget over a predicate of our own, and the
// SET LOCAL timeouts (specs/transactions.md).
class Flaky extends Error {}
let attempts = 0;
const retried = await client.$transaction(async (tx) => {
  attempts++;
  const count = await tx.post.count({});
  if (attempts < 2) throw new Flaky('once');
  return count;
}, {
  statementTimeout: 5000,
  lockTimeout: 1000,
  retry: { attempts: 3, delay: 5, on: (error) => error instanceof Flaky },
});
assert.equal(attempts, 2);
assert.equal(retried, 2);
assert.equal(client.$metrics().transactions.retries, 1);

// A signal on any query: an aborted one never reaches the database, and its
// own reason is the rejection (specs/cancellation.md).
const withdrawn = new AbortController();
withdrawn.abort(new Flaky('changed my mind'));
await assert.rejects(
  () => client.post.findMany({ signal: withdrawn.signal }),
  (error: unknown) => error instanceof Flaky,
);
const deadline = await client.post.count({ signal: AbortSignal.timeout(5000) });
assert.equal(deadline, 2);
console.log('retry: two attempts; cancellation: withdrawn before dispatch');

// ── Paginated result ─────────────────────────────────────────────────────────

const page = client.post.findMany({
  orderBy: { id: 'asc' },
  pageSize: 1,
  select: { slug: true },
  subscribe: true,
});
const first = await nextData(page);
assert.equal(first.count, 2);
assert.deepEqual(first.data.map((p) => p.slug), ['hello-cosmo']);
assert.ok(page.hasNext);
const second = nextData(page);
page.next();
assert.deepEqual((await second).data.map((p) => p.slug), ['drafts-are-fine']);
assert.ok(!page.hasNext);
page.destroy();
console.log(`pagination: ${first.count} rows over ${page.pages} pages`);

// ── Live query ───────────────────────────────────────────────────────────────

const live = client.comment.count({
  where: { postId: hello.id },
  subscribe: true,
});
live.on('error', (error) => {
  throw error;
});
assert.equal(await nextData(live), 3);
const refreshed = nextData(live);
await client.comment.create({
  data: { postId: hello.id, authorId: ada.id, body: 'Soon.' },
});
assert.equal(await refreshed, 4);
live.destroy();
console.log('live query: count refreshed after the insert');

await client.$disconnect();
console.log('ok');
