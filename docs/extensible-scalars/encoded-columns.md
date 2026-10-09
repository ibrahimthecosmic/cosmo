# Opaque columns and vectors: Columns stored as an encoding: Codec

Part of [Opaque columns and vectors](README.md).

## Columns stored as an encoding: `Codec`

Some columns hold a value in an encoding of the application's choosing: a comma
list in `text` (TypeORM's `simple-array`), JSON in `text` (`simple-json`), cents
in an `integer` behind a money class (any TypeORM `ValueTransformer`), a
document wrapped in an object. `Codec<Name, Carrier, Raw>` keeps the pulled type
as the stored form (`Raw`, `string` by default) and gives the column a carrier,
read and written through the `codecs` entry `Name`:

<!-- docs-check: no-run -->

```ts
import type { Codec } from 'cosmo';

class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

interface OrdersBase {
  id: PKey<Auto<Numeric<number>>>;
  labels: string; // text
  total: Numeric<number>; // integer
  extra: Nullable<string>; // text
  tags: Auto<string>; // text DEFAULT ''
}

interface Order extends OrdersBase {
  labels: Codec<'simpleArray', string[]>;
  total: Codec<'money', Money, Numeric<number>>;
  extra: Nullable<Codec<'simpleJson', { gift: boolean }>>;
  tags: Auto<Codec<'simpleArray', string[]>>;
}

// @ts-expect-error the codec replaces `string` inside the pulled wrappers,
// never the wrappers: `Auto` stays outside it
interface Unwrapped extends OrdersBase {
  tags: Codec<'simpleArray', string[]>;
}

type OrderModels = { order: ModelEntry<Order> };
declare const orderMetadata: CosmoMetadata;

const shop = createClient<OrderModels>({
  connection: 'postgres://…',
  metadata: orderMetadata,
  codecs: {
    simpleArray: {
      parse: (text) => (text === '' ? [] : text.split(',')),
      serialize: (labels) => labels.join(','),
    },
    money: {
      parse: (cents) => new Money(cents),
      serialize: (money) => money.cents,
    },
    simpleJson: {
      parse: (text) => JSON.parse(text),
      serialize: (value) => JSON.stringify(value),
    },
  },
});

await shop.order.create({
  data: { labels: ['gift', 'rush'], total: new Money(1250) },
}); // stores 'gift,rush' and 1250
const rush = await shop.order.findMany({
  where: { labels: { eq: ['rush'] }, total: { in: [new Money(1250)] } },
});
rush[0]?.total satisfies Money | undefined;
// @ts-expect-error a codec column has no sort: the stored form orders by
// its encoding
await shop.order.findMany({ orderBy: { total: 'asc' } });
```

A codec takes the place of the stored type inside the wrappers `pull` put on the
column, never the wrappers themselves: a column with a default is
`Auto<Codec<…>>`, a nullable one `Nullable<Codec<…>>`. `Codec<…>` alone over an
`Auto<string>` fails `generate`'s check with `Property '__auto' is missing`.

`parse` receives the stored value as the column's family reads it (a string, a
number, a JSON document) and is never called with SQL `NULL`; `serialize`
returns that stored value, `null` for SQL `NULL`, and over a json column whose
document may be `null`, `JsonNull` for that document. Every name a column
declares is required in `codecs`, and a name no column declares is rejected at
`createClient`. `generate` refuses a codec on a primary key, a tenant column,
the columns cosmo maintains (`DeletedAt`, `UpdatedAt`, `Version`), a geometry
and a Custom column.

A codec column filters by identity only — `eq`, `neq`, `in`, `notIn`, `isNull`,
each operand passed through `serialize` — with the plain-value shorthand for a
primitive carrier. It has no sort, no aggregate, no `groupBy` and no update ops:
the stored form would order, sum or group by its encoding, and an object carrier
is a value, never an op object. A live query filtering on one refreshes
correctly but cannot use it as an equality key, as for `Opaque`. `--classes`
types the field `unknown`.

## A type's own operators

`Opaque` columns filter by identity only. The operators a type brings with it —
`ltree`'s `<@`, `hstore`'s `?`, `inet`'s `<<`, `citext`'s case-insensitive
`like` — are a [`$sql` predicate](../raw-sql.md), with `col()` naming the
column:

<!-- docs-check: no-run -->

```ts
const underDocs = await client.document.findMany({
  where: { $sql: (col, sql) => sql`${col('path')} <@ ${'docs'}::ltree` },
});
underDocs[0].path satisfies string[];
```

## What this is not

- **Not a family per contrib type.** A type's own operators are a `$sql`
  predicate (above). `citext` keeps `eq` and `in`, which compare
  case-insensitively in the database; a typed string family on it is left out
  because live queries could not narrow on it without folding case exactly as
  Postgres does.
- **Not vector equality.** `=` on embeddings is a trap; reach for `$execute` if
  you really mean it.
- **Not a computed distance in results.** Select it as a `CustomSql<number>`
  expression ([above](vectors.md#the-distance-as-a-value)); a geography distance
  in metres is in
  [Postgres types](../postgres-types/postgis.md#postgis-geometry-and-geography).
- **Not level-3 live-query narrowing.** Live queries filtering on `Opaque` or
  `Vector` columns still refresh correctly; they just cannot use equality keys
  to skip unrelated changes, so they behave like a table-level or column-level
  subscription on those columns.
