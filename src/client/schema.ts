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
import { CosmoError } from './errors.ts';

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
      Record<string, { sql(sql: unknown, args: unknown): unknown }>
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

export interface RuntimeModel {
  key: string;
  meta: ModelMeta;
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
}

function fail(message: string): never {
  throw new CosmoError(`cosmo: invalid metadata — ${message}`);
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
    if (
      column.decode.startsWith('enum:') &&
      metadata.enums[column.decode.slice('enum:'.length)] === undefined
    ) {
      fail(`column ${modelKey}.${prop} references unknown ${column.decode}`);
    }
    if (column.custom === 'app' && !custom[modelKey]?.resolvers?.[prop]) {
      fail(
        `Custom column ${modelKey}.${prop} has no resolver configured (pass it in createClient's custom option)`,
      );
    }
    if (column.custom === 'sql' && !custom[modelKey]?.expressions?.[prop]) {
      fail(
        `CustomSql column ${modelKey}.${prop} has no expression configured (pass it in createClient's custom option)`,
      );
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
): RuntimeSchema {
  if (metadata?.version !== 1) {
    throw new CosmoError(
      `cosmo: unsupported metadata version ${
        JSON.stringify(metadata?.version)
      } — re-run \`cosmo generate\` with this library version`,
    );
  }
  // Prototype-less too: `relation.target` is a metadata string, but an
  // unknown one must read as `undefined`, not as an inherited member.
  const models: Record<string, RuntimeModel> = Object.create(null);
  const tables = new Map<string, RuntimeModel>();
  for (const [modelKey, raw] of Object.entries(metadata.models)) {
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
    tables.set(`${meta.schema}.${meta.table}`, model);
    if (meta.i18n !== undefined) {
      tables.set(`${meta.i18n.schema}.${meta.i18n.table}`, model);
    }
  }
  return {
    metadata,
    models,
    custom,
    tables,
    scalars: validateScalars(metadata, scalars),
  };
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
      throw new CosmoError(
        `cosmo: scalars['${pgType}'] matches no Opaque column in the metadata (keys are the column's Postgres type as pull spelled it)`,
      );
    }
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

/** Column lookup that names the model when a property does not exist —
 * reachable from untyped (plain JS) callers the Strict types never saw. */
export function columnOf(model: RuntimeModel, prop: string): ColumnMeta {
  const column = model.meta.columns[prop];
  if (column === undefined) {
    throw new CosmoError(`cosmo: unknown column ${model.key}.${prop}`);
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
    throw new CosmoError(`cosmo: unknown relation ${model.key}.${prop}`);
  }
  return relation;
}
