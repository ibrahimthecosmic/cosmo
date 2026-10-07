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
