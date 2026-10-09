# Typing application code: The model the client sees

Part of [Typing application code](README.md).

## The model the client sees

`Post` is what you wrote. `client.post` is typed against something slightly
different: `ClientModel<Models, 'post'>`, the same interface with every relation
re-pointed at the registered model that extends its target. A pulled base file
can only point `Post.Author` at `AuthorsBase`; the client resolves it to your
`Author`, with its `Hidden` password hash, its `Custom` avatar and whatever else
the entry file declares.

It finds it by table. Every pulled base opens with the table it mirrors, written
as a call signature — `(table: never): 'public.authors'` — and the client builds
one table-to-model index per registry, so resolving a relation is a single
lookup rather than a search through every registered model. You never write that
line: `pull` emits it, and your entry interface inherits it by extending the
base. It is not a column, and a call signature is dropped by `keyof` and by
every mapped type, so it can never be selected, filtered on, or returned in a
row.

Name these once, in a module next to the entry file:

```ts
type PostModel = ClientModel<Models, 'post'>;
type AuthorModel = ClientModel<Models, 'author'>;
```

The rule that follows: **anything handed to the client, or anything that crosses
a relation, is typed with `ClientModel`**. The bare entry interface is fine for
scalar-only facts about one model, and wrong as soon as a relation is involved:

```ts
type EntryView = Result<Post, undefined, undefined, { Author: true }>;
type ClientView = Result<PostModel, undefined, undefined, { Author: true }>;

// Through the entry interface the related author is the pulled base
// interface, password hash included …
const leaked: EntryView['Author']['passwordHash'] = null;
// … through the client model it is your Author, where the column is Hidden —
// and that is the row the query returns.
// @ts-expect-error passwordHash is Hidden on Author
const hidden: ClientView['Author']['passwordHash'] = null;
```
