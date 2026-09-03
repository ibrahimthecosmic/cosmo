// The raw-interpolation gate (specs/statement-cache.md proof obligation 1,
// "shape-completeness"): every `${…}` inside a sql tagged template in the
// compiler modules must be a fragment, an identifier, a `param`/`constant`/
// `langParam` binding (typed `never`), or a `sql.array` shape path. A raw
// value interpolation would embed a query value into a cached statement as
// a constant. Checked with the TypeScript type checker, not a regex, so a
// value hiding behind a variable is caught too.
import { test } from '../runtime.ts';
import ts from 'typescript';
import { assert } from './util.ts';

const MODULES = ['context', 'where', 'compile', 'agg', 'mutate', 'payload'];

const ALLOWED = [
  /^never$/,
  /^Fragment$/,
  /^PendingQuery</,
  /^Helper</,
  /^ArrayParameter</,
];

function isSqlTag(tag: ts.Expression): boolean {
  return tag.getText().endsWith('sql');
}

test('gate: compiler templates interpolate only fragments, identifiers and bound params', () => {
  const files = MODULES.map((name) =>
    new URL(`../../src/client/${name}.ts`, import.meta.url).pathname
  );
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const violations: string[] = [];
  let sites = 0;
  for (const path of files) {
    const source = program.getSourceFile(path)!;
    const visit = (node: ts.Node): void => {
      if (
        ts.isTaggedTemplateExpression(node) && isSqlTag(node.tag) &&
        ts.isTemplateExpression(node.template)
      ) {
        for (const span of node.template.templateSpans) {
          sites++;
          const type = checker.getTypeAtLocation(span.expression);
          const text = checker.typeToString(type);
          // A union of fragment spellings (`Fragment | PendingQuery<Row[]>`)
          // is a fragment; anything else in the union is a raw value.
          const members = type.isUnion() ? type.types : [type];
          const ok = members.every((member) =>
            ALLOWED.some((pattern) =>
              pattern.test(checker.typeToString(member))
            )
          );
          if (!ok) {
            const { line } = source.getLineAndCharacterOfPosition(
              span.expression.getStart(),
            );
            violations.push(
              `${path.split('/').pop()}:${
                line + 1
              }: \${${span.expression.getText()}} is ${text}`,
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert(
    sites > 300,
    `expected the compiler corpus (300+ interpolation sites), saw ${sites}`,
  );
  assert(
    violations.length === 0,
    `raw value interpolations in compiler templates:\n  ${
      violations.join('\n  ')
    }`,
  );
});
