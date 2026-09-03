// Naming unit suite (src/cli/naming.ts): the scaffold singularizer and the
// collision-aware entry-name map. Pins every rule branch — a wrong guess is a
// one-time stub rename for the user, a changed guess is a diff in every
// consumer's scaffold, so the table is regression-tested rather than clever.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import { entryNames, singularize } from '../../src/cli/naming.ts';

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
