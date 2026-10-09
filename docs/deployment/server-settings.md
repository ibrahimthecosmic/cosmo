# Deploying against a real server: Server settings

Part of [Deploying against a real server](README.md).

## Server settings

cosmo decodes the text Postgres prints, and four settings decide that text. Each
can come from `ALTER DATABASE … SET` or `ALTER ROLE … SET`, which is how a
legacy database ends up with a non-default one.

| Setting              | cosmo needs | Otherwise                                                                                   |
| -------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `DateStyle`          | `ISO, …`    | every `timestamptz`, naive `timestamp` and range bound reads as an Invalid Date             |
| `IntervalStyle`      | `postgres`  | interval strings change shape (`@ 1 hour`, `PT1H`)                                          |
| `bytea_output`       | `hex`       | `0xdeadbeef` reads as one byte, and a read row written back stores an empty value           |
| `extra_float_digits` | `1` or more | floats that reach cosmo as text lose digits (an average over a large `bigint`, for example) |

What cosmo does about each:

- **Pools cosmo opens from a URL** send `DateStyle=ISO, MDY` and
  `IntervalStyle=postgres` as startup parameters, and so does their replication
  connection. PgBouncer tracks both, so this works through a pooler too.
- **An instance you pass in** is yours: cosmo cannot change how it connects. The
  server reports both settings on connect, and a client whose server reports a
  non-ISO `DateStyle` or another `IntervalStyle` refuses every statement from
  the first one on, naming the setting and the `connection` option that fixes
  it.
- **`bytea_output` and `extra_float_digits`** are never pinned: a pooler rejects
  a startup parameter it does not track, so pinning them would break every
  pooled deployment. `$verify()` (and `verifySchema: true`) reads both and
  reports a wrong value as a `SchemaMismatchError` line with `kind: 'setting'`
  ([Errors](../errors/README.md)). Fix them where they were set:

  ```sql
  ALTER DATABASE app SET bytea_output = 'hex';
  ALTER DATABASE app SET extra_float_digits = 3;
  ```

### Time zones

The server's `TimeZone` does not change what cosmo stores or matches. A `Date`
written to a `date` or naive `timestamp` column stores its UTC wall clock (the
day of `toISOString()`, and its time without the `Z`), and a filter built from a
value just read finds its row, whatever the server's zone. A date string without
an offset is taken as the wall clock it spells, as Postgres takes it, on any
host. `timestamptz` holds an instant, so a `Date` there means the instant.

The zone still shapes the text of anything cosmo hands through untouched: an
Opaque column's text, a `$raw` read of a `timestamptz` cast to text, and what
your own SQL does with `now()::date`.

## Search paths

cosmo qualifies every type it casts to and every extension function and operator
it calls (`public.payment_status`, `"public".ST_AsGeoJSON`), so a role whose
`search_path` lacks `public`, or reaches a same-named type in another schema
first, reads and writes the same rows as any other. `pull` records the qualified
names, and an artifact generated before it keeps the unqualified ones until the
next `cosmo generate`. `$verify()` reports a qualified type the database does
not have.

One thing is still resolved through the path: `_min` / `_max` over an extension
type (a `citext` or `ltree` column) call the aggregate by its bare name.

## A least-privileged role

An app role with only `SELECT`/`INSERT`/`UPDATE`/`DELETE` grants runs every read
and write. A column it has no grant on fails with Postgres's permission error
(`42501`), passed through as it is. What needs more:

- `cosmo pull`, `cosmo migrate` and `cosmo subscription-setup` are deploy steps:
  run them as the schema's owner.
- Live queries need the `REPLICATION` attribute on the app role, or
  [the relay](../relay/README.md), which holds the only replication connection
  so the apps need none ([Live queries](../live-queries/README.md)).
- `$verify()` reads `pg_catalog` only, which every role can.
