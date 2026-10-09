# Typing application code: Generic code

Part of [Typing application code](README.md).

## Filters and query pieces

`Where`, `OrderBy` and `Select` type the pieces a query is assembled from, so a
filter can be built in one place and combined in another:

```ts
const live: Where<PostModel> = { publishedAt: { isNull: false } };
const newestFirst: OrderBy<PostModel> = { publishedAt: 'desc' };
const card = { id: true, slug: true, title: true } satisfies Select<PostModel>;

async function recent(extra: Where<PostModel>) {
  return await client.post.findMany({
    where: { AND: [live, extra] },
    orderBy: newestFirst,
    select: card,
  });
}
```

A piece takes [column references](../column-references/README.md) like an inline
`where` does, checked against the same model:

```ts
const edited: Where<PostModel> = { updatedAt: { gt: { $ref: 'publishedAt' } } };
await client.post.findMany({ where: { AND: [live, edited] } });
```

A whole query object is a `FindManyQuery` (`FindOneQuery`, `CountQuery`,
`CreateQuery`, … for the other verbs). Its second parameter is the client's
`langs` union and its third is whether `lang` is live on the model — `true` when
the model, or one it reaches through relations, is translated:

```ts
function pageOf(n: number): FindManyQuery<PostModel, Lang['langs'], true> {
  return {
    where: live,
    orderBy: newestFirst,
    page: n,
    pageSize: 20,
    lang: 'bn',
  };
}
async function secondPage() {
  const rows = await client.post.findMany(pageOf(2));
  return rows.map((post) => post.title);
}
```

The same rule as for rows applies, and here the compiler enforces it: a piece
typed off the entry interface points its relation filters at the pulled base
interfaces, and the client does not take it.

```ts
const entryWhere: Where<Post> = { publishedAt: { isNull: false } };
async function notAccepted() {
  // @ts-expect-error Where<Post> is the entry view; the client wants Where<PostModel>
  await client.post.findMany({ where: entryWhere });
}
```

## Clients

Three client types cover dependency injection:

- `Client<Models, Lang>` is what `createClient` returns — the models plus
  `$transaction`, `$disconnect`, `$metrics` and `$primary`. Type the app's
  singleton with it.
- `BaseClient<Models, Lang>` is the models alone. It is what a `$transaction`
  callback receives, what `$primary` is, and what a manual transaction client
  extends — so a function typed against it runs unchanged inside or outside a
  transaction, on the primary or a replica. Type the code under test with it
  ([Testing](../testing/README.md) leans on this).
- `TransactionClient<Models, Lang>` is the manual form's handle: a `BaseClient`
  with `$commit`, `$rollback` and `$savepoint`.

```ts
async function slugs(db: BaseClient<Models, Lang>): Promise<string[]> {
  const rows = await db.post.findMany({ select: { slug: true } });
  return rows.map((post) => post.slug);
}

await slugs(client);
await slugs(client.$primary);
await client.$transaction((tx) => slugs(tx));
const manual: TransactionClient<Models, Lang> = await client.$transaction();
await slugs(manual);
await manual.$rollback();

function app(db: Client<Models, Lang>) {
  return db.$transaction((tx) => slugs(tx));
}
function narrow(db: BaseClient<Models, Lang>) {
  // @ts-expect-error a BaseClient has no $transaction: compose transactions at the edge
  return db.$transaction((tx) => slugs(tx));
}
```

The `Lang` parameter is the same object you pass to `createClient`'s generics;
declaring it once as a type alias, as this guide does, keeps the three client
types and the query types in step.

## Generic code

A helper that passes a query piece through to the client does not compile as the
obvious generic:

```ts
function cardsOf<S extends Select<PostModel>>(select: S) {
  // @ts-expect-error S may carry keys Select<PostModel> does not know
  return client.post.findMany({ select });
}
```

The client refuses a key a query's shape does not know, and TypeScript cannot
prove a type parameter carries none: `S extends Select<PostModel>` admits extra
keys. Accepting it would drop that check for every caller. So the check moves to
the helper's own signature, where the literal is written: constrain `Q`, take
`Exact<Q, Shape>`, cast once inside, and return the row the client would have
computed, `FindManyRow<Model, Q>` (`FindOneRow` for a `findOne`):

```ts
type PostQuery = FindManyQuery<PostModel, Lang['langs'], true>;

/** The caller's query, over published posts only. */
function published<Q extends PostQuery>(
  query: Exact<Q, PostQuery>,
): QueryPromise<FindManyRow<PostModel, Q>[]> {
  const wide = query as PostQuery;
  return client.post.findMany({
    ...wide,
    where: { AND: [wide.where ?? {}, { publishedAt: { isNull: false } }] },
  }) as never;
}

const teasers = await published({ select: { slug: true, title: true } });
teasers[0].title; // string — the caller's projection
// @ts-expect-error not selected
teasers[0].body;
// @ts-expect-error an unknown key is refused at the call, nested ones too
await published({ select: { slug: true, titel: true } });
```

The one cast is sound because a row never claims a key the query may leave out
(a conditional pick is optional in the row, see
[projection](../querying/projection.md#projection-select-include-omit-_count)).

Two shapes are not supported. An `any` query reads `any` rows — the projection
is unknowable — so it is an escape hatch, not a recipe. And a model chosen by a
generic name, `db[model].findMany(…)` with `model: K extends keyof Models`, is a
union of differently overloaded methods TypeScript cannot call: write one
function per model, or take the model's client as the parameter.

```ts
async function countOf(posts: BaseClient<Models, Lang>['post']) {
  return await posts.count();
}
await countOf(client.post);
await client.$transaction((tx) => countOf(tx.post));
```
