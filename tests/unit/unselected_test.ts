// `false` in a select / include (B342): the key is not picked. Dropped at
// intake (compile.ts#withoutUnselected), down every relation level, so
// nothing past it sees one; a misspelt key is still refused, and a query
// with none comes back as the same object. No Postgres.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertThrowsMessage,
  model,
  SCHEMA,
} from './util.ts';
import { withoutUnselected } from '../../src/client/compile.ts';

const strip = (key: string, query: Record<string, unknown>) =>
  withoutUnselected(SCHEMA, model(key), query);

test('unselected: false leaves the key out, at every level', () => {
  assertEq(
    strip('user', {
      select: {
        id: true,
        name: false,
        _count: false,
        _max: false,
        posts: {
          select: { id: true, title: false, author: false },
          where: { published: true },
        },
      },
      where: { id: 1 },
    }),
    {
      select: {
        id: true,
        posts: { select: { id: true }, where: { published: true } },
      },
      where: { id: 1 },
    },
    'select',
  );
  assertEq(
    strip('post', {
      include: { author: false, tags: { include: {} }, _count: false },
    }),
    { include: { tags: { include: {} } } },
    'include',
  );
});

test('unselected: a query with nothing to drop is returned as it was', () => {
  const query = {
    select: { id: true, posts: { select: { id: true } } },
    include: undefined,
  };
  assert(strip('user', query) === query, 'the same object');
  const nested = { include: { author: true, tags: { select: { id: true } } } };
  assert(strip('post', nested) === nested, 'nor through an include');
  const bare = { where: { id: 1 } };
  assert(strip('user', bare) === bare, 'without a projection');
});

test('unselected: a misspelt key is refused even when false', () => {
  assertThrowsMessage(
    () => strip('user', { select: { nmae: false } }),
    'unknown column user.nmae',
    'select',
  );
  assertThrowsMessage(
    () => strip('post', { include: { athor: false } }),
    'unknown relation post.athor',
    'include',
  );
});

test('an unknown name leads with the names it is near, then the advice (B391)', async () => {
  const { relationOf, columnOf } = await import('../../src/client/schema.ts');
  const refused = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('expected a refusal');
  };
  // A through relation `pull` named longer than the table it reaches:
  // `TagsViaPostTag` for `Tags` is no typo away, and the message sent it to
  // re-run `generate`.
  assertEq(
    refused(() => relationOf(model('post'), 'postTags')),
    "cosmo: unknown relation post.postTags — the closest: 'tags'; the model has 'author', 'tags'; if the table has it, the metadata artifact is behind: re-run `cosmo generate` (and register any new model in `Models`)",
    'the containing name and the list',
  );
  assertEq(
    refused(() => relationOf(model('tag'), 'posts')),
    'cosmo: unknown relation tag.posts — the model has none; if the table has it, the metadata artifact is behind: re-run `cosmo generate` (and register any new model in `Models`)',
    'a model with no relations says so',
  );
  // A typo a name away keeps its did-you-mean, and nothing else.
  assertEq(
    refused(() => columnOf(model('user'), 'emial')),
    "cosmo: unknown column user.emial (did you mean 'email'?)",
    'a typo',
  );
});
