// The relation half of a mutation payload (backlog B68): the op objects each
// relation kind takes in a create and in an update, written out once as data
// — src/types/inputs.ts' CreatePayload / UpdatePayload relation halves, for
// the runtime. Two readers share it: the payload validators (validate.ts),
// which walk a payload that arrived and collect every issue, and the mutation
// compiler, which refuses the first op it cannot read before either walker
// in mutate.ts reads it (specs/errors.md "Input the database never sees").
import type { Arm, RuntimeRelation } from './arms.ts';
import { CosmoError } from './errors.ts';
import { nearestName, type Path, showPath, showValue } from './context.ts';

type Rec = Record<string, unknown>;
export type Verb = 'create' | 'update';

/** What one key of a nested relation object holds. */
export type Shape =
  | {
    of: Verb;
    model: string;
    supplied?: readonly string[];
    /** The polymorphic arms a created row joins (arms.ts): its
     * discriminator is cosmo's to write, or the caller's within the arm. */
    arms?: readonly Arm[];
  }
  | { of: 'unique'; model: string }
  | { of: 'where' }
  | { of: 'boolean' }
  | { of: 'list'; item: Shape }
  | { of: 'fields'; fields: Record<string, Shape>; required: string[] };

const WHERE: Shape = { of: 'where' };
const BOOLEAN: Shape = { of: 'boolean' };
const list = (item: Shape): Shape => ({ of: 'list', item });
const fields = (
  fields: Record<string, Shape>,
  required: string[],
): Shape => ({ of: 'fields', fields, required });

/** A direct has* child's FK back to its parent: the chain fills those in, so
 * a nested create does not have to. */
function childKeys(relation: RuntimeRelation): readonly string[] {
  return relation.pairs.map(([, targetProp]) => targetProp);
}

/** A child created through `relation`: its FK back to the parent is
 * supplied, and its discriminator stamped when the relation is the inverse
 * of a polymorphic belongsTo. */
function childShape(relation: RuntimeRelation): Shape {
  return {
    of: 'create',
    model: relation.target,
    supplied: childKeys(relation),
    ...(relation.arm === undefined ? {} : { arms: [relation.arm] }),
  };
}

/** The arms a join row created through `relation` is stamped with. */
export function joinArms(relation: RuntimeRelation): Arm[] {
  const arms = relation.throughArms;
  return [arms?.near, arms?.far].filter((arm) => arm !== undefined);
}

/** A through relation's join row holds both FKs, near and far. */
function joinKeys(relation: RuntimeRelation): readonly string[] {
  const near = relation.pairs.map(([, throughProp]) => throughProp);
  // deno-coverage-ignore-start -- a through relation always carries its far
  // join pairs (the artifact's own invariant); the guard keeps types honest
  if (relation.targetPairs === undefined) return near;
  // deno-coverage-ignore-stop
  return [
    ...near,
    ...relation.targetPairs.map(([throughProp]) => throughProp),
  ];
}

/** `{ where, create? }`, singular or plural per relation arity. Through
 * relations wrap their payloads with the join row. */
export function connectShape(
  relation: RuntimeRelation,
  arity: 'one' | 'many',
): Shape {
  const target = relation.target;
  // A belongsTo target holds no FK to us; every other direct relation's
  // child does.
  const created: Shape = relation.through !== undefined
    ? joinWrap(relation, 'create')
    : relation.kind === 'belongsTo'
    ? { of: 'create', model: target }
    : childShape(relation);
  return arity === 'one'
    ? fields({ where: { of: 'unique', model: target }, create: created }, [
      'where',
    ])
    : fields({
      where: list({ of: 'unique', model: target }),
      create: list(created),
    }, ['where']);
}

/** A through relation's payload: the target row, plus the join row's own
 * columns. */
function joinWrap(relation: RuntimeRelation, verb: Verb): Shape {
  const through = relation.through;
  // deno-coverage-ignore-start -- a through relation always names its join
  // model (the artifact's own invariant); the guard keeps the types honest
  if (through === undefined) {
    throw new CosmoError({
      reason: 'invalid-metadata',
      message:
        `cosmo: relation to '${relation.target}' is a through relation without a join model — re-run \`cosmo generate\``,
    });
  }
  // deno-coverage-ignore-stop
  const arms = joinArms(relation);
  return fields({
    relation: { of: verb, model: relation.target },
    join: verb === 'create' && arms.length > 0
      ? { of: verb, model: through, supplied: joinKeys(relation), arms }
      : { of: verb, model: through, supplied: joinKeys(relation) },
  }, ['relation']);
}

export function createShape(relation: RuntimeRelation): Record<string, Shape> {
  const target = relation.target;
  switch (relation.kind) {
    case 'belongsTo':
      return {
        create: { of: 'create', model: target },
        connect: connectShape(relation, 'one'),
      };
    case 'hasOne':
      return {
        create: childShape(relation),
        connect: connectShape(relation, 'one'),
      };
    case 'hasMany':
      return {
        create: fields({
          data: list(childShape(relation)),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        connect: connectShape(relation, 'many'),
      };
    case 'hasOneThrough':
      return {
        create: joinWrap(relation, 'create'),
        connect: connectShape(relation, 'one'),
      };
    case 'hasManyThrough':
      return {
        create: fields({
          data: list(joinWrap(relation, 'create')),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        connect: connectShape(relation, 'many'),
      };
  }
}

export function updateShape(relation: RuntimeRelation): Record<string, Shape> {
  const target = relation.target;
  switch (relation.kind) {
    // belongsTo is handled before this (payload-or-connect).
    // deno-coverage-ignore-start -- unreachable: checkRelation branches first
    case 'belongsTo':
      return { connect: connectShape(relation, 'one') };
      // deno-coverage-ignore-stop
    case 'hasOne':
      return {
        create: childShape(relation),
        update: { of: 'update', model: target },
        connect: connectShape(relation, 'one'),
      };
    case 'hasMany':
      return {
        disconnect: WHERE,
        set: list({ of: 'unique', model: target }),
        connect: connectShape(relation, 'many'),
        create: fields({
          data: list(childShape(relation)),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        update: fields({
          where: WHERE,
          data: { of: 'update', model: target },
        }, ['where', 'data']),
        delete: WHERE,
      };
    case 'hasOneThrough':
      return {
        disconnect: WHERE,
        update: { of: 'update', model: target },
        create: joinWrap(relation, 'create'),
        connect: connectShape(relation, 'one'),
      };
    case 'hasManyThrough':
      return {
        set: list({ of: 'unique', model: target }),
        disconnect: WHERE,
        connect: connectShape(relation, 'many'),
        create: fields({
          data: list(joinWrap(relation, 'create')),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        update: fields({
          where: WHERE,
          data: joinWrap(relation, 'update'),
          create: list({ of: 'create', model: target }),
        }, ['where', 'data']),
        delete: WHERE,
      };
  }
}

// ---------------------- the compiler's intake ----------------------

function isPlainObject(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null &&
    !Array.isArray(value) && !(value instanceof Date) &&
    !(value instanceof Uint8Array);
}

type Fields = Extract<Shape, { of: 'fields' }>;

/** A fields shape in its documented spelling: `{ where, create? }`. */
function spell(shape: Fields): string {
  const required = shape.required;
  return `{ ${
    Object.keys(shape.fields)
      .map((key) => required.includes(key) ? key : `${key}?`)
      .join(', ')
  } }`;
}

/** `authorId: null` for each foreign-key column of a belongsTo. */
function unlink(relation: RuntimeRelation): string {
  return relation.pairs.map(([local]) => `\`${local}: null\``).join(', ');
}

/** Prisma op names a relation does not have here, and the spelling that
 * does the same (docs/from-prisma.md "Nested writes"). Each applies only
 * where the op it points at exists for the kind and verb. */
function prismaOp(key: string, ops: Record<string, Shape>): string {
  const scoped = (op: string, member: string) => {
    const shape = ops[op];
    return shape !== undefined && shape.of === 'fields' &&
      member in shape.fields;
  };
  // Every kind takes `connect` in both verbs.
  if (key === 'connectOrCreate') {
    return ' — connect-or-create is `connect: { where, create }`';
  }
  if (key === 'createMany' && scoped('create', 'data')) {
    return ' — several rows are `create: { data: [ … ] }`';
  }
  if (key === 'updateMany' && scoped('update', 'where')) {
    return ' — `update: { where, data }` updates every row `where` matches';
  }
  if (key === 'deleteMany' && ops.delete !== undefined) {
    return ' — `delete` takes the filter itself';
  }
  return '';
}

/** What a belongsTo update's bare payload may not mean: a key that is not
 * the target's but is a Prisma op names what the caller was after. */
function belongsToUpdateOp(
  key: string,
  prop: string,
  relation: RuntimeRelation,
): string | undefined {
  switch (key) {
    case 'disconnect':
      return `a belongsTo has no \`disconnect\` — unlink it through its foreign key: ${
        unlink(relation)
      }`;
    case 'update':
      return `a belongsTo in an update takes the related row's fields directly — \`${prop}: { … }\`, not \`${prop}: { update: { … } }\``;
    case 'create':
    case 'connectOrCreate':
    case 'upsert':
      return "a belongsTo in an update takes `connect` — connect-or-create is `connect: { where, create }` — or the related row's fields";
  }
  return undefined;
}

/** Refuse a relation op the mutation compiler cannot read as written, before
 * either walker reads it: a value that is not an op object, an op the
 * relation does not take in this verb, no op at all, or a container of the
 * wrong kind inside one. Each message names the path as written, what
 * arrived, and the documented shape, with Prisma's spelling translated where
 * it is the likely cause. It stops where a row payload or a filter begins —
 * the walkers own those. `targetHas` says whether a key is a column or
 * relation of the target, for the one position that is a row payload itself:
 * a belongsTo's update. */
export function checkRelationOp(
  model: string,
  prop: string,
  relation: RuntimeRelation,
  value: unknown,
  at: Path,
  verb: Verb,
  targetHas: (key: string) => boolean,
): void {
  const label = `${model}.${prop}`;
  if (relation.discriminator !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${label} is polymorphic — write the discriminator and FK columns directly`,
    });
  }
  // A belongsTo update is the target's own update payload or a `connect`;
  // the compiler's discriminant is the key's presence.
  const payloadOrConnect = verb === 'update' && relation.kind === 'belongsTo';
  const ops = payloadOrConnect
    ? { connect: connectShape(relation, 'one') }
    : verb === 'create'
    ? createShape(relation)
    : updateShape(relation);
  if (!isPlainObject(value)) {
    const hint = value === true
      ? ' — `true` names a relation in a selection; in `data` it takes ops'
      : value === null && relation.kind === 'belongsTo'
      ? ` — a belongsTo is unlinked through its foreign key: ${
        unlink(relation)
      }`
      : '';
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath(at)
      }\`: a relation takes an object of ops — ${
        payloadOrConnect
          ? "`connect`, or the related row's fields"
          : Object.keys(ops).join(', ')
      } — got ${showValue(value)}${hint}`,
    });
  }
  const present = Object.keys(value).filter((key) => value[key] !== undefined);
  if (payloadOrConnect) {
    if (!('connect' in value)) {
      for (const key of present) {
        if (targetHas(key)) continue;
        const meant = belongsToUpdateOp(key, prop, relation);
        if (meant !== undefined) {
          throw new CosmoError({
            reason: 'invalid-query',
            message: `cosmo: \`${showPath([...at, key])}\`: ${meant}`,
          });
        }
      }
      return;
    }
    const beside = present.find((key) => key !== 'connect');
    if (beside !== undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(at)
        }\`: \`connect\` re-points the relation, so it stands alone — '${beside}' beside it would be dropped`,
      });
    }
    checkOp('connect', ops.connect, value.connect, [...at, 'connect']);
    return;
  }
  for (const key of present) {
    if (ops[key as keyof typeof ops] !== undefined) continue;
    const near = nearestName(key, Object.keys(ops));
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${showPath(at)}\`: unknown relation op '${key}'${
        near === undefined ? '' : ` (did you mean '${near}'?)`
      } — in ${verb === 'create' ? 'a create' : 'an update'}, ${label} takes ${
        Object.keys(ops).join(', ')
      }${prismaOp(key, ops)}`,
    });
  }
  if (verb === 'create' && relation.kind === 'belongsTo') {
    // The belongsTo half of a create feeds the root's FK columns: exactly
    // one of create / connect.
    if (value.create !== undefined && value.connect !== undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${label} got both \`create\` and \`connect\` — pick one (connect-or-create is \`connect.create\`)`,
      });
    }
    if (present.length === 0) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${label} needs \`create\` or \`connect\``,
      });
    }
  } else if (present.length === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath(at)
      }\`: a nested write needs at least one of ${
        Object.keys(ops).join(', ')
      } — as written it does nothing and reports success`,
    });
  }
  for (const key of present) {
    checkOp(key, ops[key as keyof typeof ops], value[key], [...at, key]);
  }
}

/** One op's value. Prisma's spellings of `connect` and of a to-many `create`
 * are the likely wrong shapes, so those two are named before the generic
 * walk. */
function checkOp(op: string, shape: Shape, value: unknown, at: Path): void {
  if (op === 'connect' && shape.of === 'fields') {
    const many = shape.fields.where.of === 'list';
    const cosmo = many
      ? '`connect: { where: [{ id: 1 }] }`'
      : '`connect: { where: { id: 1 } }`';
    if (Array.isArray(value)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${showPath(at)}\` takes ${
          spell(shape)
        }, got an array — Prisma's \`connect: [{ id: 1 }]\` is ${cosmo} here`,
      });
    }
    if (isPlainObject(value) && value.where === undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${showPath(at)}\` needs \`where\` — it takes ${
          spell(shape)
        }; Prisma's \`connect: { id: 1 }\` is ${cosmo} here`,
      });
    }
    // A to-many connect-or-create pairs `create[i]` with `where[i]`; a
    // create past the last `where` has nothing to fall back from, and the
    // walker would drop it.
    if (
      isPlainObject(value) && Array.isArray(value.where) &&
      Array.isArray(value.create) && value.create.length > value.where.length
    ) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(at)
        }\` has ${value.create.length} \`create\` entries for ${value.where.length} \`where\` — each create is the fallback for the \`where\` at its index`,
      });
    }
  }
  if (
    op === 'create' && shape.of === 'fields' && 'data' in shape.fields &&
    Array.isArray(value)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${showPath(at)}\` takes ${
        spell(shape)
      }, got an array — Prisma's \`create: [ … ]\` is \`create: { data: [ … ] }\` here`,
    });
  }
  checkShape(
    shape,
    value,
    at,
    op === 'set' ? ' of unique filters — `[]` detaches every row —' : '',
  );
}

/** The one list whose entries may be missing: `connect.create`. */
function aligned(at: Path): boolean {
  return at[at.length - 1] === 'create' && at[at.length - 2] === 'connect';
}

function checkShape(
  shape: Shape,
  value: unknown,
  at: Path,
  listHint = '',
): void {
  const path = showPath(at);
  switch (shape.of) {
    case 'create':
    case 'update':
      if (isPlainObject(value)) return;
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: \`${path}\` takes the fields of a ${shape.model} row, got ${
            showValue(value)
          }`,
      });
    case 'unique':
      if (isPlainObject(value)) return;
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: \`${path}\` takes a unique filter on ${shape.model}, got ${
            showValue(value)
          }`,
      });
    case 'where':
      if (isPlainObject(value)) return;
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: \`${path}\` takes a filter — \`{}\` matches every row — got ${
            showValue(value)
          }`,
      });
    case 'boolean':
      if (typeof value === 'boolean') return;
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${path}\` takes a boolean, got ${showValue(value)}`,
      });
    case 'list':
      if (!Array.isArray(value)) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: \`${path}\` takes a list${listHint || ','} got ${
            showValue(value)
          }`,
        });
      }
      value.forEach((item, index) => {
        // A to-many connect's `create` aligns with `where` by index, and an
        // entry may be left out: that `where` then only connects.
        if (item === undefined && aligned(at)) return;
        checkShape(shape.item, item, [...at, index]);
      });
      return;
    case 'fields': {
      if (!isPlainObject(value)) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: \`${path}\` takes ${spell(shape)}, got ${
            showValue(value)
          }`,
        });
      }
      for (const key of shape.required) {
        if (value[key] === undefined) {
          throw new CosmoError({
            reason: 'invalid-query',
            message: `cosmo: \`${path}\` needs \`${key}\` — it takes ${
              spell(shape)
            }`,
          });
        }
      }
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined) continue;
        const field = shape.fields[key];
        if (field === undefined) {
          const near = nearestName(key, Object.keys(shape.fields));
          throw new CosmoError({
            reason: 'invalid-query',
            message: `cosmo: \`${path}\`: unknown key '${key}'${
              near === undefined ? '' : ` (did you mean '${near}'?)`
            } — it takes ${spell(shape)}`,
          });
        }
        checkShape(field, item, [...at, key]);
      }
    }
  }
}
