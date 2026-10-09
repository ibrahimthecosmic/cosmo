# Validating untrusted payloads

The type layer stops a payload you _wrote_ from being wrong. It cannot stop one
that _arrived_. A request body, a form post, a queue message, a CSV row — all of
it reaches your code as `unknown`, and the line that makes it compile is a lie:

```ts
// @ts-expect-error a body is not a payload, and the cast is the bug
const data: CreatePayload<Post> = await request.json();
```

`createValidators` closes that gap with the facts cosmo already has. The
metadata artifact records every column's Postgres type, nullability, defaults,
enum members and tags, so a validator can be _derived_ rather than written: no
codegen step, no second schema to keep in sync, and no schema library as a
dependency. This guide follows the blog example; the contract is
[`specs/validators.md`](../specs/validators.md).

## One call, one validator per model

```ts
import process from 'node:process';
import { createClient, createValidators } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
  },
);

const v = createValidators<Models>(metadata);
```

`v.post.create` and `v.post.update` are validators for exactly what
`client.post.create({ data })` and `client.post.update({ data })` accept. Views
have no writable payload, so they get no entry at all.

Two ways to use one:

```ts
// safeParse: issues as data
const parsed = v.post.create.safeParse({ slug: 'hello', title: 'Hello' });
if (!parsed.ok) {
  parsed.issues[0].path; // ['body']
  parsed.issues[0].code; // 'required'
  parsed.issues[0].message; // cosmo: post.create: 'body' is required
} else {
  await client.post.create({ data: parsed.value });
}

// parse: the payload, or a throw
try {
  const data = v.comment.create.parse({ body: 'nice', postId: 1, authorId: 1 });
  await client.comment.create({ data });
} catch (error) {
  // ValidationError, carrying every issue — not just the first
}
```

The value `parse` hands back **is** the payload: pass it straight to `data`.
That matters because parsing converts as well as checks (see
[Coercion](#coercion)), so the parsed value is not always the value that came
in.

## In a route handler

The whole point is to answer a bad request with a list a client can render,
instead of a 500 from the database:

```ts
async function createPost(body: unknown): Promise<Response> {
  const parsed = v.post.create.safeParse(body);
  if (!parsed.ok) {
    return new Response(JSON.stringify({ issues: parsed.issues }), {
      status: 422,
      headers: { 'content-type': 'application/json' },
    });
  }
  const post = await client.post.create({
    data: parsed.value,
    select: { id: true, slug: true },
  });
  return new Response(JSON.stringify(post), { status: 201 });
}
```

Every issue for the payload is collected, each with a `path` from the payload
root (`['Comments', 'create', 'data', 0, 'body']` for a nested one) and a `code`
you can switch on: `required`, `unknown`, `type`, `null`, `range`, `length`,
`format`, `enum`, `empty`.

## It is a Standard Schema

Each validator implements [Standard Schema](https://standardschema.dev) v1, so
anything that speaks that interface takes one directly — tRPC, Hono, oRPC,
TanStack Form, and the rest — with no adapter:

```ts
const standard = v.post.create['~standard'];
standard.version; // 1
standard.vendor; // 'cosmo'
const result = standard.validate({ slug: 'x', title: 't', body: 'b' });
if (result.issues === undefined) {
  result.value; // the payload
}
```

Validation is synchronous, so `validate` never hands back a promise.

## What gets checked

The rules are the payload types, restated at runtime:

- **Required keys.** Every NOT NULL column without a default — minus the ones a
  payload never carries (below), minus the foreign keys a relation can wire up
  instead. `update` requires nothing.
- **Keys with no place.** A column cosmo owns (`UpdatedAt`, `Version`,
  `DeletedAt`), a generated column, a `Custom` / `CustomSql` column, a
  `TsVector` — all rejected, with a message that says which it is. So is a key
  that is not a column at all.
- **Values, per column type.** `int2` / `int4` range, `numeric(p,s)` digits,
  `varchar(n)` length in characters, `uuid` spelling, enum membership, GeoJSON
  carriers, a range's `[)` bounds, `vector(n)` dimensions, array elements, and
  JSON that JSON can actually carry (no cycles, no functions, no `undefined`
  members).
- **`null`** exactly where the column is nullable, at every depth.

A `Hidden` column is ordinary here — hidden is a rule about reads, not writes.

```ts
const rejected = v.author.create.safeParse({
  name: 'Ada',
  email: 'ada@example.com',
  createdAt: new Date(), // fine: a default, not cosmo-owned
  avatarUrl: 'http://…', // a Custom column: no place in a payload
});
if (!rejected.ok) {
  rejected.issues.map((issue) => `${issue.code} ${issue.path.join('.')}`);
  // ['unknown avatarUrl']
}
```

### Update ops are understood

`update` payloads are not just values: numeric columns take
`{ increment }`-style ops, list columns take `push` / `remove` / `set`, JSON
columns take `patch`. The validator branches exactly where the compiler
branches, so an op object is checked as an op object:

```ts
const update = v.post.update.parse({
  tags: { push: 'validated' },
  meta: { patch: [{ path: '.readingMinutes', value: 4 }] },
});
await client.post.update({ where: { slug: 'hello' }, data: update });
```

An op object with no operation in it, or with a key that is not an op, is an
issue rather than a silent no-op. A
[column reference](column-references/writes.md#writes) (`{ $ref: 'createdAt' }`)
is a `type` issue in any value or op position: a payload that arrived must not
choose which column a value is copied from — it could copy a hidden column into
a visible one. The
[database clock](querying/nested-writes.md#the-database-clock) (`{ now: true }`)
is a `type` issue too: which clock stamps a row is the server code's choice, so
write it after validating, not from the body.

### Nested writes recurse

A relation key is validated against the _target_ model's own rules, to any
depth, with the path to prove where it failed:

```ts
const nested = v.author.create.safeParse({
  name: 'Grace',
  email: 'grace@example.com',
  Posts: {
    create: {
      data: [
        { slug: 'ok', title: 'Fine', body: 'b' },
        { slug: 'bad', title: 'Missing a body' },
      ],
    },
  },
});
nested.issues?.[0].path; // ['Posts', 'create', 'data', 1, 'body']
```

A `connect` must name one whole unique group of the target — the primary key, or
a `Unique` group, all of its columns and nothing from another:

```ts
v.post.update.safeParse({
  Author: { connect: { where: { email: 'grace@example.com' } } },
}).ok; // true — email is unique
v.post.update.safeParse({
  Author: { connect: { where: { name: 'Grace' } } },
}).ok; // false — 'format Author.connect.where'
```

The foreign key a nested write fills in is not required of you: cosmo's mutation
chain writes it.

## Coercion

A JSON body has no `Date`, no `bigint`, no `Uint8Array`, and a form has nothing
but strings. By default validators accept those spellings and convert them, so
the parsed payload is usable as-is:

| Column      | Also accepts                                                 |
| ----------- | ------------------------------------------------------------ |
| a timestamp | an ISO-8601 string, or epoch milliseconds                    |
| `bigint`    | an integer number, or a string of digits                     |
| a number    | a numeric string                                             |
| `boolean`   | `'true'` / `'false'` / `'1'` / `'0'` / `1` / `0`             |
| `numeric`   | a finite number or a bigint (rendered at the column's scale) |
| `bytea`     | a base64 string, or `\x`-prefixed hex                        |

```ts
const fromForm = v.post.create.parse({
  authorId: '1', // string → number
  slug: 'coerced',
  title: 'From a form',
  body: '…',
  publishedAt: '2026-03-04T05:06:07Z', // string → Date
});
fromForm.publishedAt instanceof Date; // true
await client.post.create({ data: fromForm });
```

Coercion never widens what Postgres would accept: a string that is not a date is
a `format` issue, not an `Invalid Date` handed to the driver. Nothing else is
converted — an empty string is never read as `null`, and a single value is never
wrapped into an array unless the payload type already allowed the bare element.

Turn it off when the input is already typed:

```ts
const strict = createValidators<Models>(metadata, { coerce: false });
strict.post.create.safeParse({
  authorId: '1', // now a 'type' issue
  slug: 's',
  title: 't',
  body: 'b',
}).ok; // false
```

## Unknown keys

By default an unexpected key is an issue — for untrusted input, a key you did
not plan for is a signal, not noise. Ask for `'strip'` when the payload is a
wider object you deliberately hand over whole:

```ts
const lenient = createValidators<Models>(metadata, { unknownKeys: 'strip' });
const cleaned = lenient.comment.create.parse({
  postId: 1,
  authorId: 1,
  body: 'kept',
  csrfToken: 'dropped',
});
'csrfToken' in cleaned; // false
```

## What it does not do

- **Filters.** `where`, `select`, `include` and `orderBy` are not validated
  (only the `connect.where` inside a payload is). An operator surface is a
  different problem with a different risk profile: map your own query parameters
  onto a typed `where` rather than accepting one from a client.
- **Anything that needs the database.** Uniqueness, foreign-key existence, check
  constraints. Those answers live in Postgres and arrive as typed
  [errors](errors/README.md) — a validator that guessed would be wrong half the
  time.
- **Business rules.** There is no `.refine()`. Check your own invariants on the
  parsed value, or wrap the validator in the schema library you already use: it
  is a Standard Schema, so it composes as a leaf.

One thing it catches that Postgres would not: every payload value is cast to its
column's type, and a cast to `varchar(n)` _truncates_ where a plain insert would
have failed. Without validation an over-long string becomes a quietly shortened
row.
