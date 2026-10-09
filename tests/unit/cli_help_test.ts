// The command line's help (B431): one command's page is that command's
// options, every one it accepts and none it refuses, read from the same
// table the parser judges a command line by — and small, because an agent
// asking about one command pays for every byte of it.
import { test } from '../runtime.ts';
import { assert, assertThrowsMessage } from './util.ts';
import { commandHelp, OVERVIEW } from '../../src/cli/help.ts';
import { INVOCATIONS } from '../../src/cli/main.ts';

/** `cosmo --help`: the commands and what every command takes. */
const OVERVIEW_BYTES = 1500;
/** One command's page; relay's seventeen options are the largest. */
const PAGE_BYTES = 3000;

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** The flags a page lists as options: lines that start with one. */
function listed(page: string): Set<string> {
  return new Set(
    [...page.matchAll(/^ {2}--([a-z-]+)/gm)].map((match) => match[1]),
  );
}

test('cli help: a page lists exactly the options its command accepts (B431)', () => {
  const handedOn = [
    'base',
    'entry',
    'import',
    'schema',
    'split',
    'no-scaffold',
    'metadata',
    'classes',
  ];
  for (const [name, { flags }] of INVOCATIONS) {
    const page = commandHelp(name, flags);
    const handsOff = name === 'migrate' || name === 'migrate reset';
    const expected = new Set([
      ...flags.filter((flag) => !(handsOff && handedOn.includes(flag))),
      'url',
      'config',
    ]);
    const shown = listed(page);
    const missing = [...expected].filter((flag) => !shown.has(flag));
    const extra = [...shown].filter((flag) => !expected.has(flag));
    assert(
      missing.length === 0 && extra.length === 0,
      `${name}: missing ${missing.join(', ')}; extra ${extra.join(', ')}`,
    );
    if (handsOff) {
      for (const flag of handedOn.filter((each) => flags.includes(each))) {
        assert(page.includes(`--${flag}`), `${name}: hand-off --${flag}`);
      }
    }
    assert(page.startsWith(`Usage: cosmo ${name}`), `${name}: usage line`);
    assert(page.includes('Example:\n  cosmo '), `${name}: an example`);
    assert(
      bytes(page) <= PAGE_BYTES,
      `${name}: ${bytes(page)} bytes, over ${PAGE_BYTES}`,
    );
    for (const line of page.split('\n')) {
      assert(line.length <= 80, `${name}: a line over 80 columns: ${line}`);
    }
  }
});

test('cli help: the overview names every command and stays small (B431)', () => {
  for (const name of INVOCATIONS.keys()) {
    const command = name.split(' ')[0];
    assert(OVERVIEW.includes(`\n  ${command} `), `overview lists ${command}`);
  }
  assert(
    OVERVIEW.includes('`cosmo <command> --help`'),
    'says where options are',
  );
  assert(
    bytes(OVERVIEW) <= OVERVIEW_BYTES,
    `overview: ${bytes(OVERVIEW)} bytes, over ${OVERVIEW_BYTES}`,
  );
  for (const line of OVERVIEW.split('\n')) {
    assert(line.length <= 80, `overview: a line over 80 columns: ${line}`);
  }
});

test('cli help: a command or flag without text fails by name', () => {
  assertThrowsMessage(
    () => commandHelp('frobnicate', []),
    "the help has no page for 'frobnicate'",
    'no page',
  );
  assertThrowsMessage(
    () => commandHelp('pull', ['frobnicate']),
    'the help has no text for --frobnicate (pull)',
    'no flag text',
  );
});
