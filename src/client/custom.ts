// Class statics (specs/class-statics.md): the two helpers that let a shape
// class carry its model's custom-column config. Both run in user code and
// hand createClient the plain `CustomConfig` it already takes — the client
// never reads a class, and `buildSchema` validates the result exactly as it
// validates a hand-written object.
import type {
  CustomDefiner,
  CustomFrom,
  CustomSource,
  ModelsCombined,
} from '../types/mod.ts';
import { CosmoError } from './errors.ts';

/** The definer for a model set — `const define = defineCustom<Models>()`,
 * then `static cosmo = define('user', { resolvers, expressions })` on the
 * class. A static initializer has no contextual type of its own; the definer
 * supplies the model's `CustomConfig` slice and infers each resolver's rows
 * from its own `deps`. Identity at runtime. */
export function defineCustom<M extends ModelsCombined>(): CustomDefiner<M> {
  // The deps-precise config is the registry slice with rows narrowed per
  // entry — assignable through the PK-row method seam (pinned in
  // tests/type-tests.ts), which TS cannot prove for an open `D`.
  return (_model, config) => config as never;
}

/** Assemble `createClient`'s `custom` from classes carrying `cosmoModel` +
 * `cosmo` statics and/or plain per-model objects. Two sources claiming one
 * model, or a `cosmo` block on a class without `cosmoModel` (a hand-written
 * class, or a classes file from before M10), throw `CosmoError`; a class
 * without `cosmo` contributes nothing. */
export function customFrom<S extends readonly CustomSource[]>(
  ...sources: S
): CustomFrom<S> {
  const config: Record<string, object> = {};
  const claim = (model: string, block: object, origin: string): void => {
    if (model in config) {
      throw new CosmoError({
        reason: 'invalid-option',
        message:
          `cosmo: customFrom: model '${model}' is configured by more than one ` +
          `source (${origin} repeats an earlier one)`,
      });
    }
    config[model] = block;
  };
  for (const source of sources) {
    const statics = source as {
      readonly cosmoModel?: unknown;
      readonly cosmo?: object;
      readonly name?: string;
    };
    if (
      typeof source === 'function' || 'cosmoModel' in source ||
      'cosmo' in source
    ) {
      if (statics.cosmo === undefined) continue;
      if (typeof statics.cosmoModel !== 'string') {
        throw new CosmoError({
          reason: 'invalid-option',
          message:
            `cosmo: customFrom: ${describe(source)} has a 'cosmo' block but ` +
            `no 'cosmoModel' static — regenerate the classes file ` +
            `(cosmo generate --classes) or declare ` +
            `\`static readonly cosmoModel = '<model>' as const\``,
        });
      }
      claim(statics.cosmoModel, statics.cosmo, describe(source));
      continue;
    }
    for (const [model, block] of Object.entries(source)) {
      if (block !== undefined) claim(model, block, 'an object source');
    }
  }
  return config as CustomFrom<S>;
}

function describe(source: CustomSource): string {
  if (typeof source === 'function') {
    const name = (source as { name?: string }).name;
    return name === undefined || name === ''
      ? 'an anonymous class'
      : `class ${name}`;
  }
  return 'a statics object';
}
