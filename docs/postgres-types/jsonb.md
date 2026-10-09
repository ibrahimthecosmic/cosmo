# Postgres types: Typed JSONB: Json<Shape>

Part of [Postgres types](README.md).

## Typed JSONB: `Json<Shape>`

`Json<Shape>` (`src/types/operators.ts`, the `Json` filter/update section)
drives a structure-aware filter and update tree off the shape you declare,
rather than an opaque `JsonObject`. `pull` emits an unnarrowed `Json<JsonPure>`
for a `jsonb` column — the entry file narrows it to a real `Shape` (see the
blog's `Post.meta`, which does exactly this). The decode family is `json`.

```ts
import type { Json } from 'cosmo';

type Settings = {
  theme: string;
  notifications: boolean;
  keywords: string[];
};

interface Account {
  id: PKey<Auto<Numeric<number>>>;
  settings: Json<Settings>;
}

declare const app: Client<{ account: ModelEntry<Account> }>;
```

A JSON filter first declares how to read the value (`as`, one of
`'string' | 'number' | 'boolean' | 'array' | 'object'`, checked against the
declared shape), then applies a filter through `where` appropriate to that
shape. For an object, `filter.key` and `filter.condition` are a correlated pair
— `key` picks a property of `Shape`, and `condition` is typed exactly against
that property's type, so a mismatched pair (a string operator on a `boolean`
key) is rejected:

<!-- docs-check: no-run -->

```ts
await app.account.findMany({
  where: {
    settings: {
      as: 'object',
      where: { filter: { key: 'theme', condition: { eq: 'dark' } } },
    },
  },
});
await app.account.findMany({
  where: {
    settings: {
      as: 'object',
      where: { eq: { theme: 'dark', notifications: false, keywords: [] } },
    },
  },
});

await app.account.findMany({
  where: {
    settings: {
      // @ts-expect-error `as` must match the column's declared shape
      as: 'string',
    },
  },
});
await app.account.findMany({
  where: {
    settings: {
      as: 'object',
      where: {
        filter: {
          key: 'notifications',
          // @ts-expect-error a boolean key takes a boolean condition, not string operators
          condition: { contains: 'x' },
        },
      },
    },
  },
});
```

Besides `filter`, an object accepts `eq`/`neq`/`contains` against the whole
shape and `keys` (`ScalarListOperators<string>`) against its own key set; an
array accepts `eq`/`neq`/`contains`/`length` and a `filter` keyed by numeric
`index` instead of a property name.

A leaf compares only the JSON type it reads as: `condition: { eq: 5 }` matches
the number `5` (and `5.0`), never the string `"5"`; `true` never matches
`"true"` or `1`. A row whose key holds another type is simply not a match — it
does not make the query fail, as a cast would. The same holds for the document
operators: `keys` on a row that holds no object, an array's `length` on one that
holds no array, and `neq` under `as: 'object'` against an array are no match. A
`length` with nothing else beside it, on a key, is the length of a string or of
an array, whichever the row holds. A missing key, and a key holding another
type, reads as SQL `NULL`, so a `NOT` around a leaf leaves those rows out, as it
leaves out a `NULL` column.

`isNull` on a key tests the key itself: `isNull: true` matches a key holding
JSON `null` and a missing key (a document that is not an object has none);
`isNull: false`, a key holding any other value. The column's own `isNull` (and
`isJsonNull`, for a document that is JSON `null` whole) sit beside `where`.

**Which spelling an index serves.** A GIN index on the column
(`using gin (settings jsonb_path_ops)`, or the default `jsonb_ops`) serves
containment, `@>`: `where: { contains: { theme: 'dark' } }`, and an equality on
a key directly under the column —
`filter: { key: 'theme', condition: { eq:
'dark' } }` also compiles to
`settings @> '{"theme":"dark"}'` beside the typed comparison, outside a `NOT`. A
range (`gt`, `lte`), a string operator (`startsWith`) or a key two levels down
reads every row unless an expression index covers it
(`create index on accounts (((settings ->> 'theme')))` for a text key, matched
only by a hand-written `$sql` predicate). Over 1M rows a rare value through the
containment index is 0.03 ms; a sequential scan, 415 ms.

Updates take the whole shape (replacement) or `{ patch: […] }` — an ordered list
of `{ path, value }` pairs compiled to chained `jsonb_set` calls, where `path`
is **computed from `Shape`** and `value` is typed against exactly what lives
there. A path is a dotted string (an array element is a numeric segment, e.g.
`.keywords.0`) or a list of segments (`['keywords', 0]`: a key is a string, an
index a number). The list names any key; the dotted string only keys with no dot
in them that do not look like a number — `'.com.example.flag'` would split into
three levels, and `.codes.404` would read `404` as an index — so a key like
those is reached as `['com.example.flag']` or `['codes', '404']`, and the type
layer refuses the dotted spelling for it. There is no key-deletion op: `Shape`
is a closed contract, so deleting a key would make the stored value violate it.

<!-- docs-check: no-run -->

```ts
await app.account.update({
  where: { id: 1 },
  data: { settings: { patch: [{ path: '.theme', value: 'light' }] } },
});
await app.account.update({
  where: { id: 1 },
  data: {
    settings: {
      // @ts-expect-error unknown path — patch paths are computed from Shape
      patch: [{ path: '.nope', value: 'x' }],
    },
  },
});
```

**JSON `null` and SQL `NULL`.** In a payload, `null` is SQL `NULL`, which only a
`Nullable<Json<…>>` column takes. To store the JSON document `null` — on a
column whose shape admits it, such as the `Json<JsonPure>` that `pull` emits —
write `JsonNull`:

<!-- docs-check: no-run -->

```ts
import { JsonNull } from 'cosmo';
import type { JsonPure } from 'cosmo';

interface Event {
  id: PKey<Auto<Numeric<number>>>;
  payload: Json<JsonPure>; // NOT NULL
}
declare const events: Client<{ event: ModelEntry<Event> }>;

// The document null: 'null'::jsonb.
await events.event.update({ where: { id: 1 }, data: { payload: JsonNull } });
// @ts-expect-error null is SQL NULL, and the column is NOT NULL
await events.event.update({ where: { id: 1 }, data: { payload: null } });
```

It reads back as `null`, and `isJsonNull: true` finds it.

One sharp edge: `Json<T>` itself refuses a `Shape` with a top-level `patch` key
— it collides with the update op's own discriminant (`{ patch: […] }}` vs.
whole-shape replacement), so `Json<{ patch: string[] }>` collapses to `never`
rather than leaving the ambiguity to a runtime guess. Name the column's field
something else.
