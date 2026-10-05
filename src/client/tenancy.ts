// Tenant scopes (specs/tenant-scopes.md): the value `db.$scope(…)` binds,
// checked once when the scoped client is made, and the root client's
// refusal of the tagged models. The compile side — the predicate on every
// scope a statement reaches, the refusal there — is context.ts#tenantOf.
import type { ColumnMeta } from '../types/metadata.ts';
import type { TenantScope } from './context.ts';
import { showValue } from './context.ts';
import { CosmoError } from './errors.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';
import { baseName, INT8_MAX, INT8_MIN, INT_RANGE } from './validate.ts';

type Rec = Record<string, unknown>;

interface TenantColumn {
  prop: string;
  column: ColumnMeta;
}

/** Per schema: `$scope` reads it on every call, once per request. */
const columns = new WeakMap<RuntimeSchema, TenantColumn | undefined>();

/** The tenant column as the tagged models declare it, or undefined when the
 * artifact has no tenant scopes. */
export function tenantColumn(
  schema: RuntimeSchema,
): TenantColumn | undefined {
  if (columns.has(schema)) return columns.get(schema);
  let found: TenantColumn | undefined;
  const key = schema.metadata.tenantKey;
  if (key !== undefined) {
    for (const model of Object.values(schema.models)) {
      if (model.meta.tenant === undefined) continue;
      found = { prop: key.prop, column: model.meta.columns[model.meta.tenant] };
      break;
    }
  }
  columns.set(schema, found);
  return found;
}

/** Whether a scope reaches `model`'s rows: it is tagged, or it is the
 * tenant root (B284), whose writes a scope addresses by its key. What makes
 * a scoped miss say "or another tenant's". */
export function scopeReaches(
  schema: RuntimeSchema,
  model: RuntimeModel,
): boolean {
  return model.meta.tenant !== undefined ||
    schema.metadata.tenantKey?.root?.model === model.key;
}

/** What `value` should have been for the tenant column, or undefined when
 * it fits. Stricter than a filter's equality shorthand: a scope is one
 * value of the column's own carrier, so `'7'` for an integer key is
 * refused rather than cast. */
function carrierMiss(column: ColumnMeta, value: unknown): string | undefined {
  const family = column.decode;
  switch (family) {
    // A tenant id is a whole number in practice; a float key is not one.
    // The column's own range too (B289): 2 ** 31 for an `integer` key would
    // otherwise pass here and fail at the first query as a Postgres 22003.
    case 'number': {
      if (!Number.isSafeInteger(value)) return 'a whole number';
      const base = baseName(column.pgType);
      const range = INT_RANGE[base];
      return range === undefined ||
          (range[0] <= (value as number) && (value as number) <= range[1])
        ? undefined
        : `a whole number within ${base} (${range[0]} to ${range[1]})`;
    }
    case 'bigint': {
      if (typeof value !== 'bigint' && !Number.isSafeInteger(value)) {
        return 'a bigint (or a safe integer number)';
      }
      const big = BigInt(value as bigint | number);
      return INT8_MIN <= big && big <= INT8_MAX
        ? undefined
        : `within bigint (${INT8_MIN} to ${INT8_MAX})`;
    }
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'true or false';
    case 'date':
      return value instanceof Date && !Number.isNaN(value.getTime())
        ? undefined
        : 'a valid Date';
    case 'bytes':
      return value instanceof Uint8Array ? undefined : 'a Uint8Array';
    default:
      // string, uuid, decimal, interval, time, enum:<name>: text-carried.
      return typeof value === 'string' ? undefined : 'a string';
  }
}

/** The scope `db.$scope(arg)` binds (specs/tenant-scopes.md "Runtime"):
 * exactly the tenant property, with one non-null value of its carrier. */
export function scopeValue(schema: RuntimeSchema, arg: unknown): TenantScope {
  const tenant = tenantColumn(schema)!;
  const fail = (why: string): never => {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: $scope takes { ${tenant.prop}: <value> } — ${why} (specs/tenant-scopes.md)`,
    });
  };
  if (typeof arg !== 'object' || arg === null || Array.isArray(arg)) {
    return fail(`got ${showValue(arg)}`);
  }
  const keys = Object.keys(arg);
  const other = keys.find((key) => key !== tenant.prop);
  if (other !== undefined) {
    return fail(`\`${other}\` is not the tenant column`);
  }
  // Own keys only, as every other intake reads them (B289).
  const value = Object.hasOwn(arg, tenant.prop)
    ? (arg as Rec)[tenant.prop]
    : undefined;
  if (value === undefined || value === null) {
    return fail(
      `a scope is one tenant: ${tenant.prop} cannot be ${String(value)}`,
    );
  }
  if (Array.isArray(value)) {
    return fail(
      'one value per scope — a user in several tenants holds a scoped client for each',
    );
  }
  const expected = carrierMiss(tenant.column, value);
  if (expected !== undefined) {
    return fail(`${tenant.prop} is ${expected}, got ${showValue(value)}`);
  }
  if (tenant.column.decode.startsWith('enum:')) {
    const meta = schema.metadata.enums[tenant.column.decode.slice(5)];
    if (meta.kind === 'enum' && !meta.members.includes(value as string)) {
      return fail(
        `${showValue(value)} is not a member of ${meta.pgName} (${
          meta.members.join(', ')
        })`,
      );
    }
  }
  return { prop: tenant.prop, value };
}

/** The root clients' member for a tenant-scoped model, on their prototype
 * (model-client.ts#modelsOf): a getter that says what to use instead — the
 * type layer leaves the model out, so only an untyped caller (or a cast)
 * gets here. */
export function refuseOnRoot(prototype: Rec, model: RuntimeModel): void {
  const prop = model.meta.tenant!;
  const column = model.meta.columns[prop].column;
  Object.defineProperty(prototype, model.key, {
    enumerable: false,
    configurable: true,
    get() {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key} is tenant-scoped (${column}): the root client does not reach it — use db.$scope({ ${prop} }) for one tenant's rows, or db.$unscoped for every tenant's (specs/tenant-scopes.md)`,
      });
    },
  });
}
