// The module `cosmo seed` runs (specs/seeding.md). `cosmo.json#seed` points
// at this file; the command supplies the connection URL and the metadata
// artifact, builds the client, and disconnects when `run` returns — so what
// is left here is only which rows to write.
//
//   pnpm exec cosmo seed      # or: pnpm run seed
//
// `options` carries what `createClient` cannot infer from the artifact: this
// schema has custom columns, so their configuration is required, and the
// translated columns want a default language.
import assert from 'node:assert/strict';
import { defineSeed } from 'cosmo';
import type { Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

export default defineSeed<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  options: { custom, defaultLang: 'en' },
  run: async (client) => {
    // Re-runnable by construction: `cosmo seed` keeps no ledger, so a seed
    // that must survive a second run says so itself. The FKs cascade from
    // posts to comments and translations.
    await client.post.deleteMany({ where: {}, withDeleted: true, force: true });
    await client.author.deleteMany({ where: {} });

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
                publishedAt: new Date('2026-01-01T00:00:00Z'),
              },
              {
                slug: 'drafts',
                title: 'Still writing',
                body: 'Unpublished.',
                tags: ['meta'],
              },
              // Two more the guides read (docs/*.md, `check:docs --run`).
              {
                slug: 'hello',
                title: 'Hello',
                body: 'The short one.',
                tags: ['meta'],
                publishedAt: new Date('2026-01-02T00:00:00Z'),
              },
              {
                slug: 'drafts-are-fine',
                title: 'Drafts are fine',
                body: 'Unpublished too.',
                tags: [],
              },
            ],
          },
        },
      },
      include: { Posts: true },
    });
    assert.equal(ada.Posts.length, 4);

    // A transaction is one line when a seed wants one — `cosmo seed` does not
    // impose it (specs/seeding.md "Decisions").
    await client.$transaction(async (tx) => {
      const [hello] = await tx.post.findMany({
        where: { slug: 'hello-cosmo' },
      });
      await tx.comment.createMany({
        data: [
          { postId: hello.id, authorId: ada.id, body: 'First!' },
          { postId: hello.id, authorId: ada.id, body: 'Nice.' },
        ],
      });
    });

    console.log(
      `seeded: ${await client.author.count()} author(s), ` +
        `${await client.post.count()} post(s), ` +
        `${await client.comment.count()} comment(s)`,
    );
  },
});
