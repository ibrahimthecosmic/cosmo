// Naming unit suite (src/cli/naming.ts): the scaffold singularizer and the
// collision-aware entry-name map. Pins every rule branch — a wrong guess is a
// one-time stub rename for the user, a changed guess is a diff in every
// consumer's scaffold, so the table is regression-tested rather than clever.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import {
  classFieldName,
  entryNames,
  propertyName,
  singularize,
  stringLiteral,
  typeName,
} from '../../src/cli/naming.ts';

test('singularize: rule table', () => {
  const cases: [string, string][] = [
    // plain `s`, last word only, casing restored
    ['Users', 'User'],
    ['PageViews', 'PageView'],
    ['ArticleLabels', 'ArticleLabel'],
    ['views', 'view'],
    ['APIKEYS', 'APIKEY'],
    ['Post', 'Post'],
    ['I18n', 'I18n'],
    ['', ''],
    // irregulars and pass-throughs
    ['People', 'Person'],
    ['SalesPeople', 'SalesPerson'],
    ['Indices', 'Index'],
    ['News', 'News'],
    ['Series', 'Series'],
    ['Media', 'Media'],
    ['Address', 'Address'],
    ['Status', 'Status'],
    ['Analysis', 'Analysis'],
    // suffix rules
    ['Categories', 'Category'],
    ['Movies', 'Movie'],
    ['Keys', 'Key'],
    ['Quizzes', 'Quiz'],
    ['Addresses', 'Address'],
    ['Boxes', 'Box'],
    ['Branches', 'Branch'],
    ['Wishes', 'Wish'],
    ['Statuses', 'Status'],
    ['Buses', 'Bus'],
    ['Houses', 'House'],
    ['Excuses', 'Excuse'],
    ['Shelves', 'Shelf'],
    ['Valves', 'Valve'],
    ['Leaves', 'Leaf'],
    ['Thieves', 'Thief'],
    ['Loaves', 'Loaf'],
    ['Knives', 'Knife'],
    ['Wives', 'Wife'],
    ['Archives', 'Archive'],
    ['Waves', 'Wave'],
    ['Uses', 'Use'],
  ];
  for (const [plural, singular] of cases) {
    assertEq(singularize(plural), singular, `singularize(${plural})`);
  }
});

test('entryNames: singular unless it collides', () => {
  const names = entryNames([
    'Users',
    'Post',
    'Posts',
    'People',
    'Persons',
    'News',
    'ArticlesI18n',
  ]);
  assertEq(Object.fromEntries(names), {
    Users: 'User',
    // `Posts` → `Post` is another model's literal name: keep `Posts`.
    Post: 'Post',
    Posts: 'Posts',
    // two models share a singular: both keep their literal names.
    People: 'People',
    Persons: 'Persons',
    News: 'News',
    ArticlesI18n: 'ArticlesI18n',
  }, 'entry names');
});

test('propertyName: bare when TypeScript would take it, quoted when not', () => {
  const cases: [string, string][] = [
    ['firstName', 'firstName'],
    ['_private', '_private'],
    ['$dollar', '$dollar'],
    ['select', 'select'],
    ['toString', 'toString'],
    ['a1', 'a1'],
    // Postgres identifiers TypeScript will not take bare.
    ['2faEnabled', "'2faEnabled'"],
    ['order#', "'order#'"],
    ['we"ird', "'we\"ird'"],
    // a column named `"_"` camelCases to nothing; `''` is a legal key.
    ['', "''"],
    // the quote style is fmt's preferSingle: a `'` alone takes doubles
    ["it's", '"it\'s"'],
    ['back\\slash', "'back\\\\slash'"],
    ['line\nbreak', "'line\\u000abreak'"],
  ];
  for (const [name, expected] of cases) {
    assertEq(propertyName(name), expected, `propertyName(${name})`);
  }
});

test('stringLiteral: database text reads back exactly (B152)', () => {
  const cases: [string, string][] = [
    ['plain', "'plain'"],
    // a trailing `\` used to escape the closing quote
    ['trail\\', "'trail\\\\'"],
    // `\s` used to read as `s`, `\t` as a TAB
    ['back\\slash', "'back\\\\slash'"],
    ['tab\\there', "'tab\\\\there'"],
    // line terminators and control characters
    ['multi\nline', "'multi\\u000aline'"],
    ['cr\rlf', "'cr\\u000dlf'"],
    ['ls\u2028ps\u2029', "'ls\\u2028ps\\u2029'"],
    ['nul\u0000del\u007f', "'nul\\u0000del\\u007f'"],
    // fmt's quote choice: the one needing fewer escapes, single on a tie
    ["q't", '"q\'t"'],
    ['q"t', "'q\"t'"],
    [`a'b"c`, "'a\\'b\"c'"],
    [`a''b"c`, '"a\'\'b\\"c"'],
    ["\\'", '"\\\\\'"'],
    ['${x}`t', "'${x}`t'"],
  ];
  for (const [text, expected] of cases) {
    const literal = stringLiteral(text);
    assertEq(literal, expected, `stringLiteral(${JSON.stringify(text)})`);
    assertEq(
      new Function(`return ${literal}`)(),
      text,
      `${literal} evaluates back`,
    );
  }
});

test('classFieldName: `constructor` is the one name a class refuses', () => {
  assertEq(classFieldName('toString'), 'toString', 'an ordinary member');
  assertEq(classFieldName('2faEnabled'), "'2faEnabled'", 'quoted as usual');
  // `declare constructor: string` and `declare 'constructor': string` are
  // both syntax errors; the computed form is accepted (probed).
  assertEq(classFieldName('constructor'), "['constructor']", 'computed');
});

test('typeName: sanitized, because a type name cannot be quoted', () => {
  const cases: [string, string][] = [
    ['Users', 'Users'],
    ['_Private', '_Private'],
    ['2023Archive', '_2023Archive'],
    ['We"ird', 'We_ird'],
    ['Order#', 'Order_'],
    ['', '_'],
  ];
  for (const [name, expected] of cases) {
    assertEq(typeName(name), expected, `typeName(${name})`);
  }
});

test('entryNames: a name the scaffold imports is dodged', () => {
  // The entry file imports `ModelEntry` (and `View` / `MaterializedView`
  // when a view is pulled); an interface of the same name conflicts with
  // the import in the file's own scope (backlog B51).
  const names = entryNames(
    ['ModelEntry', 'Views', '_2023Archive'],
    new Set(['MaterializedView', 'ModelEntry', 'View']),
  );
  assertEq(Object.fromEntries(names), {
    ModelEntry: 'ModelEntry_',
    Views: 'View_',
    // sanitized model names survive singularization
    _2023Archive: '_2023Archive',
  }, 'reserved entry names');
});
