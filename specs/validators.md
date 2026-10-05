# Validators

`createValidators` turns the metadata artifact into runtime validators for the
payloads `create` and `update` accept. The type layer already rejects a bad
payload a developer _wrote_; nothing rejects a bad payload that _arrived_ — a
JSON body, a form post, a queue message, a CSV row. `data` is typed
`CreatePayload<Model>`, and `body as CreatePayload<Model>` is a lie the compiler
believes.

```ts
import { createValidators } from 'cosmo';
import { metadata, type Models } from './cosmo/metadata.ts';

const v = createValidators<Models>(metadata);

app.post('/posts', async (req, res) => {
  const parsed = v.post.create.safeParse(await req.json());
  if (!parsed.ok) return res.status(422).json({ issues: parsed.issues });
  res.json(await client.post.create({ data: parsed.value }));
});
```

Each validator is a **Standard Schema v1** schema, so it also drops straight
into tRPC, Hono, oRPC, TanStack Form and anything else that speaks the interface
— no adapter, and no schema library as a dependency.

## Why not emitted Zod

The backlog's candidate fix (B16) was `generate --validators` emitting Zod
objects per model, the way drizzle-zod does. Rejected, for three reasons:

1. **The facts are already at runtime.** The artifact carries `pgType`,
   `nullable`, `auto`, `generated`, enum members, `dims`, SRIDs, custom and
   hidden marks. A generic builder reads them and needs no codegen step, no
   second artifact to keep current, no `--check` surface, and no way to go
   stale.
2. **Zod cannot express the interesting half without hand-written refinements.**
   `int4` range, `varchar(n)` length, `numeric(p,s)` digits, `vector(n)`
   dimensions, a range's bounds spelling, a GeoJSON carrier — each is a
   `.refine()` we would have to emit anyway. Emitting our own checks is the same
   work with none of the version skew (zod 3 vs 4 renamed half the string API).
3. **A dependency for a codegen output is a dependency for the consumer.** cosmo
   has one runtime dependency (the driver). Standard Schema is an interface, not
   a package: implementing it costs nothing and reaches every consumer Zod would
   have.

A user who wants Zod specifically still has `CreatePayload<Model>` to type a
hand-written schema against, and `satisfies` to prove the two agree.

## Surface

```ts
export function createValidators<M extends ModelsCombined>(
  metadata: CosmoMetadata,
  options?: ValidatorOptions,
): Validators<M>;

export type ValidatorOptions = {
  /** Accept the JSON spellings of values JSON has no type for, and convert
   * them (default `true`). See "Coercion". */
  coerce?: boolean;
  /** What to do with a key the payload has no place for (default `'error'`).
   * `'strip'` drops it from the parsed value instead. */
  unknownKeys?: 'error' | 'strip';
};

export type Validators<M extends ModelsCombined> = {
  [Key in WritableModelKey<M>]: ModelValidators<ClientModel<M, Key>>;
};

export type ModelValidators<Model> = {
  create: Validator<CreatePayload<Model>>;
  update: Validator<UpdatePayload<Model>>;
};

export interface Validator<Output> extends StandardSchemaV1<unknown, Output> {
  /** The parsed value, or `ValidationError`. */
  parse(value: unknown): Output;
  safeParse(value: unknown): ParseResult<Output>;
}

export type ParseResult<Output> =
  | { ok: true; value: Output; issues?: undefined }
  | { ok: false; value?: undefined; issues: readonly ValidationIssue[] };
```

`StandardSchemaV1` is cosmo's own copy of the interface (the spec is meant to be
copied, not depended on): `~standard` carries `version: 1`, `vendor: 'cosmo'`, a
synchronous `validate`, and the `types` witness that lets
`StandardSchemaV1.InferOutput` name `CreatePayload<Model>`.

Views and materialized views have no writable payloads, so `Validators<M>` has
no key for them — `WritableModelKey<M>` drops every `ViewTag` /
`MaterializedTag` model, and the runtime builds no entry.

### Issues

```ts
export type ValidationIssue = {
  /** Human-readable, prefixed with the model and verb. */
  message: string;
  /** Property path from the payload root: `['author', 'create', 'email']`,
   * `['tags', 2]`. Standard Schema's `PathSegment` form is accepted there. */
  path: readonly (string | number)[];
  /** Machine-readable reason, for a form that renders its own copy. */
  code: ValidationCode;
};

export type ValidationCode =
  | 'required' // a required column was absent
  | 'unknown' // a key with no place in the payload
  | 'type' // wrong JS type for the column's family
  | 'null' // null on a NOT NULL column
  | 'range' // outside the PG type's domain (int4, numeric digits, dims)
  | 'length' // longer than varchar(n) / char(n)
  | 'format' // uuid, decimal, GeoJSON, range bounds, base64
  | 'enum' // not a member of the enum type
  | 'empty'; // an op object with no operation in it
```

`ValidationError extends CosmoError` carries `issues` and the model/verb, and
its message is the first issue plus a count. Every issue for the payload is
collected — validation does not stop at the first one, because a form wants them
all.

## What a payload validator checks

The rules are `CreatePayload` / `UpdatePayload` (`inputs.md`) restated as
runtime checks, read off the artifact.

**Keys.** A create payload's required keys are the model's columns minus the
ones the payload type excludes — `generated`, `custom` (`app` and `sql`),
TsVector, `deletedAt`, `updatedAt`, `version` — minus the optional ones: `auto`
(serial / identity / defaulted), `nullable`, and every belongs-to FK column
(`relations[].pairs`' local keys — the row can be wired up through the relation
instead). `Hidden` columns are ordinary here: hidden is a projection rule, not a
write rule. An update payload requires nothing and accepts the same key set.
Anything else is an `unknown` issue naming the key — including a column that
exists but is cosmo-owned, whose message says so.

**Values, per decode family.** The accepted JS value is the one the encode path
(`payload.ts`) accepts, and the check is the one Postgres would apply on
arrival:

| Family                 | Accepts                                         | Checked                                                         |
| ---------------------- | ----------------------------------------------- | --------------------------------------------------------------- |
| `number`               | `number`                                        | finite; `int2`/`int4` range; integer-ness for integer types     |
| `bigint`               | `bigint`                                        | `int8` range                                                    |
| `decimal`              | `string`                                        | numeric literal; `numeric(p,s)` precision and scale             |
| `string`               | `string`                                        | `varchar(n)` / `char(n)` length in characters                   |
| `boolean`              | `boolean`                                       | —                                                               |
| `date`                 | `Date`                                          | not `Invalid Date`                                              |
| `uuid`                 | `string`                                        | RFC 4122 spelling                                               |
| `bytes`                | `Uint8Array`                                    | —                                                               |
| `interval` / `time`    | `string`                                        | non-empty                                                       |
| `json`                 | any JSON value                                  | JSON-representable (no cycles, no functions/symbols/bigint)     |
| `enum:<name>`          | `string`                                        | a member of the artifact's enum; a domain checks its base       |
| `range:<kind>`         | `{ empty: true }` \| `{ lower, upper, bounds }` | bounds ∈ `[) [] (] ()`; each bound the element family or null   |
| `geometry`/`geography` | GeoJSON object, optional `srid`                 | known `type`, `coordinates` present, `srid` an integer          |
| `vector`               | `number[]`                                      | finite elements; length `=== dims` when the column declares one |
| `scalarList:<inner>`   | array (`null` elements allowed)                 | every element against `<inner>`                                 |
| `opaque`               | anything                                        | nothing — the codec owns the value (`extensible-scalars.md`)    |
| `tsvector`             | —                                               | never in a payload; the key is `unknown`                        |

`null` is accepted exactly where `nullable` is true, at every depth, and is
never coerced.

The payload types take two spellings a validator refuses as a `type` issue, on
the accepting side's opposite (a typed payload a validator rejects): a column
reference (`{ $ref }`, `column-refs.md` "Validators") and the database clock
(`{ now }`, `mutation-payloads.md` "The database clock", B286). Both are the
server code's choice — which column a value copies, which clock stamps it — and
not a request body's.

**Update ops.** `updateValue`'s discriminant (`isOpObject`) decides op-vs-value
the same way at validation time, so a validated payload takes the same branch
the compiler will take:

- numeric / decimal columns: `{ increment?, decrement?, multiply?, divide? }`,
  each operand the column's own family; an object with none of them is `empty`.
- `scalarList` columns: `{ push?, remove?, set? }` — `push`/`remove` an element
  or an array of them, `set` a whole array (or `null` where nullable).
- `json` columns: `{ patch: [{ path, value }, …] }` — `path` a dotted string
  starting with `.`, `value` any JSON value.
- everything else: a replacement value.

**Nested relation writes.** A relation key recurses into the target model's own
validators, so a nested payload is checked as strictly as a top-level one:

- belongs-to on create: `{ create? }` / `{ connect: { where, create? } }`; on
  update: the target's update payload, or `{ connect: … }`.
- has-one / has-many / through: the `create` / `connect` / `createMany` /
  `connectOrCreate` spellings the payload types allow, each element validated
  against the target.
- `connect.where` must name exactly one of the target's unique groups
  (`uniques`, primary key included) with every column of that group present; a
  partial group, or a mix of two groups, is a `format` issue on the `where`.

Two deliberate relaxations, both on the accepting side (a validated payload the
type layer would have rejected, never the reverse):

- A nested payload's **back-reference key** is not flagged. The payload types
  spell the nested shape `CreatePayload<Omit<Ref, ReverseRel>>`; the artifact
  records no reverse pointer, and reconstructing one from the join pairs is
  ambiguous when two relations share a target. The chain writes the FK either
  way.
- A `Where` inside a nested relation op (`disconnect`, `delete`, `update.where`)
  is checked for being an object and passed through. Filters are a non-goal
  below.

A relation cycle needs no cycle guard: recursion follows the input, which is
finite, not the schema graph.

## Coercion

`coerce: true` (the default) accepts the JSON spelling of the values JSON has no
type for, and the parsed value carries the converted one — so `parsed.value` is
directly usable as `data`:

| Column family | Also accepts                                                       |
| ------------- | ------------------------------------------------------------------ |
| `date`        | an ISO-8601 string, or an epoch-millisecond number                 |
| `bigint`      | an integer `number`, or a string of digits                         |
| `number`      | a numeric string                                                   |
| `boolean`     | `'true'` / `'false'` / `'1'` / `'0'` / `1` / `0`                   |
| `decimal`     | a finite `number` or a `bigint` (rendered with the column's scale) |
| `bytes`       | a base64 string, or a `\x`-prefixed hex string                     |
| `vector`      | an array of numeric strings                                        |

Coercion never widens what Postgres will accept: a string that is not a valid
date is a `format` issue, not a `NaN` date handed to the driver. `coerce: false`
requires the exact JS type, for a caller whose input is already typed (a queue
message decoded by something else, a test fixture).

Nothing else is coerced. In particular a JSON object is never turned into a
`Date`, a single value is never wrapped into an array (except where the payload
type itself allows the bare element: `push` / `remove`), and an empty string is
never read as `null` — a form that means null must send null.

## Earlier than Postgres, never instead of it

Every payload parameter is cast to the column's type (`payload.ts#cast`), which
is what makes the single-statement compiler type-safe in positions Postgres
cannot infer. The cast drops the typmod of the built-in types that take one
(`qualify.ts#paramCast`, backlog B145): an explicit `::varchar(120)` would cut a
121-character string to 120, where the assignment cast into the column raises
`22001 string_data_right_truncation`. So an over-long string reaching `create`
is refused by the server as it would be by a plain `INSERT` (a `DataError`), and
the validator's `length` check is the earlier, friendlier refusal of the same
thing. Pinned e2e: "a varchar overflow, both ways".

The other checks agree with the server too — a smallint overflow, a label
outside an enum, a missing NOT NULL column all raise from Postgres too (pinned
both ways in the same suite). Being early is the point: one round trip saved,
one typed issue list instead of one `DatabaseError`, and every issue at once
instead of the first one the server happened to hit.

## Non-goals

- **`where`, `select`, `include`, `orderBy`.** Untrusted _filters_ are a
  different problem (an operator surface, not a value surface) and a different
  risk profile; a server should map its own query parameters onto a typed
  `where` rather than accept one. Only `connect.where` is validated, because a
  payload contains it.
- **Anything that needs the database.** Uniqueness, foreign-key existence, a
  check constraint's expression, a domain's `CHECK`: those are the database's
  answer, they arrive as a typed `DatabaseError` (`errors.md`), and a validator
  that pretended to know them would be lying half the time.
- **Business rules.** No `.refine()` equivalent. Compose: validate, then check
  your own invariants on the parsed value, or wrap the validator in the schema
  library of your choice — it speaks Standard Schema, so it composes as a leaf.
- **Async validation.** `validate` is synchronous and stays so.
- **Read-model shapes.** Validating a row cosmo _returned_ is not a thing:
  decode already owns that, and a row that came out of Postgres is not untrusted
  input.

## Notes

- The validators hold no connection and no client. `createValidators` needs only
  the artifact, so a form handler, an edge function or a worker can import it
  without importing the client.
- `createValidators` validates the artifact envelope the way `createClient` does
  (version, model kinds), and raises `CosmoError` on a mismatch.
- A validator is an interpreter over the artifact, not a compiled schema tree:
  there is nothing expensive to build, so the objects are made eagerly and the
  only derived thing — the per-model key plan (writable columns, cosmo-owned
  columns, create-required keys, unique groups) — is computed on first use of
  that model and memoized for the life of the returned object.
- Nested payloads recurse on the _input_, not on the schema graph, so a relation
  cycle costs nothing and needs no visited set.
