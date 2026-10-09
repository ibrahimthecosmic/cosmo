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
<summary>The machinery type exports (172)</summary>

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

- The class hierarchy in [errors.md](errors.md), each class's fields, and its
  constructor: one options object, the message derived when omitted (B231).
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
keys (`url`, `models.base`, `models.entry`, `metadata`, `classes`, `seed`,
`publication`, `project`, `tenantKey`, `subscription.tenantKey`, `import`,
`pull.exclude`, `migrations.dir`, `migrations.table`, `migrations.lockTimeout`,
the `relay` block), and the exit codes, which scripts branch on
([specs/cli.md "Exit codes"](../specs/cli.md)):

| Code | Meaning                                                          |
| ---- | ---------------------------------------------------------------- |
| 0    | done                                                             |
| 1    | the check found something (`migrate status`, `generate --check`) |
| 2    | usage or configuration error                                     |
| 3    | the database could not be reached                                |
| 4    | the command ran and failed                                       |
| 130  | interrupted                                                      |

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

- Node.js ≥ 26, Deno ≥ 2.9; the client on Bun and on workerd.
- Linux, macOS and Windows, for the CLI and the client. Linux is where the full
  suite runs; macOS and Windows run the unit suite and a CLI smoke (migrate,
  pull, generate, `generate --check`, seed, from a path with a space and
  non-ASCII characters; on Windows with a CRLF checkout) on GitHub's runners.
  Line endings and a byte-order mark in the files cosmo reads are not content.
- Postgres ≥ 13.
- TypeScript 5.9 through 7.x, with `strictNullChecks` (or `strict`) on.

A window narrows only in a major release, and widens in any.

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
