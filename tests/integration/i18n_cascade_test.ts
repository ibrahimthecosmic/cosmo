// A hard delete of a translated row returns it as it was (B425). The
// shadow rows go with the row (`ON DELETE CASCADE`, specs/i18n.md), and a
// child that cascades too makes the delete re-read its returned tree after
// the actions ran (B320) — where the shadow rows were already gone: the
// translated columns came back `null` under a `string` type, with a
// warning that blamed rows written outside cosmo.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
create table guides (
  id int primary key,
  slug text not null unique,
  deleted_at timestamptz
);
create table guides_i18n (
  guide_id int not null references guides (id) on delete cascade,
  lang text not null,
  title text not null,
  primary key (guide_id, lang)
);
create table steps (
  id int primary key,
  guide_id int not null references guides (id) on delete cascade,
  body text not null
);
`;

const entry = (importSource: string) => `
import type { DeletedAt, I18nTable, ModelEntry } from '${importSource}';
import type { GuidesBase, StepsBase } from './models.base.ts';
export interface Guide extends GuidesBase {
  deletedAt: DeletedAt<Date>;
  title: string;
}
export type GuideI18n = I18nTable<Guide, 'title', 'guideId'>;
export interface Step extends StepsBase {}
export type Models = {
  guide: ModelEntry<Guide, GuideI18n>;
  step: ModelEntry<Step>;
};
`;

test('a hard delete returns its translations (B425)', async (t) => {
  await withDatabase('i18n_cascade', SCHEMA, async (url) => {
    const { dir, metadata } = await generateFixtureArtifacts(url, entry);
    const warned: string[] = [];
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      defaultLang: 'en',
      onWarning: (warning: Loose) => warned.push(warning.message),
    } as never);
    const guide = async (id: number) => {
      await client.guide.create({
        lang: 'en',
        data: {
          id,
          slug: `g${id}`,
          title: `Guide ${id}`,
          Steps: { create: { data: [{ id: id * 10, body: 'step' }] } },
        },
      });
    };
    try {
      await t.step('the singular delete, forced', async () => {
        await guide(1);
        const row = await client.guide.delete({
          where: { id: 1 },
          force: true,
          include: { Steps: true },
        });
        assert(row.title === 'Guide 1', `returned ${JSON.stringify(row)}`);
        assert(row.Steps.length === 0, 'its steps went with it');
      });

      await t.step('a soft delete, then the purge', async () => {
        await guide(2);
        const soft = await client.guide.delete({ where: { id: 2 } });
        assert(soft.title === 'Guide 2', `soft: ${JSON.stringify(soft)}`);
        const purged = await client.guide.delete({
          where: { id: 2 },
          withDeleted: true,
          force: true,
        });
        assert(purged.title === 'Guide 2', `purge: ${JSON.stringify(purged)}`);
      });

      await t.step('a streamed deleteMany, forced', async () => {
        await guide(3);
        await guide(4);
        const rows: Loose[] = [];
        for await (
          const row of client.guide.deleteMany({
            where: { id: { in: [3, 4] } },
            force: true,
            stream: true,
            // A relation in the returned tree is what sends a row through
            // the re-read; scalars alone come straight off the delete.
            select: { id: true, title: true, Steps: true },
          })
        ) rows.push(row);
        const titles = rows.map((row) => row.title).sort();
        assert(
          JSON.stringify(titles) === '["Guide 3","Guide 4"]',
          `streamed ${JSON.stringify(rows)}`,
        );
        assert(
          rows.every((row) => row.Steps.length === 0),
          'their steps went with them',
        );
      });

      await t.step('nothing was blamed on the data', () => {
        assert(warned.length === 0, `warned: ${warned.join(' | ')}`);
      });
    } finally {
      await client.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
