# Compatibility

What a cosmo release promises not to break, and what it leaves free to change.
Today cosmo is 0.x, and any minor release may break anything; each break is in
`CHANGELOG.md` with an upgrading note. From **1.0.0** the rule is semantic
versioning over the surface this page lists: a change that breaks what is
covered here waits for the next major, and everything not listed may change in
any release. Until then this page is the draft of that promise, held true by
tests, so the 1.0 surface is the one the code already has.

## What is covered

### The entries and their exports

`cosmo` and `cosmo/migrate` are the two entries, and the names below are every
export they have. `tests/unit/surface_test.ts` reads these lists and fails on
any difference from the code, so adding, removing or renaming an export means
editing this page, in the same change, where a reviewer sees it.

Runtime exports of `cosmo`: the client factory, the helpers, the `JsonNull`
sentinel, and the error classes.

<!-- surface: cosmo values -->

```text
BytesChangedError
CheckViolationError
ConcurrencyError
ConnectionError
CosmoError
createClient
createValidators
customFrom
DatabaseError
DataError
defineCustom
defineSeed
ExclusionViolationError
ForeignKeyError
JsonNull
LockTimeoutError
NotFoundError
NotNullViolationError
QueryCancelledError
QueryTimeoutError
ReadOnlyError
SchemaDriftError
SchemaMismatchError
TransactionAbortedError
UniqueViolationError
ValidationError
VersionConflictError
ViewNotPopulatedError
```

Every class's constructor is covered, with the options object it takes (see
"Errors" below).

Public types of `cosmo`: what the guides, the generated files and application
code name. A type's name, its type parameters and what it accepts or produces
are covered; how the compiler prints it in a hover or an error is not. What a
row type produces includes its nullability: a to-one relation in a `Result` is
`| null` exactly where the runtime can return `null` — an optional foreign key,
a `HasOne`, and a soft-deletable target read without `withDeleted: true` (B332).
And its optionality: a key the query may leave out — a `boolean` pick, a key a
conditional spread may drop, every key of a wide `Select<Model>` or
`Include<Model>` — is optional in the row (B342).

<!-- surface: cosmo types -->

```text
AggregateQuery
AggregateResult
Auto
BaseClient
BelongsTo
BooleanOperators
BulkConflict
Bytes
BytesHandle
BytesOperators
Client
ClientModel
ClientOptions
Codec
CodecsConfig
CodecsOption
ColumnCodec
ColumnMeta
CompiledSql
CosmoErrorOptions
CosmoErrorReason
CosmoMetadata
CosmoWarning
CosmoWarningCode
CountQuery
CreateManyQuery
CreatePayload
CreateQuery
CursorFindManyQuery
CursorPaginatedResult
CursorToken
CursorValues
Custom
CustomConfig
CustomResolver
CustomSql
CustomSqlResolver
DatabaseErrorOptions
DateOperators
DateRange
DbNow
Decimal
DecimalOperators
DecodeFamily
DefineCustomConfig
DeletedAt
DeleteManyQuery
DeleteQuery
Delta
DeltaEvents
Enum
EnumMeta
EnumOperators
Exact
FindManyArgs
FindManyQuery
FindManyRow
FindOneQuery
FindOneRow
FKey
Generated
Geography
GeographyOperators
GeoJsonGeometry
Geometry
GeometryOperators
GeoPosition
GeoShape
GeoSubtype
GroupByQuery
GroupByResult
HasMany
HasManyThrough
HasOne
HasOneThrough
Hidden
I18nTable
Include
IncludeResult
Int4Range
Int8Range
Interval
IntervalOperators
IsolationLevel
Json
JsonObject
JsonOperators
JsonPatch
JsonPure
JsonScalar
LangConfig
LazyBytes
LazyBytesWrite
LockMode
LockWait
MaterializedView
MaterializedViewClient
Metrics
ModelClient
ModelCustomConfig
ModelEntry
ModelMeta
ModelsCombined
ModelValidators
MutationStream
MutationStreamEvents
Nullable
NumberOperators
Numeric
NumRange
OffsetFindManyQuery
Opaque
OpaqueOperators
OrderBy
PaginatedResult
ParseResult
PartitionKey
PGScalar
PKey
PoolMetrics
QueryEvent
QueryPromise
RangeBounds
RangeOperators
RangeValue
ReadonlyModelClient
RelationMeta
ReplicaIdentity
ReplicaMetrics
RestoreManyQuery
RestoreQuery
Result
RowStream
Savepoint
ScalarCodec
ScalarList
ScalarListOperators
ScalarsConfig
ScalarsOption
SchemaDifference
ScopedClient
ScopedTransactionClient
ScopeValue
SeedClientOptions
SeedModule
Select
SelectResult
ServerNotice
SortDir
StandardSchemaV1
StringOperators
Subscription
SubscriptionData
SubscriptionEvents
SubscriptionQuery
Tenancy
Tenant
Time
TimeOperators
TransactionClient
TransactionOptions
TsRange
TstzRange
TsVector
TsVectorOperators
TsWeight
UncountedPaginatedResult
Unique
UniqueWhere
UnscopedClient
Unwrap
UnwrapModel
UpdatedAt
UpdateManyQuery
UpdatePayload
UpdateQuery
UpsertQuery
UUID
UuidOperators
ValidationCode
ValidationIssue
Validator
ValidatorOptions
Validators
ValueCursor
Vector
VectorMetric
VectorOperators
Version
View
Where
```

The rest of the type exports are **machinery**: tag interfaces, key selectors,
`*Part` picks, the Standard Schema plumbing. They are exported because a
consumer's declaration emit has to be able to name what a query's inferred type
is built from (B228), and each carries `@internal` in its doc comment, which an
editor shows on hover. They are **not covered**: any release may rename, reshape
or remove one. Write the public type that contains one instead.

<details>
<summary>The machinery type exports (173)</summary>

<!-- surface: cosmo machinery -->

```text
AggArg
AggCustomSqlKey
AggNumericFields
AggSelect
ArgsCustomSqlKey
ArmValues
ArrayRelationOperator
AutoKey
AutoPart
AutoTag
BelongsToTag
BoundArgs
BulkClaim
BulkMutationMode
BytesTag
Cancellable
CodecKey
CodecTag
ColumnRef
ConflictMode
CountArg
CountSelect
CursorlessPaging
CustomDefiner
CustomDeps
CustomFrom
CustomKey
CustomOption
CustomSource
CustomSqlKey
CustomSqlTag
CustomStatics
CustomTag
DecimalTag
DeletedAtKey
DeletedAtTag
DeletedFilter
DepsSelect
EnumTag
FKeyKey
FKeyPart
FKeyTag
GeneratedKey
GeneratedTag
GeoArg
GeographyTag
GeometryTag
GroupByKey
GroupScope
HardDelete
HasManyTag
HasManyThroughTag
HasOneTag
HasOneThroughTag
Having
HiddenKey
HiddenTag
I18nLang
IfStrictNullChecks
IntervalTag
JsonDocument
JsonNullTag
JsonPathSegment
JsonShape
JsonTag
JsonUpdate
KeyNotOfType
KeyOfType
LazyBytesKey
LazyBytesTag
ListSubscribeKnob
ListUpdateRefs
Lockable
LockKnob
LogicalOperator
MaterializedTag
MinMaxFields
NoListUpdateRefs
NoRefs
NotAVerb
NullableKey
NumericPure
NumericTag
OmitFields
OpaqueCarrier
OpaqueTag
OrderByGroupBy
OrderByScalar
PartitionKeyKey
PartitionKeyPart
PartitionKeyTag
PartitionPruning
PKeyKey
PKeyPart
PKeyTag
PrimaryKeyWhere
PrunedWhere
QueryCommon
QueryLabel
RangeElement
RangeFilterElement
RangeFlavor
RangeTag
RawColumnProp
RawColumnRef
RawFragment
RawOrder
RawPredicate
RawQuery
RawSource
RefClass
RefKit
RefPath
RefScope
Refused
RelationCountFilter
RelationKey
RelationPart
RelationTag
RequireStrictNullChecks
ResolveMembers
ResolveModel
RetryKnob
Scalar
ScalarKey
ScalarListTag
ScalarListUpdate
ScalarPart
SelectOmitInclude
SelectScalarFields
SingleUniqueKey
SortInput
StandardSchemaFailure
StandardSchemaIssue
StandardSchemaProps
StandardSchemaResult
StandardSchemaSuccess
StandardSchemaSyncProps
StandardSchemaTypes
StreamKnob
StreamMode
Strict
StripModelTags
SubscribeKnob
Tag
TenancyClient
TenantKey
TenantTag
TimeTag
TopScope
TranslatableKey
TsSourceKey
TsVectorKey
TsVectorTag
UniqueGroup
UniqueGroupKeys
UniqueKey
UniqueTag
UnorderableKey
UnorderablePgType
UpdatedAtKey
UpdatedAtTag
UuidTag
VectorTag
VersionGuard
VersionKey
VersionTag
ViewTag
WhereCondition
WhereIn
WritableModelKey
WriteModel
WriteValue
```

</details>

`cosmo/migrate`:

<!-- surface: cosmo/migrate values -->

```text
migrate
MigrationError
migrationStatus
subscriptionSetup
```

<!-- surface: cosmo/migrate types -->

```text
AppliedMigration
LedgerEntry
MigrateOptions
MigrateResult
MigrationOptions
MigrationStatus
SubscriptionSetupOptions
```

### Options

`ClientOptions` and every verb's options — their names, what each value means,
their defaults, and their units. Every duration is in milliseconds, and the
names say which way it flows: a duration you give is bare (`queryTimeout`,
`statementTimeout`, `lockTimeout`, `$disconnect({ timeout })`,
`subscribe.throttle`, `{ now: { plus } }`, `relay.stallTimeout`), and a duration
cosmo reports carries `Ms` (`durationMs`, `queuedMs`, `lagMs`, `quietMs`). A
duration that arms a timer is at most 2,147,483,647 ms, about 24.8 days — the
longest a timer runs on every runtime; past it the timer fires at once, so a
larger one is refused, and "no limit" is spelled by leaving the option out. An
option that is refused today (an unknown key at any depth, a wrong kind of
value) stays refused.

### Errors

- The class hierarchy in [the errors guide](errors/classes.md), each class's
  fields, and its constructor: one options object, the message derived when
  omitted (B231).
- `reason` on an error cosmo raises as the base `CosmoError`, from the closed
  set `CosmoErrorReason` lists. A new reason may arrive in a minor release; an
  existing one keeps its meaning.
- `code` on a `CosmoWarning`, from the closed set `CosmoWarningCode` lists, on
  the same terms: a new code may arrive in a minor release (a `switch` over
  codes keeps a default branch); an existing one keeps its meaning.
- Which failures map to which class: a `23505` is a `UniqueViolationError`, a
  statement past `queryTimeout` a `QueryTimeoutError`. A driver error cosmo does
  not map passes through in the driver's own shape.

### The CLI

The commands, their flags and positionals, `cosmo --version`, the `cosmo.json`
keys, and the exit codes, which scripts branch on
([specs/cli.md "Exit codes"](../specs/cli.md)). Each list below is held to the
code by `tests/unit/surface_test.ts` (B420): a command, flag, key or exit code
cannot be added or dropped without this page changing with it.

The commands (the `migrate` subcommands count as their own):

<!-- surface: cli commands -->

```text
pull
generate
subscription-setup
migrate
migrate status
migrate new
migrate baseline
migrate reset
seed
relay
```

The flags (`cosmo <command> --help` lists the ones a command reads, and a
command refuses one it does not read):

<!-- surface: cli flags -->

```text
--url
--config
--base
--entry
--metadata
--classes
--import
--schema
--split
--no-scaffold
--check
--publication
--narrow
--all-tables
--replica-identity-full
--tenant-key
--drop-slot
--prune
--dir
--dry-run
--repair
--allow-out-of-order
--no-pull
--force
--database
--listen
--slot
--token
--insecure-no-auth
--temporary
--replay-bytes
--socket-bytes
--tx-bytes
--ha
--acquire-interval
--grace
--takeover-grace
--stall-timeout
--step-down-hold
--ha-priority
--failback-after
--help
--version
```

The `cosmo.json` keys:

<!-- surface: cosmo.json keys -->

```text
url
metadata
classes
seed
publication
project
tenantKey
import
models.base
models.entry
pull.exclude
subscription.tenantKey
migrations.dir
migrations.table
migrations.lockTimeout
migrations.statementTimeout
relay.listen
relay.slot
relay.token
relay.replayBytes
relay.socketBytes
relay.txBytes
relay.ha
relay.acquireInterval
relay.grace
relay.takeoverGrace
relay.stallTimeout
relay.stepDownHold
relay.priority
relay.failbackAfter
```

A string key that names something cannot be blank, and a value refused today (a
blank name, a ledger table past Postgres's 63-byte identifier limit, a duration
past 2,147,483,647 ms) stays refused (B418, B419).

The exit codes:

<!-- surface: exit codes -->

| Code | Meaning                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0    | done                                                                                           |
| 1    | the check found something (`migrate status`, `generate --check`, `subscription-setup --check`) |
| 2    | usage or configuration error                                                                   |
| 3    | the database could not be reached                                                              |
| 4    | the command ran and failed                                                                     |
| 130  | interrupted                                                                                    |

`project` is an identity, not a setting: `migrate` tags its ledger rows with it
and `subscription-setup` records its tables under it (B263, B264), so changing
its value makes `migrate` see none of the history recorded under the old one.
Its meaning is covered like the other keys'; a project that changes its value
has to move the ledger rows itself.

### Files on disk

- **The metadata artifact** is versioned by format
  ([specs/metadata.md "Format version"](../specs/metadata.md)). A cosmo reads a
  range of formats and refuses the rest by name. A release may raise the oldest
  format it reads when a fix needs the artifact regenerated: the refusal says to
  re-run `cosmo generate`, and the release's upgrading note says the same. That
  is a step at upgrade, not a break, and it can come in any release.
- **The base file** `cosmo pull` writes: the public type names it imports, and
  that the entry file extends what it declares.
- **The names `cosmo pull` derives**, given the committed introspection cache. A
  relation the cache names keeps its name at every later pull, whichever cosmo
  runs it (B318): a release may change how a _new_ relation or table is named,
  never one your code already uses. Model and column names follow the table and
  column names by rules that change only in a major. Without the cache (a first
  pull, a deleted file), the names are the schema's alone.
- **The migrations ledger table** and the migration file conventions
  (`-- cosmo: no-transaction`, the file-name pattern).

### The driver, through `$execute` and `connection`

`$execute` is the postgres driver fork's own tagged template, and `connection`
takes the fork's `Sql` instance. Both are covered as the fork's API: a major
release of the fork that changes them is a major release of cosmo.

### Where it runs

<!-- surface: runtimes -->

- Node.js ≥ 26, Deno ≥ 2.9; the client on Bun ≥ 1.4 and on workerd with a
  `compatibility_date` of 2026-09-01 or later (wrangler ≥ 4.130). CI runs one
  job of each at its floor beside the latest.
- Linux, for the CLI and the client: the whole suite runs there.
- Postgres ≥ 18.
- TypeScript 5.9 through 7.x, with `strictNullChecks` (or `strict`) on.

A window narrows only in a major release, and widens in any.

macOS and Windows are not yet covered. `os-smoke.yml`, run by hand for now, runs
the unit suite and a CLI smoke there (migrate, pull, generate,
`generate --check`, seed, from a path with a space and non-ASCII characters; on
Windows with a CRLF checkout), and line endings and a byte-order mark in the
files cosmo reads are not content — but until a minor release covers them, a
failure on either is not a break of this page. Covering them is a widening,
which any release may make (B421).

### Between processes

cosmo runs as more than one process, and a fleet upgrades them one at a time:
apps beside a `cosmo relay`, the relays of an `--ha` set, two projects on one
database. Within a major release (B416):

- **A relay and its apps interoperate in either order of upgrade.** What a minor
  release adds to the wire is negotiated through `hello` and `ready`; an app
  ignores a frame type it does not know and a key in a frame it does not read,
  and so does a relay. The subprotocol, `cosmo-relay.1`, changes only in a
  major.
- **The relays of an `--ha` set recognise each other.** The advertisement in
  `application_name` (`cosmo-relay <role> p=… s=… id=…`) may gain trailing
  `key=value` fields in a minor, and a relay reads past the ones it does not
  know.
- **The relay's `/metrics`** — its JSON and the Prometheus names — are covered
  on `$metrics()`'s terms: a key or a name may be added in any release, and an
  existing one keeps its meaning. `/healthz` and `/v1/step-down` keep their
  paths and answers.
- **The publication's record** of which project wants which table (its comment):
  a cosmo rewrites the part it owns and keeps every key it does not know (B415).
- **The migrations ledger**: a column a minor adds is nullable, and an older
  cosmo reads and writes the rows without it.
- **Cursor tokens** (`cursorOf`, B424): a token one 1.x release made is read by
  every later 1.x, so a client holding a page token across a deploy keeps its
  place. A token's text is otherwise opaque — its spelling is not covered, only
  that `cursor: { after: token }` takes it.

## What is not covered

- **Message text**: errors, warnings, CLI output. Read an error's class, its
  fields and `reason`, never its message.
- **SQL text**, and so `toSQL()`'s output and the `onQuery` event's `sql`: the
  statements cosmo compiles change as the compiler improves. What a query
  returns is covered; how it asks is not.
- **`$metrics()` additions**: a new key may appear in any release. Existing keys
  keep their meaning.
- **The machinery types** above.
- **The introspection cache** (`models.base.meta.json`). It is committed so that
  `generate` runs offline, and versioned, so a mismatched cosmo refuses it, but
  its shape is the CLI's own ([specs/cli.md](../specs/cli.md) "Runtime notes").
  One part of it is covered, through the names above: a later cosmo reads the
  relation names an earlier one recorded there.
- **Printed types**: how an inferred row or an error reads in an editor, and the
  type-checking cost of a query (which `bench/types.ts` holds under ceilings,
  but which may move).
