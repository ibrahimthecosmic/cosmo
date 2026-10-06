// Emitter unit suite (src/cli/emit.ts): the JSDoc renderer for database
// comments. Pins the shapes `deno fmt` leaves untouched (verified against
// dprint): one-line, multi-line with a kept blank line, trimmed whitespace,
// the `*/` escape, and nothing for absent or blank text. And the column line
// a tag stack runs past 80 columns, broken as dprint breaks it (B314).
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import { renderDoc, renderEnumType, wrapPropType } from '../../src/cli/emit.ts';

test('renderDoc: one line, at the root and indented', () => {
  assertEq(
    renderDoc('Registered accounts.'),
    ['/** Registered accounts. */'],
    'root',
  );
  assertEq(
    renderDoc('Login identity.', '  '),
    ['  /** Login identity. */'],
    'indented',
  );
});

test('renderDoc: multi-line keeps inner blank lines, trims the edges', () => {
  assertEq(
    renderDoc('\n\nFirst.  \n\nSecond.\n  indented\n\n', '  '),
    [
      '  /**',
      '   * First.',
      '   *',
      '   * Second.',
      '   *   indented',
      '   */',
    ],
    'multi-line',
  );
});

test('renderDoc: a `*/` inside the text cannot close the block', () => {
  assertEq(
    renderDoc('ends with */ and */ again'),
    ['/** ends with *\\/ and *\\/ again */'],
    'escaped',
  );
});

test('renderDoc: nothing for null, undefined, or blank text', () => {
  assertEq(renderDoc(null), [], 'null');
  assertEq(renderDoc(undefined), [], 'undefined');
  assertEq(renderDoc('  \n\t\n'), [], 'blank');
});

test('renderEnumType: the doc sits above every union shape', () => {
  assertEq(
    renderEnumType('E', [], 'Empty.'),
    '/** Empty. */\nexport type E = never;\n',
    'never',
  );
  assertEq(
    renderEnumType('E', ['a', 'b'], 'Short.'),
    "/** Short. */\nexport type E = 'a' | 'b';\n",
    'one line',
  );
  const long = renderEnumType(
    'E',
    Array.from({ length: 12 }, (_, i) => `member_number_${i}`),
    'Long.',
  );
  assertEq(
    long.startsWith("/** Long. */\nexport type E =\n  | 'member_number_0'\n"),
    true,
    'wrapped',
  );
  assertEq(renderEnumType('E', ['a']), "export type E = 'a';\n", 'no doc');
});

test('wrapPropType: every arg past 80 columns breaks again, as dprint does', () => {
  // Each expected layout is `deno fmt`'s own output for the one-line type.
  assertEq(
    wrapPropType(
      'workspaceId',
      "Tenant<Unique<FKey<Numeric<number>>, 'labelsCosmoRi' | 'labelsWorkspaceIdIdKey' | 'labelsWorkspaceIdNameKey'>>",
    ),
    [
      '  workspaceId: Tenant<',
      '    Unique<',
      '      FKey<Numeric<number>>,',
      "      'labelsCosmoRi' | 'labelsWorkspaceIdIdKey' | 'labelsWorkspaceIdNameKey'",
      '    >',
      '  >;',
    ],
    'a tag stack inside the outer tag',
  );
  assertEq(
    wrapPropType(
      'ab',
      "Tenant<PKey<Unique<FKey<Numeric<number>>, 'aVeryLongUniqueGroupNameNumberOne' | 'aVeryLongUniqueGroupNameNumberTwo' | 'three'>>>",
    ),
    [
      '  ab: Tenant<',
      '    PKey<',
      '      Unique<',
      '        FKey<Numeric<number>>,',
      "        | 'aVeryLongUniqueGroupNameNumberOne'",
      "        | 'aVeryLongUniqueGroupNameNumberTwo'",
      "        | 'three'",
      '      >',
      '    >',
      '  >;',
    ],
    'a union one member a line',
  );
  assertEq(
    wrapPropType(
      'workspaceId',
      "Tenant<Unique<FKey<Numeric<number>>, 'tasksWorkspaceIdNumberKey'>>",
    ),
    [
      '  workspaceId: Tenant<',
      "    Unique<FKey<Numeric<number>>, 'tasksWorkspaceIdNumberKey'>",
      '  >;',
    ],
    'one break is enough',
  );
});
