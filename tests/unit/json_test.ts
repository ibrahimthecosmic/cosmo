// The JSON renderer (src/cli/json.ts) behind the artifact's data file and
// the introspection cache (backlog B76/B77). Pins the layout `deno fmt`
// keeps — measured against dprint's JSON formatter, not configured: objects
// one member per line, an array inline while its line (trailing comma
// included) fits in 80 columns, and broken one element per line past that.
// The e2e round trip runs `deno fmt --check` over both files a real pull
// and generate write; this suite holds the edges a fixture may not reach.
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import { renderJson } from '../../src/cli/json.ts';

/** The array whose member line `  "k": ["a…", "b"]` is exactly `width`
 * columns, comma included when `comma`. */
function sized(width: number, comma: boolean): string[] {
  const fixed = `  "k": ["", "b"]${comma ? ',' : ''}`.length;
  return ['a'.repeat(width - fixed), 'b'];
}

test('renderJson: objects one member per line, empties inline', () => {
  assertEq(
    renderJson({ a: 1, b: { c: 'x', d: true, e: null }, f: {}, g: [] }),
    [
      '{',
      '  "a": 1,',
      '  "b": {',
      '    "c": "x",',
      '    "d": true,',
      '    "e": null',
      '  },',
      '  "f": {},',
      '  "g": []',
      '}',
      '',
    ].join('\n'),
    'nested object',
  );
});

test('renderJson: an array stays inline through column 80, comma included', () => {
  for (const comma of [true, false]) {
    // A member after `k` puts the comma on its line.
    const after = comma ? { z: 0 } : {};
    const fits = renderJson({ k: sized(80, comma), ...after }).split('\n')[1];
    assert(fits.length === 80, `the line is 80 columns: ${fits}`);
    assert(fits.startsWith('  "k": ["a'), `80 (comma: ${comma}) is inline`);
    const over = sized(81, comma);
    assertEq(
      renderJson({ k: over, ...after }).split('\n').slice(1, 5),
      ['  "k": [', `    "${over[0]}",`, '    "b"', `  ]${comma ? ',' : ''}`],
      `81 columns (comma: ${comma}) breaks`,
    );
  }
});

test('renderJson: a broken array judges each element on its own line', () => {
  const long = 'x'.repeat(30);
  assertEq(
    renderJson({ pairs: [[long, long], ['id', 'parentId']] }),
    [
      '{',
      '  "pairs": [',
      `    ["${long}", "${long}"],`,
      '    ["id", "parentId"]',
      '  ]',
      '}',
      '',
    ].join('\n'),
    'pairs',
  );
});

test('renderJson: an array holding an object is never inline', () => {
  assertEq(
    renderJson([{ a: 1 }, {}]),
    '[\n  {\n    "a": 1\n  },\n  {}\n]\n',
    'objects',
  );
  assertEq(
    renderJson({ nested: [['x', { a: 1 }]] }),
    [
      '{',
      '  "nested": [',
      '    [',
      '      "x",',
      '      {',
      '        "a": 1',
      '      }',
      '    ]',
      '  ]',
      '}',
      '',
    ].join('\n'),
    'an object two arrays down',
  );
});

test('renderJson: JSON.stringify decides members and spellings', () => {
  // `undefined` members go, as JSON.stringify drops them; strings and keys
  // carry JSON's escapes, not a TypeScript literal's.
  const text = renderJson({
    gone: undefined,
    "it's": 'a "quoted" \\ path\n',
    '': [1.5, -0, false],
  });
  assertEq(
    text,
    '{\n  "it\'s": "a \\"quoted\\" \\\\ path\\n",\n  "": [1.5, 0, false]\n}\n',
    'escapes',
  );
  assertEq(JSON.parse(text), {
    "it's": 'a "quoted" \\ path\n',
    '': [1.5, 0, false],
  }, 'round trip');
  assertEq(renderJson('scalar'), '"scalar"\n', 'a scalar at the root');
});
