// Runtime payload validation (specs/validators.md): the types over
// `createValidators`, which reads the metadata artifact and hands back one
// Standard Schema per model per write verb. Runtime-facing value types, like
// metadata.ts — no tag machinery, but the payload types they carry are the
// type layer's own, so a validated value is exactly what `data` accepts.
import type { ViewTag } from './core.ts';
import type { CreatePayload, UpdatePayload } from './inputs.ts';
import type { ClientModel, ModelsCombined } from './client.ts';

/** The Standard Schema v1 interface, copied rather than depended on (the spec
 * ships as types meant to be vendored). A cosmo validator satisfies it, so it
 * drops into tRPC / Hono / oRPC / TanStack Form untouched. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaProps<Input, Output>;
}

/** @internal */
export interface StandardSchemaProps<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (
    value: unknown,
  ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
  readonly types?: StandardSchemaTypes<Input, Output> | undefined;
}

/** @internal */
export interface StandardSchemaTypes<Input = unknown, Output = Input> {
  readonly input: Input;
  readonly output: Output;
}

/** @internal */
export type StandardSchemaResult<Output> =
  | StandardSchemaSuccess<Output>
  | StandardSchemaFailure;

/** @internal */
export interface StandardSchemaSuccess<Output> {
  readonly value: Output;
  readonly issues?: undefined;
}

/** @internal */
export interface StandardSchemaFailure {
  readonly issues: ReadonlyArray<StandardSchemaIssue>;
}

/** @internal */
export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

/** Why one value was rejected — machine-readable, so a form can render its
 * own copy instead of cosmo's message (specs/validators.md "Issues"). */
export type ValidationCode =
  | 'required'
  | 'unknown'
  | 'type'
  | 'null'
  | 'range'
  | 'length'
  | 'format'
  | 'enum'
  | 'empty';

export type ValidationIssue = {
  message: string;
  /** Property path from the payload root: `['author', 'create', 'email']`. */
  path: readonly (string | number)[];
  code: ValidationCode;
};

export type ParseResult<Output> =
  | { ok: true; value: Output; issues?: undefined }
  | { ok: false; value?: undefined; issues: readonly ValidationIssue[] };

/** cosmo's `~standard`: the interface's own props with `validate` narrowed to
 * the synchronous half. Assignable to `StandardSchemaProps` (a sync return is
 * assignable to `Result | Promise<Result>`), so the schema still satisfies the
 * interface — but a caller reaching through `~standard` directly gets a plain
 * @internal
 * result to narrow, not a union with a promise. */
export interface StandardSchemaSyncProps<Input = unknown, Output = Input>
  extends StandardSchemaProps<Input, Output> {
  readonly validate: (value: unknown) => StandardSchemaResult<Output>;
}

/** One payload validator: a Standard Schema, plus the two spellings a caller
 * reaches for directly. */
export interface Validator<Output> extends StandardSchemaV1<unknown, Output> {
  readonly '~standard': StandardSchemaSyncProps<unknown, Output>;
  /** The parsed (coerced) payload, or `ValidationError`. */
  parse(value: unknown): Output;
  safeParse(value: unknown): ParseResult<Output>;
}

export type ValidatorOptions = {
  /** Accept and convert the JSON spellings of values JSON has no type for
   * (default `true`; specs/validators.md "Coercion"). */
  coerce?: boolean;
  /** A key with no place in the payload: fail (default) or drop it. */
  unknownKeys?: 'error' | 'strip';
};

export type ModelValidators<Model> = {
  create: Validator<CreatePayload<Model>>;
  update: Validator<UpdatePayload<Model>>;
};

/** Models with writable payloads — views and materialized views have none,
 * @internal
 * and get no key at all (the `ReadonlyModelClient` rule). */
export type WritableModelKey<M extends ModelsCombined> = {
  [Key in keyof M]: M[Key]['withRelations'] extends ViewTag ? never : Key;
}[keyof M];

export type Validators<M extends ModelsCombined> = {
  [Key in WritableModelKey<M>]: ModelValidators<ClientModel<M, Key & keyof M>>;
};
