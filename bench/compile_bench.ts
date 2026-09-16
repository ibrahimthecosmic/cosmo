// The read compiler (src/client/compile.ts, agg.ts, where.ts) and the
// statement cache in front of it (src/client/cache.ts).
//
// Claims measured:
//   - `specs/statement-cache.md` — a cache hit is several times cheaper than
//     the compile it replaces. `tests/unit/cache_test.ts` pins that as a
//     ratio bar (the regression gate); this reports the two numbers.
//   - `specs/query-compilation.md` — one statement per query, whatever the
//     include depth. The compile cost of depth is the number here.
//   - `specs/subscriptions.md` — the footprint walk rides along with a live
//     compile; the "footprint" group is what it adds.
import type { Fragment } from 'postgres';
import { ctx, model, QUERIES, queryNamed, sql } from './util.ts';
import type { Ctx } from '../src/client/context.ts';
import {
  compileCount,
  compileFindMany,
  compileFindOne,
  compileLiveList,
} from '../src/client/compile.ts';
import { compileAggregate, compileGroupBy } from '../src/client/agg.ts';
import type { Footprint } from '../src/client/footprint.ts';
import {
  type Compiled,
  compileThrough,
  render,
  StatementCache,
} from '../src/client/cache.ts';

type Rec = Record<string, unknown>;

// ---------------------- compile, by shape ----------------------

for (const { name, model: modelKey, query } of QUERIES) {
  Deno.bench({
    name,
    group: 'compile',
    baseline: name === 'bare',
  }, () => {
    compileFindMany(ctx(), model(modelKey), query);
  });
}

Deno.bench({ name: 'findOne', group: 'compile' }, () => {
  compileFindOne(ctx(), model('user'), { where: { id: 1 } });
});

Deno.bench({ name: 'count', group: 'compile' }, () => {
  compileCount(ctx(), model('post'), { where: { published: true } });
});

Deno.bench({ name: 'aggregate', group: 'compile' }, () => {
  compileAggregate(ctx(), model('post'), {
    where: { published: true },
    _count: true,
    _avg: { views: true },
    _sum: { views: true },
  });
});

Deno.bench({ name: 'groupBy', group: 'compile' }, () => {
  compileGroupBy(ctx(), model('post'), {
    by: ['authorId'],
    where: { published: true },
    _count: true,
    _avg: { views: true },
    having: { _avg: { views: { gt: 10 } } },
    orderBy: { authorId: 'asc' },
  });
});

// ---------------------- the statement cache ----------------------

const HOT = queryNamed('include-3');
const compileHot = (context: Ctx) =>
  compileFindMany(context, model(HOT.model), HOT.query);

/** `execute.ts#ctxFor` in miniature: a fresh context per dispatch, which is
 * what a real query pays. */
const factory = () => ctx();

function through<B extends Compiled>(
  cache: StatementCache | undefined,
  query: Rec,
  compile: (context: Ctx) => B,
): B {
  return compileThrough(cache, 'user.findMany', query, sql, factory, compile);
}

const warm = new StatementCache({ statements: 512, shadow: false });
through(warm, HOT.query, compileHot);

Deno.bench({
  name: 'miss (compile)',
  group: 'cache',
  baseline: true,
}, () => {
  through(undefined, HOT.query, compileHot);
});

Deno.bench({ name: 'hit', group: 'cache' }, () => {
  through(warm, HOT.query, compileHot);
});

// ---------------------- the footprint walk ----------------------
//
// A live compile records every table and column it touches. The pair below
// is the same statement with the recording off and on.

const LIVE = queryNamed('include-2');

Deno.bench({
  name: 'live, no footprint',
  group: 'footprint',
  baseline: true,
}, () => {
  compileLiveList(ctx(), model(LIVE.model), LIVE.query);
});

Deno.bench({ name: 'live, footprint', group: 'footprint' }, () => {
  const footprint: Footprint = new Map();
  compileLiveList(ctx({ footprint }), model(LIVE.model), LIVE.query);
});

// ---------------------- render ----------------------
//
// What the cache's own renderer costs on a hit: the statement text and
// parameter list the driver would have built (src/client/cache.ts#render).

const statement: Fragment =
  compileFindMany(ctx(), model(HOT.model), HOT.query).statement;

Deno.bench({ name: 'render', group: 'render' }, () => {
  render(sql, statement);
});
