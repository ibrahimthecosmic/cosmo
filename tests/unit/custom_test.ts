// Class-statics helpers (specs/class-statics.md acceptance, unit half):
// customFrom's key collection and merge order, the duplicate and
// missing-key errors, what a bare class or an undefined slot contributes,
// and defineCustom's identity. No Postgres.
import { test } from '../runtime.ts';
import type { Models } from '../models.ts';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import { customFrom, defineCustom } from '../../src/client/custom.ts';
import { CosmoError } from '../../src/client/errors.ts';

const define = defineCustom<Models>();
const userBlock = define('user', {
  resolvers: {
    totalFBFriends: { resolve: (rows) => rows.map((row) => row.id) },
    mutualFriends: { resolve: (rows, args) => rows.map(() => args.withUserId) },
  },
});
const placeBlock = define('place', {
  expressions: {
    distance: { sql: (sql) => sql`0` },
    nameLength: { sql: (sql) => sql`char_length(name)` },
  },
});

class UserShape {
  static readonly cosmoModel = 'user' as const;
  declare id: number;
}
class PlaceShape {
  static readonly cosmoModel = 'place' as const;
}
class User extends UserShape {
  static cosmo = userBlock;
}
class Place extends PlaceShape {
  static cosmo = placeBlock;
}

function throwsCosmo(run: () => unknown, fragment: string, label: string) {
  assertThrowsMessage(run, fragment, label);
  try {
    run();
  } catch (error) {
    assert(error instanceof CosmoError, `${label}: not a CosmoError`);
  }
}

test('defineCustom is the identity', () => {
  const block = {
    resolvers: {
      totalFBFriends: {
        resolve: (rows: { id: number }[]) => rows.map(() => 1),
      },
      mutualFriends: { resolve: (rows: { id: number }[]) => rows.map(() => 2) },
    },
  };
  assert(define('user', block) === block, 'the block is returned as-is');
});

test('customFrom collects each class under its cosmoModel', () => {
  const config = customFrom(User, Place);
  assertEq(Object.keys(config), ['user', 'place'], 'keys');
  assert(config.user === userBlock, 'user slice is the class static');
  assert(config.place === placeBlock, 'place slice is the class static');
});

test('customFrom: subclasses inherit; a redeclared static wins', () => {
  class Admin extends User {}
  assert(customFrom(Admin).user === userBlock, 'inherited static');
  const other = define('user', {
    resolvers: {
      totalFBFriends: { resolve: (rows) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows) => rows.map(() => 0) },
    },
  });
  class Override extends User {
    static override cosmo = other;
  }
  assert(customFrom(Override).user === other, 'overriding static');
});

test('customFrom: bare classes and undefined slots contribute nothing', () => {
  assertEq(customFrom(UserShape, PlaceShape), {}, 'shape classes');
  class Neither {}
  assertEq(customFrom(Neither as never), {}, 'a class with neither static');
  class Unset extends UserShape {
    static cosmo = undefined;
  }
  assertEq(customFrom(Unset), {}, 'cosmo explicitly undefined');
  assertEq(
    Object.keys(customFrom({ user: userBlock, place: undefined })),
    ['user'],
    'undefined object slot',
  );
});

test('customFrom: objects and statics objects mix, in source order', () => {
  assertEq(
    Object.keys(customFrom(User, { place: placeBlock })),
    ['user', 'place'],
    'class then object',
  );
  assertEq(
    Object.keys(customFrom({ place: placeBlock }, User)),
    ['place', 'user'],
    'object then class',
  );
  // A hand-written statics object (not a class) is read like a class.
  const statics = { cosmoModel: 'user', cosmo: userBlock } as const;
  const config = customFrom(statics, Place);
  assertEq(Object.keys(config), ['user', 'place'], 'statics object keys');
  assert(config.user === userBlock, 'statics object slice');
});

test('customFrom: two sources for one model is an error', () => {
  throwsCosmo(
    () => customFrom(User, Place, User),
    "model 'user' is configured by more than one source (class User repeats",
    'class twice',
  );
  class Admin extends User {}
  throwsCosmo(
    () => customFrom(User, Admin),
    "model 'user' is configured by more than one source (class Admin",
    'two subclasses of one shape',
  );
  throwsCosmo(
    () => customFrom(User, { user: userBlock }),
    "model 'user' is configured by more than one source (an object source",
    'class then object',
  );
  throwsCosmo(
    () => customFrom({ user: userBlock }, User),
    "model 'user' is configured by more than one source (class User",
    'object then class',
  );
});

test('customFrom: a cosmo block without cosmoModel is an error', () => {
  class Rogue {
    static cosmo = userBlock;
  }
  throwsCosmo(
    () => customFrom(Rogue as never),
    "class Rogue has a 'cosmo' block but no 'cosmoModel' static",
    'named class',
  );
  const anonymous = class {
    static cosmo = userBlock;
  };
  Object.defineProperty(anonymous, 'name', { value: '' });
  throwsCosmo(
    () => customFrom(anonymous as never),
    "an anonymous class has a 'cosmo' block",
    'anonymous class',
  );
  throwsCosmo(
    () => customFrom({ cosmo: userBlock } as never),
    "a statics object has a 'cosmo' block",
    'statics object',
  );
  throwsCosmo(
    () => customFrom({ cosmoModel: 1, cosmo: userBlock } as never),
    "a statics object has a 'cosmo' block",
    'non-string cosmoModel',
  );
});
