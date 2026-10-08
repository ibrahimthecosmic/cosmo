// specs/metadata.md "Format version" (B226): the artifact records the format
// it is in and the cosmo that wrote it, and every reader — createClient,
// createValidators, the CLI's artifact loader — refuses a format outside the
// range it reads, by name, instead of reading an older artifact without the
// facts a fix added or dropping the members a newer one carries.
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '../runtime.ts';
import { assert, assertThrowsMessage, METADATA } from './util.ts';
import {
  ARTIFACT_FORMAT,
  artifactFormatProblem,
  buildSchema,
  OLDEST_ARTIFACT_FORMAT,
} from '../../src/client/schema.ts';
import { createValidators } from '../../src/client/validate.ts';
import { loadMetadata } from '../../src/cli/metadata.ts';
import { VERSION } from '../../src/version.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

/** The range as the messages say it: `format 3`, or `format 2–3` while the
 * floor trails the format. */
const READS = `format ${
  [...new Set([OLDEST_ARTIFACT_FORMAT, ARTIFACT_FORMAT])].join('–')
}`;

const at = (version: unknown, generatedBy?: string) =>
  ({ ...METADATA, version, generatedBy }) as unknown as CosmoMetadata;

test('artifact format: the version constant is the package version', () => {
  const pkg = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  assert(
    VERSION === pkg.version,
    `src/version.ts says ${VERSION}, package.json ${pkg.version} — bump both`,
  );
  // Between releases it is the next `-dev` prerelease (B363): an artifact
  // from a commit must not call itself the release before it.
  assert(
    /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(VERSION),
    `src/version.ts says ${VERSION}: a release (1.2.3) or a prerelease (1.3.0-dev)`,
  );
});

test('install lines name the newest release (B390)', () => {
  // `package.json` is `-dev` between releases; the newest release is the
  // first dated heading in the changelog.
  const root = new URL('../../', import.meta.url);
  const changelog = readFileSync(new URL('CHANGELOG.md', root), 'utf8');
  const newest = /^## (v\d+\.\d+\.\d+) — /m.exec(changelog)?.[1];
  assert(newest !== undefined, 'a released version in CHANGELOG.md');
  const pages = [
    'README.md',
    ...readdirSync(new URL('docs/', root))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `docs/${name}`),
  ];
  let lines = 0;
  for (const page of pages) {
    const text = readFileSync(new URL(page, root), 'utf8');
    for (
      const [, tag] of text.matchAll(/ibrahimthecosmic\/cosmo#(v[\w.-]+)/g)
    ) {
      lines++;
      // The getting-started guide installed v0.14.0 two releases on.
      assert(
        tag === newest,
        `${page} installs cosmo ${tag}; the newest release is ${newest}`,
      );
    }
  }
  assert(lines >= 2, `the README's and the guide's install lines: ${lines}`);
});

test('artifact format: the range this cosmo reads', async (t) => {
  await t.step('its own format reads', () => {
    assert(artifactFormatProblem(METADATA) === undefined, 'current format');
    assert(
      OLDEST_ARTIFACT_FORMAT <= ARTIFACT_FORMAT,
      'the floor is at or below the format written',
    );
  });

  await t.step('an older format names its writer and the fix', () => {
    const older = OLDEST_ARTIFACT_FORMAT - 1;
    assertThrowsMessage(
      () => buildSchema(at(older, '0.13.0'), {}),
      `cosmo: unsupported metadata version ${older}: the artifact was written by cosmo 0.13.0, and cosmo ${VERSION} reads ${READS} — re-run \`cosmo generate\``,
      'older, with a writer',
    );
    // Format 1 recorded no writer.
    assertThrowsMessage(
      () => buildSchema(at(1), {}),
      'written by a cosmo older than 0.15',
      'older, no writer',
    );
  });

  await t.step('a newer format is refused, not read in part', () => {
    const newer = ARTIFACT_FORMAT + 1;
    assertThrowsMessage(
      () => buildSchema(at(newer, '9.0.0'), {}),
      `unsupported metadata version ${newer}: the artifact was written by cosmo 9.0.0, newer than this one (cosmo ${VERSION} reads ${READS}) — run the cosmo version that generated it`,
      'newer',
    );
    assertThrowsMessage(
      () => createValidators(at(newer, '9.0.0')),
      `unsupported metadata version ${newer}`,
      'validators, newer',
    );
  });

  await t.step('something that is not a format', () => {
    for (const version of [undefined, '2', 2.5, null]) {
      assertThrowsMessage(
        () => buildSchema(at(version), {}),
        `unsupported metadata version ${
          JSON.stringify(version)
        } — this is not an artifact \`cosmo generate\` wrote`,
        String(version),
      );
    }
    assertThrowsMessage(
      () => buildSchema(undefined as unknown as CosmoMetadata, {}),
      'unsupported metadata version undefined',
      'no artifact',
    );
  });

  await t.step('the current format names its writer', () => {
    const { generatedBy: _, ...anonymous } = METADATA;
    assertThrowsMessage(
      () => buildSchema(anonymous as CosmoMetadata, {}),
      'the artifact has no generatedBy',
      'missing',
    );
    assertThrowsMessage(
      () => buildSchema(at(ARTIFACT_FORMAT, ''), {}),
      'the artifact.generatedBy',
      'empty',
    );
  });
});

test('artifact format: the CLI loader refuses it the same way', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cosmo-format-'));
  try {
    const path = join(dir, 'old.metadata.ts');
    writeFileSync(
      path,
      'export const metadata = { version: 1, models: {}, enums: {} };\n',
    );
    let message = '';
    try {
      await loadMetadata(path, 'subscription-setup');
    } catch (error) {
      message = (error as Error).message;
    }
    assert(
      message.startsWith(
        `cosmo subscription-setup: ${path}: unsupported metadata version 1: the artifact was written by a cosmo older than 0.15`,
      ),
      message,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});
