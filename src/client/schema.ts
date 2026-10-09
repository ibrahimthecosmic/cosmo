// Metadata intake (specs/metadata.md "Runtime intake"): validate the
// generated artifact once at createClient, build the lookup structures every
// query compiles against. Only CosmoMetadata's shape is contract; everything
// here is internal.
import type {
  ColumnMeta,
  CosmoMetadata,
  ModelMeta,
  RelationMeta,
} from '../types/metadata.ts';
import { armedRelations, type RuntimeRelation } from './arms.ts';
import { isDecodeFamily } from './decode.ts';
import { CosmoError } from './errors.ts';
import { nearestName } from './names.ts';
import { VERSION } from '../version.ts';

/** The value-level slice of CustomConfig the runtime consumes: per model,
 * an app resolver per Custom column and a SQL expression per CustomSql
 * column (specs/custom-columns.md). Deliberately loose — the precise typing
 * lives on the public CustomConfig<M>; by the time it reaches the runtime
 * the model types have erased. */
export type RuntimeCustomConfig = Readonly<
  Record<string, {
    resolvers?: Readonly<
      Record<string, {
        deps?: Record<string, unknown>;
        resolve(rows: unknown[], args: unknown): Promise<unknown[]> | unknown[];
      }>
    >;
    expressions?: Readonly<
      Record<string, {
        sql(
          sql: unknown,
          args: unknown,
          col: (prop: string) => unknown,
        ): unknown;
        reads?: readonly string[];
        /** The text depends on which args are present, never on their
         * values: the args arrive as bound parameters and the statement
         * cache keeps the compile (B96). */
        pure?: boolean;
      }>
    >;
  }>
>;

/** One `scalars` codec as the runtime sees it (the typed surface is
 * `ScalarCodec<T>` on `ScalarsConfig<M>`; the carrier has erased here). */
export interface RuntimeScalarCodec {
  parse(text: string): unknown;
  serialize(value: unknown): string;
}
export type RuntimeScalarsConfig = Readonly<Record<string, RuntimeScalarCodec>>;

/** One `codecs` entry as the runtime sees it (B358; the typed surface is
 * `ColumnCodec<T, Raw>` on `CodecsConfig<M>`). */
export interface RuntimeColumnCodec {
  parse(raw: unknown): unknown;
  serialize(value: unknown): unknown;
}
export type RuntimeCodecsConfig = Readonly<Record<string, RuntimeColumnCodec>>;

/** A model's artifact facts, its relations carrying the arms intake derived
 * (arms.ts, B105). */
export type RuntimeModelMeta = Omit<ModelMeta, 'relations'> & {
  relations: Readonly<Record<string, RuntimeRelation>>;
};

export interface RuntimeModel {
  key: string;
  meta: RuntimeModelMeta;
  /** Props physically stored on the i18n shadow table: the translated value
   * columns plus tsvector columns whose sources are all translated
   * (specs/full-text-search.md "rides the shadow table"). */
  shadowProps: ReadonlySet<string>;
}

export interface RuntimeSchema {
  metadata: CosmoMetadata;
  models: Readonly<Record<string, RuntimeModel>>;
  custom: RuntimeCustomConfig;
  /** `schema.table` → model, i18n shadow tables included — the lookup a
   * driver error's `table_name` resolves through (specs/errors.md). */
  tables: ReadonlyMap<string, RuntimeModel>;
  /** Opaque-column codecs by the column's `pgType`
   * (specs/extensible-scalars.md); a type with no entry passes as text. */
  scalars: ReadonlyMap<string, RuntimeScalarCodec>;
  /** Column codecs by name (B358): every name a column's `codec` carries. */
  codecs: ReadonlyMap<string, RuntimeColumnCodec>;
}

function fail(message: string): never {
  throw new CosmoError({
    reason: 'invalid-metadata',
    message: `cosmo: invalid metadata — ${message}`,
  });
}

// ---------------------- the artifact's shape ----------------------
//
// The artifact is generated, but it is also hand-edited, copied between
// projects and version-skewed, and every member below is one the client
// reads without asking again. A member that is missing died on a property
// read somewhere far from here; a member that is present and wrong was
// taken at face value — an unknown `decode` decoded as text, a `primaryKey`
// naming a column the artifact does not declare disabled cursor pagination
// and every unique selector, two models on one table made the table map
// answer for whichever came last (backlog B70).

/** What one member must be. The `prop` family names a property of the model
 * the member sits on, so it is checked against that model's `columns`. */
type Shape =
  | 'name'
  | 'text'
  | 'record'
  | 'flag'
  | 'props'
  | 'prop'
  | 'propGroups'
  | 'modelKind'
  | 'identity'
  | 'decode'
  | 'relationKind'
  | 'fkAction'
  | 'pairs';

type Members = readonly (readonly [
  key: string,
  shape: Shape,
  optional?: true,
])[];

type Rec = Record<string, unknown>;

const NO_PROPS: ReadonlySet<string> = new Set();

/** The artifact format this cosmo writes (specs/metadata.md "Format
 * version", B226). Every change to what the artifact records bumps it, an
 * additive member included: a runtime refuses a format newer than its own
 * rather than dropping members it does not know. */
export const ARTIFACT_FORMAT = 4;

/** The oldest format this cosmo reads. A release whose fix needs a
 * regenerate — a member whose absence means the old, wrong behaviour —
 * raises it, and its upgrading note becomes this check's message. */
export const OLDEST_ARTIFACT_FORMAT = 2;

/** Why this cosmo cannot read `metadata`'s format, or undefined when it
 * can. The message leaves out the `cosmo:` prefix: `createClient` and
 * `createValidators` raise it as a CosmoError, the CLI's artifact loader as
 * its own one-line failure. */
export function artifactFormatProblem(metadata: unknown): string | undefined {
  const envelope = metadata as
    | { version?: unknown; generatedBy?: unknown }
    | null
    | undefined;
  const format = envelope?.version;
  if (typeof format !== 'number' || !Number.isInteger(format)) {
    return `unsupported metadata version ${
      JSON.stringify(format)
    } — this is not an artifact \`cosmo generate\` wrote; re-run it`;
  }
  const by = typeof envelope?.generatedBy === 'string'
    ? `cosmo ${envelope.generatedBy}`
    : 'a cosmo older than 0.15';
  // `format 2`, or `format 2–3` once the floor and the format part.
  const reads = `format ${
    [...new Set([OLDEST_ARTIFACT_FORMAT, ARTIFACT_FORMAT])].join('–')
  }`;
  if (format < OLDEST_ARTIFACT_FORMAT) {
    return `unsupported metadata version ${format}: the artifact was written by ${by}, and cosmo ${VERSION} reads ${reads} — re-run \`cosmo generate\` (after \`cosmo pull\`, if the schema moved)`;
  }
  if (format > ARTIFACT_FORMAT) {
    return `unsupported metadata version ${format}: the artifact was written by ${by}, newer than this one (cosmo ${VERSION} reads ${reads}) — run the cosmo version that generated it, or re-run \`cosmo generate\` with this one`;
  }
  return undefined;
}

/** The envelope, checked right after the version gate. `sourceHash` is not
 * here: `generate --check` owns drift, and a client is given the artifact it
 * is given. */
const ENVELOPE_MEMBERS: Members = [
  ['generatedBy', 'name'],
  ['models', 'record'],
  ['enums', 'record'],
  ['extensions', 'record', true],
  ['tenantKey', 'record', true],
];

/** `columns` is checked on its own first: every `prop`-shaped member of the
 * model is checked against the keys it declares. */
const COLUMNS: Members = [['columns', 'record']];

const MODEL_MEMBERS: Members = [
  ['table', 'name'],
  ['schema', 'name'],
  ['kind', 'modelKind'],
  ['relations', 'record'],
  ['primaryKey', 'props'],
  ['uniques', 'propGroups'],
  ['replicaIdentity', 'identity'],
  ['partitionKey', 'props', true],
  ['deletedAt', 'prop', true],
  ['tenant', 'prop', true],
  ['updatedAt', 'prop', true],
  ['version', 'prop', true],
  ['i18n', 'record', true],
];

/** `column` and `pgType` are `text`, not `name`: a Custom column has no
 * counterpart in the database, and `generate` writes both of them empty for
 * one (specs/custom-columns.md). */
const COLUMN_MEMBERS: Members = [
  ['column', 'text'],
  ['pgType', 'text'],
  ['decode', 'decode'],
  ['nullable', 'flag'],
  ['auto', 'flag'],
  ['generated', 'flag'],
  ['cast', 'name', true],
  ['eqSchema', 'name', true],
  ['codec', 'name', true],
];

const RELATION_MEMBERS: Members = [
  ['kind', 'relationKind'],
  ['target', 'name'],
  ['pairs', 'pairs'],
  ['onDelete', 'fkAction', true],
  ['onUpdate', 'fkAction', true],
];

/** A foreign-key action that changes rows (B320, `RelationMeta.onDelete`). */
const FK_ACTIONS: ReadonlySet<string> = new Set([
  'cascade',
  'setNull',
  'setDefault',
]);

/** A through relation joins through a third model, so both halves of the
 * join are its own members; the compiler reads them without a guard. */
const THROUGH_MEMBERS: Members = [
  ['through', 'name'],
  ['targetPairs', 'pairs'],
];

/** `i18n.columns` is not here: it keeps `validateColumns`'s check, which
 * names the property that is not declared. */
const I18N_MEMBERS: Members = [
  ['table', 'name'],
  ['schema', 'name'],
  ['langColumn', 'name'],
  ['parentColumn', 'name'],
];

const MODEL_KINDS: ReadonlySet<string> = new Set([
  'table',
  'view',
  'materializedView',
  'partitionedTable',
]);

const RELATION_KINDS: ReadonlySet<string> = new Set([
  'hasOne',
  'hasMany',
  'belongsTo',
  'hasOneThrough',
  'hasManyThrough',
]);

const IDENTITIES: ReadonlySet<string> = new Set(['default', 'full', 'nothing']);

function isName(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function isRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPair(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && value.every(isName);
}

/** An array of property names the model declares, or what it failed. */
function propsMiss(
  entries: readonly unknown[],
  props: ReadonlySet<string>,
): string | undefined {
  for (const entry of entries) {
    if (!props.has(entry as string)) {
      return `names ${JSON.stringify(entry)}, which the model does not declare`;
    }
  }
  return undefined;
}

/** The expectation the value failed, or undefined. */
function shapeMiss(
  shape: Shape,
  value: unknown,
  props: ReadonlySet<string>,
): string | undefined {
  switch (shape) {
    case 'name':
      return isName(value) ? undefined : 'must be a non-empty string';
    case 'text':
      return typeof value === 'string' ? undefined : 'must be a string';
    case 'record':
      return isRecord(value) ? undefined : 'must be an object';
    case 'flag':
      return typeof value === 'boolean' ? undefined : 'must be true or false';
    case 'prop':
      return props.has(value as string)
        ? undefined
        : 'must name a column the model declares';
    case 'props':
      return Array.isArray(value)
        ? propsMiss(value, props)
        : 'must be an array of column names';
    case 'propGroups':
      return isRecord(value)
        ? groupsMiss(value as Rec, props)
        : 'must be an object of column-name arrays';
    case 'modelKind':
      return MODEL_KINDS.has(value as string)
        ? undefined
        : `must be one of ${[...MODEL_KINDS].join(', ')}`;
    case 'relationKind':
      return RELATION_KINDS.has(value as string)
        ? undefined
        : `must be one of ${[...RELATION_KINDS].join(', ')}`;
    case 'fkAction':
      return FK_ACTIONS.has(value as string)
        ? undefined
        : `must be one of ${[...FK_ACTIONS].join(', ')}`;
    case 'identity':
      return IDENTITIES.has(value as string) ||
          (typeof value === 'string' && value.startsWith('index:') &&
            value.length > 'index:'.length)
        ? undefined
        : "must be 'default', 'full', 'nothing' or 'index:<name>'";
    case 'decode':
      return isDecodeFamily(value)
        ? undefined
        : 'is not a decode family this library knows — the artifact may be newer than it, or hand-edited';
    default:
      return Array.isArray(value) && value.length > 0 && value.every(isPair)
        ? undefined
        : 'must be a non-empty array of [property, property] pairs';
  }
}

/** `uniques`: a labeled group per key, each an array of property names
 * (specs/unique.md). */
function groupsMiss(
  groups: Rec,
  props: ReadonlySet<string>,
): string | undefined {
  for (const group of Object.values(groups)) {
    const miss = Array.isArray(group)
      ? propsMiss(group, props)
      : 'must be an object of column-name arrays';
    if (miss !== undefined) return miss;
  }
  return undefined;
}

function checkMembers(
  path: string,
  record: Rec,
  members: Members,
  props: ReadonlySet<string>,
): void {
  for (const [key, shape, optional] of members) {
    const value = record[key];
    if (value === undefined) {
      if (optional !== true) fail(`${path} has no ${key}`);
      continue;
    }
    const miss = shapeMiss(shape, value, props);
    if (miss !== undefined) fail(`${path}.${key} ${miss}`);
  }
}

/** One model's own shape, before anything reads it. */
function validateShape(modelKey: string, meta: ModelMeta): void {
  const record = meta as unknown as Rec;
  checkMembers(modelKey, record, COLUMNS, NO_PROPS);
  const props: ReadonlySet<string> = new Set(Object.keys(meta.columns));
  checkMembers(modelKey, record, MODEL_MEMBERS, props);
  for (const [prop, column] of Object.entries(meta.columns)) {
    checkMembers(
      `${modelKey}.${prop}`,
      column as unknown as Rec,
      COLUMN_MEMBERS,
      props,
    );
    // A handle reads its row back by primary key (specs/lazy-bytes.md).
    if (
      column.lazy === true &&
      (column.decode !== 'bytes' || meta.primaryKey.length === 0)
    ) {
      fail(
        `${modelKey}.${prop} is lazy, which needs a bytes column of a model with a primary key`,
      );
    }
  }
  for (const [prop, relation] of Object.entries(meta.relations)) {
    const path = `${modelKey}.${prop}`;
    const raw = relation as unknown as Rec;
    checkMembers(path, raw, RELATION_MEMBERS, props);
    if (relation.through !== undefined || relation.kind.endsWith('Through')) {
      checkMembers(path, raw, THROUGH_MEMBERS, props);
    }
  }
  if (meta.i18n !== undefined) {
    checkMembers(
      `${modelKey}.i18n`,
      meta.i18n as unknown as Rec,
      I18N_MEMBERS,
      props,
    );
  }
}

function validateRelation(
  metadata: CosmoMetadata,
  modelKey: string,
  prop: string,
  relation: RelationMeta,
): void {
  if (metadata.models[relation.target] === undefined) {
    fail(
      `relation ${modelKey}.${prop} targets unknown model '${relation.target}'`,
    );
  }
  if (
    relation.through !== undefined &&
    metadata.models[relation.through] === undefined
  ) {
    fail(
      `relation ${modelKey}.${prop} goes through unknown model '${relation.through}'`,
    );
  }
  for (const target of Object.values(relation.discriminator?.map ?? {})) {
    if (metadata.models[target] === undefined) {
      fail(
        `relation ${modelKey}.${prop} discriminator maps to unknown model '${target}'`,
      );
    }
  }
}

function shadowPropsOf(modelKey: string, meta: ModelMeta): Set<string> {
  const shadow = new Set<string>(meta.i18n?.columns ?? []);
  if (meta.i18n === undefined) return shadow;
  for (const [prop, column] of Object.entries(meta.columns)) {
    if (column.decode !== 'tsvector' || column.sources === undefined) continue;
    const translated = column.sources.filter((source) => shadow.has(source));
    if (translated.length === column.sources.length) shadow.add(prop);
    else if (translated.length > 0) {
      // specs/full-text-search.md: one vector cannot span two tables.
      fail(
        `tsvector ${modelKey}.${prop} mixes translated and untranslated sources`,
      );
    }
  }
  return shadow;
}

function validateColumns(
  metadata: CosmoMetadata,
  custom: RuntimeCustomConfig,
  modelKey: string,
  meta: ModelMeta,
): void {
  for (const [prop, column] of Object.entries(meta.columns)) {
    // An enum list's element is checked as the enum column's family is.
    const family = column.decode.replace(/^scalarList:/, '');
    if (
      family.startsWith('enum:') &&
      metadata.enums[family.slice('enum:'.length)] === undefined
    ) {
      fail(`column ${modelKey}.${prop} references unknown ${family}`);
    }
    if (column.custom === 'app' && !custom[modelKey]?.resolvers?.[prop]) {
      fail(
        `Custom column ${modelKey}.${prop} has no resolver configured (pass it in createClient's custom option)`,
      );
    }
    if (column.custom === 'sql') {
      const expression = custom[modelKey]?.expressions?.[prop];
      if (!expression) {
        fail(
          `CustomSql column ${modelKey}.${prop} has no expression configured (pass it in createClient's custom option)`,
        );
      }
      // A `reads` entry naming no model would register nothing, and the
      // column would go stale on the very table it was meant to watch
      // (specs/custom-columns.md "Reading other tables").
      const reads: unknown = expression.reads;
      if (reads !== undefined && !Array.isArray(reads)) {
        fail(
          `CustomSql column ${modelKey}.${prop}: \`reads\` takes a list of model keys`,
        );
      }
      const pure: unknown = expression.pure;
      if (pure !== undefined && typeof pure !== 'boolean') {
        fail(
          `CustomSql column ${modelKey}.${prop}: \`pure\` takes true or false`,
        );
      }
      for (const key of (reads ?? []) as unknown[]) {
        if (typeof key !== 'string' || !Object.hasOwn(metadata.models, key)) {
          fail(
            `CustomSql column ${modelKey}.${prop} reads ${
              String(key)
            }, which is not a model`,
          );
        }
      }
    }
  }
  for (const i18nColumn of meta.i18n?.columns ?? []) {
    if (meta.columns[i18nColumn] === undefined) {
      fail(`i18n column ${modelKey}.${i18nColumn} is not a declared column`);
    }
  }
}

/** A record a query key indexes, rebuilt with no prototype behind it.
 *
 * `meta.relations['toString']` off a plain object is `Object.prototype`'s
 * own method — it reads as a hit, the compiler takes the relation branch,
 * and the query dies in `schema.models[undefined]` with a `TypeError`
 * instead of the `unknown column` a typo gets (backlog B50). Normalizing
 * here, where the artifact is read once, keeps every `x[prop] !== undefined`
 * site in the client exact without a guard of its own. */
function ownKeysOnly<Value>(
  record: Readonly<Record<string, Value>>,
): Record<string, Value> {
  return Object.assign(
    Object.create(null) as Record<string, Value>,
    record,
  );
}

/** The model's records a caller's keys reach: `columns` and `relations`
 * (query keys) and a polymorphic discriminator's `map` (row values). */
function ownKeysOnlyMeta(meta: ModelMeta): ModelMeta {
  const relations = ownKeysOnly(meta.relations);
  for (const [prop, relation] of Object.entries(relations)) {
    if (relation.discriminator === undefined) continue;
    relations[prop] = {
      ...relation,
      discriminator: {
        ...relation.discriminator,
        map: ownKeysOnly(relation.discriminator.map),
      },
    };
  }
  return { ...meta, columns: ownKeysOnly(meta.columns), relations };
}

/** Validate the artifact and build the cached lookup form. Throws
 * CosmoError with a re-run hint on version mismatch, and on structural
 * holes (dangling relation targets, unresolved enum references, missing
 * custom-column configuration, mixed-source tsvectors). */
export function buildSchema(
  metadata: CosmoMetadata,
  custom: RuntimeCustomConfig,
  scalars: RuntimeScalarsConfig = {},
  codecs: RuntimeCodecsConfig = {},
): RuntimeSchema {
  const problem = artifactFormatProblem(metadata);
  if (problem !== undefined) {
    throw new CosmoError({
      reason: 'invalid-metadata',
      message: `cosmo: ${problem}`,
    });
  }
  checkMembers(
    'the artifact',
    metadata as unknown as Rec,
    ENVELOPE_MEMBERS,
    NO_PROPS,
  );
  // Prototype-less too: `relation.target` is a metadata string, but an
  // unknown one must read as `undefined`, not as an inherited member.
  const models: Record<string, RuntimeModel> = Object.create(null);
  const tables = new Map<string, RuntimeModel>();
  /** One model's claim on a `schema.table` — its own, and its i18n shadow's.
   * Two models answering to one table made the lookup a driver error
   * resolves through answer for whichever was registered last. */
  const claim = (key: string, model: RuntimeModel): void => {
    const held = tables.get(key);
    if (held !== undefined) {
      fail(
        `${model.key} and ${held.key} are both ${key} — a table belongs to one model`,
      );
    }
    tables.set(key, model);
  };
  checkCustomNames(metadata, custom);
  for (const [modelKey, raw] of Object.entries(metadata.models)) {
    validateShape(modelKey, raw);
    validateColumns(metadata, custom, modelKey, raw);
    for (const [prop, relation] of Object.entries(raw.relations)) {
      validateRelation(metadata, modelKey, prop, relation);
    }
    const meta = ownKeysOnlyMeta(raw);
    const model: RuntimeModel = {
      key: modelKey,
      meta,
      shadowProps: shadowPropsOf(modelKey, meta),
    };
    models[modelKey] = model;
    claim(`${meta.schema}.${meta.table}`, model);
    if (meta.i18n !== undefined) {
      claim(`${meta.i18n.schema}.${meta.i18n.table}`, model);
    }
  }
  // The inverse of a polymorphic belongsTo reaches its arm only: derived
  // from the owning side's map once every model's shape is known.
  for (const model of Object.values(models)) {
    model.meta = {
      ...model.meta,
      relations: armedRelations(
        metadata.models,
        model.key,
        model.meta.relations,
      ),
    };
  }
  return {
    metadata,
    models,
    custom,
    tables,
    scalars: validateScalars(metadata, scalars),
    codecs: validateCodecs(metadata, codecs),
  };
}

/** What a `codecs` or `scalars` entry, a Custom resolver, a CustomSql
 * expression and a model's `custom` entry may carry (B413). */
const CODEC_KEYS = ['parse', 'serialize'] as const;
const RESOLVER_KEYS = ['deps', 'resolve'] as const;
const EXPRESSION_KEYS = ['sql', 'reads', 'pure'] as const;
const CUSTOM_ENTRY_KEYS = ['resolvers', 'expressions'] as const;

/** One entry's key set, closed: an unknown key is refused with the nearest
 * known one — `{ parse, serialize, bogus }` was taken, and a typo beside a
 * correct pair read as configuration that does nothing (B413). */
function closedEntry(
  at: string,
  entry: object,
  keys: readonly string[],
): void {
  for (const key of Object.keys(entry)) {
    if (keys.includes(key)) continue;
    const near = nearestName(key, keys);
    throw new CosmoError({
      reason: 'invalid-option',
      message: `cosmo: ${at} has an unknown key '${key}'${
        near === undefined ? '' : ` (did you mean '${near}'?)`
      } — it takes ${keys.map((k) => `\`${k}\``).join(', ')}`,
    });
  }
}

/** `custom`'s names, closed against the artifact as `scalars` and `codecs`
 * are (B413): every key a model, each entry `{ resolvers, expressions }`,
 * every resolver a Custom column of that model and every expression a
 * CustomSql one. `custom: { ownr: {} }` and a resolver for a column the
 * model has no Custom column for were accepted, and configured nothing. A
 * model with no custom column may still carry an empty entry (a class whose
 * `cosmo` static is `{}`). */
function checkCustomNames(
  metadata: CosmoMetadata,
  custom: RuntimeCustomConfig,
): void {
  const option = (message: string): never => {
    throw new CosmoError({ reason: 'invalid-option', message });
  };
  if (typeof custom !== 'object' || custom === null) {
    option('cosmo: `custom` is an object of per-model entries');
  }
  const models = Object.keys(metadata.models);
  for (const [modelKey, entry] of Object.entries(custom)) {
    if (!Object.hasOwn(metadata.models, modelKey)) {
      const near = nearestName(modelKey, models);
      option(
        `cosmo: custom['${modelKey}'] is not a model in the metadata${
          near === undefined ? '' : ` (did you mean '${near}'?)`
        } — keys are model keys`,
      );
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      option(
        `cosmo: custom['${modelKey}'] is an object of { resolvers, expressions }`,
      );
    }
    closedEntry(`custom['${modelKey}']`, entry, CUSTOM_ENTRY_KEYS);
    const columns = metadata.models[modelKey].columns;
    const flavors = [
      ['resolvers', 'app', 'Custom', RESOLVER_KEYS],
      ['expressions', 'sql', 'CustomSql', EXPRESSION_KEYS],
    ] as const;
    for (const [member, flavor, tag, keys] of flavors) {
      const map: unknown = entry[member];
      if (map === undefined) continue;
      if (typeof map !== 'object' || map === null || Array.isArray(map)) {
        option(
          `cosmo: custom['${modelKey}'].${member} is an object keyed by ${tag} column`,
        );
      }
      const own = Object.entries(columns)
        .filter(([, column]) => column.custom === flavor)
        .map(([prop]) => prop);
      for (const [prop, config] of Object.entries(map as object)) {
        if (!own.includes(prop)) {
          const near = nearestName(prop, own);
          option(
            `cosmo: custom['${modelKey}'].${member}['${prop}'] is not a ${tag} column of ${modelKey}${
              near === undefined
                ? own.length === 0 ? ` (${modelKey} has none)` : ''
                : ` (did you mean '${near}'?)`
            }`,
          );
        }
        if (typeof config !== 'object' || config === null) {
          option(
            `cosmo: custom['${modelKey}'].${member}['${prop}'] must be an object`,
          );
        }
        closedEntry(`custom['${modelKey}'].${member}['${prop}']`, config, keys);
      }
    }
  }
}

/** Index the column codecs by name (B358): each a `{ parse, serialize }`,
 * every name a column carries present — the types require it, a JS caller
 * or a stale artifact can still miss one, and a column read without its
 * codec hands the stored form to code typed for the carrier — and no name
 * no column carries (typo defense, the `scalars` rule). */
function validateCodecs(
  metadata: CosmoMetadata,
  codecs: RuntimeCodecsConfig,
): ReadonlyMap<string, RuntimeColumnCodec> {
  const used = new Map<string, string>();
  for (const [key, model] of Object.entries(metadata.models)) {
    for (const [prop, column] of Object.entries(model.columns)) {
      if (column.codec !== undefined && !used.has(column.codec)) {
        used.set(column.codec, `${key}.${prop}`);
      }
    }
  }
  const option = (message: string): never => {
    throw new CosmoError({ reason: 'invalid-option', message });
  };
  if (typeof codecs !== 'object' || codecs === null) {
    option('cosmo: `codecs` is an object of { parse, serialize } by name');
  }
  const index = new Map<string, RuntimeColumnCodec>();
  for (const [name, codec] of Object.entries(codecs)) {
    if (!used.has(name)) {
      option(
        `cosmo: codecs['${name}'] matches no Codec column in the metadata (keys are the name a column declares, Codec<'${name}', …>)`,
      );
    }
    if (
      typeof codec?.parse !== 'function' ||
      typeof codec?.serialize !== 'function'
    ) {
      option(`cosmo: codecs['${name}'] needs parse and serialize functions`);
    }
    closedEntry(`codecs['${name}']`, codec, CODEC_KEYS);
    index.set(name, codec);
  }
  for (const [name, column] of used) {
    if (!index.has(name)) {
      option(
        `cosmo: codecs['${name}'] is missing — ${column} is declared Codec<'${name}', …>, and reads and writes through it (specs/extensible-scalars.md)`,
      );
    }
  }
  return index;
}

/** Index the codecs by pgType, rejecting a key no Opaque column carries
 * (typo defense: a codec that never applies is a silent text pass-through). */
function validateScalars(
  metadata: CosmoMetadata,
  scalars: RuntimeScalarsConfig,
): ReadonlyMap<string, RuntimeScalarCodec> {
  const opaqueTypes = new Set<string>();
  for (const model of Object.values(metadata.models)) {
    for (const column of Object.values(model.columns)) {
      if (column.decode === 'opaque') opaqueTypes.add(column.pgType);
    }
  }
  const codecs = new Map<string, RuntimeScalarCodec>();
  for (const [pgType, codec] of Object.entries(scalars)) {
    if (!opaqueTypes.has(pgType)) {
      throw new CosmoError({
        reason: 'invalid-option',
        message:
          `cosmo: scalars['${pgType}'] matches no Opaque column in the metadata (keys are the column's Postgres type as pull spelled it)`,
      });
    }
    if (
      typeof codec?.parse !== 'function' ||
      typeof codec?.serialize !== 'function'
    ) {
      throw new CosmoError({
        reason: 'invalid-option',
        message:
          `cosmo: scalars['${pgType}'] needs parse and serialize functions`,
      });
    }
    closedEntry(`scalars['${pgType}']`, codec, CODEC_KEYS);
    codecs.set(pgType, codec);
  }
  return codecs;
}

/** Whether a projectionless query reads this column: Custom / CustomSql are
 * opt-in, a TsVector is never in a result (specs/full-text-search.md), and a
 * `Hidden<T>` column is reached only by naming it in `select`
 * (specs/hidden-columns.md). The one rule behind every default projection —
 * compile.ts#selectionOf and share.ts#defaultProps both ask it. */
export function defaultProjected(column: ColumnMeta): boolean {
  return column.custom === undefined && column.decode !== 'tsvector' &&
    column.hidden !== true;
}

/** What an unknown name with no near miss can also be (B162): a column or
 * relation the database and the types have and the artifact lacks. */
const STALE =
  'if the table has it, the metadata artifact is behind: re-run `cosmo generate` (and register any new model in `Models`)';

/** Past this many names, a model's list is not worth reading in a message. */
const SHORT_LIST = 12;

/** The tail of an unknown-name refusal: the did-you-mean when a name is a
 * typo away; otherwise what the likeliest cause, a wrong name, needs — the
 * names that contain it (or that it contains: a through relation `pull`
 * named `TagsViaPostTag` for `Tags`) and the model's own list when short —
 * and the stale-artifact advice second (B391). It used to lead with that
 * advice alone, which sent a misspelling to re-run `generate`. */
function unknownTail(prop: string, names: readonly string[]): string {
  const near = nearestName(prop, names);
  if (near !== undefined) return ` (did you mean '${near}'?)`;
  const lower = prop.toLowerCase();
  const close = names.filter((name) => {
    const other = name.toLowerCase();
    return other.includes(lower) || lower.includes(other);
  });
  const said: string[] = [];
  if (close.length > 0) {
    said.push(
      `the closest: ${close.slice(0, 3).map((n) => `'${n}'`).join(', ')}`,
    );
  }
  if (names.length <= SHORT_LIST) {
    said.push(
      names.length === 0
        ? 'the model has none'
        : `the model has ${names.map((n) => `'${n}'`).join(', ')}`,
    );
  }
  said.push(STALE);
  return ` — ${said.join('; ')}`;
}

/** Column lookup that names the model when a property does not exist —
 * reachable from untyped (plain JS) callers the Strict types never saw. */
export function columnOf(model: RuntimeModel, prop: string): ColumnMeta {
  const column = model.meta.columns[prop];
  if (column === undefined) {
    // Every surface but `include` tries a relation first and falls through
    // here, so the key may be a misspelt or renamed relation (`Profiles`
    // after B117's singular hasOne): the suggestion searches both.
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: unknown column ${model.key}.${prop}${
        unknownTail(prop, [
          ...Object.keys(model.meta.columns),
          ...Object.keys(model.meta.relations),
        ])
      }`,
    });
  }
  return column;
}

/** The same for a relation, for the one surface whose keys can only be
 * relations: `include`. Every other surface tries `relations[prop]` and
 * falls through to a column, so an unknown key reaches `columnOf`; include
 * has nothing to fall through to and used to hand `undefined` on. */
export function relationOf(model: RuntimeModel, prop: string): RelationMeta {
  const relation = model.meta.relations[prop];
  if (relation === undefined) {
    const names = Object.keys(model.meta.relations);
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: unknown relation ${model.key}.${prop}${
        RELATION_ARGUMENTS.has(prop) &&
          nearestName(prop, names) === undefined
          // A typo, not a stale artifact (B242): the advice to re-run
          // `generate` was given for `include: { where: … }`.
          ? ` — \`${prop}\` belongs one level down, in a relation's own argument: \`include: { <relation>: { ${prop}: … } }\``
          : unknownTail(prop, names)
      }`,
    });
  }
  return relation;
}

/** The keys of one relation's argument (`{ where, select, … }`), which a
 * slip writes into the include map itself. */
const RELATION_ARGUMENTS: ReadonlySet<string> = new Set([
  'where',
  'select',
  'include',
  'omit',
  'orderBy',
  'page',
  'pageSize',
  'offset',
  'distinct',
  'withDeleted',
  'onlyDeleted',
]);
