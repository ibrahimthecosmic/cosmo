// The text a user reads (backlog B174, B175): what the checker says about a
// mistake, and what an editor shows on hover. `type-tests.ts` pins which
// shapes are accepted and rejected, but `@ts-expect-error` cannot pin a
// message, and nothing pinned hover output at all. The fixture is checked
// through the compiler API, the way an editor's language service reads it.
import { test } from '../runtime.ts';
import ts from 'typescript';
import { assert, assertEq } from './util.ts';

const FIXTURE = new URL('../type-text/fixture.ts', import.meta.url).pathname;

function check() {
  const program = ts.createProgram([FIXTURE], {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
  });
  const source = program.getSourceFile(FIXTURE)!;
  const checker = program.getTypeChecker();
  // Each `// ERROR <name>` comment names the diagnostics on the line below.
  const lines = source.text.split('\n');
  const errors = new Map<string, string[]>();
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    assert(diagnostic.file === source, 'only the fixture fails');
    const { line } = source.getLineAndCharacterOfPosition(diagnostic.start!);
    const name = /\/\/ ERROR (\w+)/.exec(lines[line - 1])?.[1];
    assert(name !== undefined, `an unexpected error on line ${line + 1}`);
    errors.set(name!, [
      ...errors.get(name!) ?? [],
      ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    ]);
  }
  // Hover: the type of each `HOVER_` constant, printed as quick info does.
  const hovers = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      if (name.startsWith('HOVER_')) {
        hovers.set(
          name.slice(6),
          checker.typeToString(
            checker.getTypeAtLocation(node.name),
            undefined,
            ts.TypeFormatFlags.NoTruncation,
          ),
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { errors, hovers };
}

test('type text: every refusal says why, and a result hovers as its columns', () => {
  const { errors, hovers } = check();
  const said = (name: string, text: string) => {
    const messages = errors.get(name) ?? [];
    assert(
      messages.some((message) => message.includes(text)),
      `${name} says "${text}", got: ${messages.join(' | ') || 'no error'}`,
    );
  };
  said('update_not_unique', 'not in this unique where');
  said('if_version_no_column', 'ifVersion needs a Version column');
  said('with_deleted_no_column', 'need a DeletedAt (soft-delete) column');
  said('custom_in_data', 'not writable: a Custom column');
  said('generated_in_data', 'not writable: Postgres computes this column');
  said('number_column_string', 'RefEqOperand<"$ref"');
  said('cursor_maybe_undefined', 'take needs a cursor; offset pages are page');
  said('cursor_spread', 'take needs a cursor; offset pages are page');
  for (const [name, messages] of errors) {
    for (const message of messages) {
      assert(
        !message.includes("to type 'undefined'"),
        `${name} names no reason: ${message}`,
      );
      assert(!message.includes('$outer?:'), `${name} spells a reference out`);
    }
  }
  assertEq(errors.size, 8, 'every mistake, and only those, is an error');

  for (const [name, text] of hovers) {
    for (const machinery of ['UnwrapModel', 'ScalarPart', 'IncludeResult']) {
      assert(!text.includes(machinery), `${name} hovers as ${text}`);
    }
  }
  assert(hovers.get('findMany')!.startsWith('{ id: number;'), 'a row');
  assert(
    /Articles: \{ id: number;/.test(hovers.get('include')!),
    `an included relation is a row too: ${hovers.get('include')}`,
  );
  assert(!/email/.test(hovers.get('omit')!), 'an omitted column is gone');
});
