// The inverse side of a polymorphic `BelongsTo` (specs/polymorphic-relations.md
// "The inverse side", B105). `Article.Revisions` joins on `record_id` like any
// has-relation, but `revisions.record_id = 1` names article 1, video 1 and a
// legacy note alike: the relation reaches only its *arm*, the rows whose
// discriminator is a `DiscMap` key mapping to the owner. Nothing in the
// artifact says so directly — every artifact already carries the owning
// side's map, so the arm is derived from it here, once, by every reader of an
// artifact: the client's intake, the validators, and `generate`.
import type { ModelMeta, RelationMeta } from '../types/metadata.ts';
import { CosmoError } from './errors.ts';

/** The discriminator column (a property of the table it sits on) and the
 * values that belong to one side of the relation. */
export interface Arm {
  column: string;
  values: readonly string[];
}

/** A relation as the client holds it: the artifact's facts, plus the arms
 * intake derived. `arm` is a direct has-relation's, on the target rows;
 * `throughArms` a through relation's, both on the join rows — `near` toward
 * the owner, `far` toward the target. */
export type RuntimeRelation = RelationMeta & {
  arm?: Arm;
  throughArms?: { near?: Arm; far?: Arm };
};

type Pairs = readonly (readonly [string, string])[];

function samePairs(a: Pairs, b: Pairs): boolean {
  return a.length === b.length &&
    a.every(([x, y], i) => x === b[i][0] && y === b[i][1]);
}

function inverted(pairs: Pairs): Pairs {
  return pairs.map(([a, b]) => [b, a] as const);
}

/** The arm `side` reaches on `on`'s rows: the polymorphic `belongsTo` on
 * `on` whose pairs are `pairs`, narrowed to the map keys naming `side`. */
function armOn(
  models: Readonly<Record<string, ModelMeta>>,
  label: string,
  on: string,
  pairs: Pairs,
  side: string,
): Arm | undefined {
  for (const [prop, owning] of Object.entries(models[on]?.relations ?? {})) {
    const discriminator = owning.discriminator;
    if (owning.kind !== 'belongsTo' || discriminator === undefined) continue;
    if (!samePairs(owning.pairs, pairs)) continue;
    const values = Object.keys(discriminator.map).filter((value) =>
      discriminator.map[value] === side
    );
    if (values.length === 0) {
      throw new CosmoError({
        reason: 'invalid-metadata',
        message:
          `cosmo: invalid metadata — relation ${label} is the inverse of ${on}.${prop}, whose discriminator map ${
            JSON.stringify(discriminator.map)
          } names no value for '${side}' — re-run \`cosmo generate\``,
      });
    }
    return { column: discriminator.column, values };
  }
  return undefined;
}

/** `relation` of `modelKey` with its arms, or `relation` itself when it
 * reaches no polymorphic side. Throws when the owning side's map names no
 * value for the model the relation claims. */
export function withArms(
  models: Readonly<Record<string, ModelMeta>>,
  modelKey: string,
  prop: string,
  relation: RelationMeta,
): RuntimeRelation {
  const label = `${modelKey}.${prop}`;
  if (relation.kind === 'hasOne' || relation.kind === 'hasMany') {
    const arm = armOn(
      models,
      label,
      relation.target,
      inverted(relation.pairs),
      modelKey,
    );
    return arm === undefined ? relation : { ...relation, arm };
  }
  if (relation.through === undefined) return relation;
  const near = armOn(
    models,
    label,
    relation.through,
    inverted(relation.pairs),
    modelKey,
  );
  const far = armOn(
    models,
    label,
    relation.through,
    // A through relation always carries its far pairs: intake checks it
    // (schema.ts THROUGH_MEMBERS), and so does every artifact `generate`
    // writes.
    relation.targetPairs!,
    relation.target,
  );
  if (near === undefined && far === undefined) return relation;
  return {
    ...relation,
    throughArms: {
      ...(near === undefined ? {} : { near }),
      ...(far === undefined ? {} : { far }),
    },
  };
}

/** Every relation of `meta` with its arms (the relations record rebuilt only
 * when one changed). */
export function armedRelations(
  models: Readonly<Record<string, ModelMeta>>,
  modelKey: string,
  relations: Readonly<Record<string, RelationMeta>>,
): Record<string, RuntimeRelation> {
  const out: Record<string, RuntimeRelation> = Object.create(null);
  for (const [prop, relation] of Object.entries(relations)) {
    out[prop] = withArms(models, modelKey, prop, relation);
  }
  return out;
}

/** Whether a value written to an arm's column belongs to it. */
export function inArm(arm: Arm, value: unknown): boolean {
  return typeof value === 'string' && arm.values.includes(value);
}

/** `'Comment', 'legacy-note'` — for messages. */
export function showArm(arm: Arm): string {
  return arm.values.map((value) => `'${value}'`).join(', ');
}
