// The editor report (B199): what `tsserver` takes to answer a completion
// inside a query right after an edit — what VS Code, or any LSP client of
// tsserver, makes a user wait for on every keystroke. Each edit hands
// tsserver a new program and a fresh checker, so the first completion after
// it pays the enclosing call's inference in full; the same request before
// any edit is answered from the cache and says nothing. `bench:types`
// counts instantiations of a batch `tsc`; this times the editor, which
// re-derives the client's type and resolves the call twice per request.
//
// It gates nothing (milliseconds are the runner's, not the code's): read it
// when a type-layer change could move what an editor pays. The fixture is
// `bench/types.ts`'s schema, importing the built `dist/*.d.ts` as an
// installed app does — importing the sources would make tsserver check
// cosmo's own `.ts` as well — so the run builds `dist/` first. A control
// completion on a plain, non-generic function is the floor.
//
// Run it with `deno task bench:editor` (`--tables=25,200` by default).
import { spawn } from 'node:child_process';
import { emit, type Schema } from './types.ts';

const REPO = new URL('../', import.meta.url).pathname;
const TSSERVER = `${REPO}node_modules/typescript/lib/tsserver.js`;
const TSC = `${REPO}node_modules/typescript/lib/tsc.js`;
const DIST = `${REPO}dist/mod.js`;
/** Edits per position; the report is their median. */
const EDITS = 7;

interface Response {
  body?: { entries?: unknown[] };
}

/** tsserver over its stdio protocol: requests by seq, one response each. */
class TsServer {
  private seq = 0;
  private buffer = '';
  private readonly waiting = new Map<number, (response: Response) => void>();
  private readonly process = spawn('node', [
    '--max-old-space-size=4096',
    TSSERVER,
    '--disableAutomaticTypingAcquisition',
  ], { stdio: ['pipe', 'pipe', 'inherit'] });

  constructor() {
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const head = this.buffer.indexOf('\r\n\r\n');
        if (head < 0) return;
        const length = Number(
          /Content-Length: (\d+)/.exec(this.buffer.slice(0, head))![1],
        );
        const body = new TextEncoder().encode(this.buffer.slice(head + 4));
        if (body.length < length) return;
        const message = JSON.parse(
          new TextDecoder().decode(body.subarray(0, length)),
        );
        this.buffer = new TextDecoder().decode(body.subarray(length));
        if (message.type === 'response') {
          this.waiting.get(message.request_seq)?.(message);
        }
      }
    });
  }

  notify(command: string, args: unknown): void {
    this.process.stdin.write(
      JSON.stringify({
        seq: ++this.seq,
        type: 'request',
        command,
        arguments: args,
      }) +
        '\n',
    );
  }

  async timed(command: string, args: unknown) {
    const seq = ++this.seq;
    const started = performance.now();
    const answered = new Promise<Response>((resolve) =>
      this.waiting.set(seq, resolve)
    );
    this.process.stdin.write(
      JSON.stringify({ seq, type: 'request', command, arguments: args }) +
        '\n',
    );
    const response = await answered;
    return { ms: performance.now() - started, response };
  }

  async close(): Promise<void> {
    const exited = new Promise((resolve) => this.process.on('exit', resolve));
    this.process.stdin.end();
    await exited;
  }
}

/** The completion positions: the `/*@name*\/` markers of the edited file. */
const EDITED = `import { client } from './consumer.ts';

export const where = client.t002.findMany({ where: { /*@where*/ } });
export const select = client.t002.findMany({
  where: { label: 'a' },
  select: { /*@select*/ },
});
export const data = client.t003.update({ where: { id: 1 }, data: { /*@data*/ } });
export const count = client.t004.count({ where: { /*@count*/ } });

declare function plain(query: { where?: { label?: string; score?: number } }): void;
export const control = plain({ where: { /*@control*/ } });
`;

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    strict: true,
    target: 'esnext',
    module: 'nodenext',
    moduleResolution: 'nodenext',
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    types: ['node'],
    typeRoots: [`${REPO}node_modules/@types`],
  },
  include: ['*.ts'],
});

function marker(text: string, name: string) {
  const at = text.indexOf(`/*@${name}*/`);
  const before = text.slice(0, at);
  return {
    line: before.split('\n').length,
    offset: at - before.lastIndexOf('\n'),
  };
}

interface Row {
  position: string;
  cold: number;
  median: number;
  entries: number;
}

async function measure(schema: Schema): Promise<Row[]> {
  const dir = await Deno.makeTempDir({ prefix: 'cosmo-editor-' });
  const server = new TsServer();
  try {
    await emit(dir, schema, 'createClient', DIST);
    await Deno.writeTextFile(`${dir}/tsconfig.json`, TSCONFIG);
    const file = `${dir}/edit.ts`;
    await Deno.writeTextFile(file, EDITED);
    server.notify('open', { file, fileContent: EDITED });
    const rows: Row[] = [];
    for (const position of ['where', 'select', 'data', 'count', 'control']) {
      const at = marker(EDITED, position);
      const cold = await server.timed('completionInfo', { file, ...at });
      const times: number[] = [];
      for (let i = 0; i < EDITS; i++) {
        server.notify('change', {
          file,
          line: at.line,
          offset: at.offset,
          endLine: at.line,
          endOffset: at.offset,
          insertString: ' ',
        });
        times.push((await server.timed('completionInfo', { file, ...at })).ms);
      }
      times.sort((a, b) => a - b);
      rows.push({
        position,
        cold: cold.ms,
        median: times[Math.floor(EDITS / 2)],
        entries: cold.response.body?.entries?.length ?? 0,
      });
    }
    return rows;
  } finally {
    await server.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const arg = (flag: string) =>
  Deno.args.find((a) => a.startsWith(`--${flag}=`))?.split('=')[1];

const build = await new Deno.Command('node', {
  args: [TSC, '-p', `${REPO}tsconfig.build.json`],
  cwd: REPO,
}).output();
if (build.code !== 0) {
  console.error(new TextDecoder().decode(build.stdout));
  throw new Error('cosmo: the dist/ build failed (bench/editor.ts)');
}

console.log('# cosmo editor report\n');
console.log(
  `Generated ${
    new Date().toISOString().slice(0, 10)
  }. tsserver's completion inside a query: cold (the file just opened) and the median of ${EDITS} after an edit — what a keystroke costs. \`control\` is a plain function's argument. Regenerate with \`deno task bench:editor\`.\n`,
);
console.log('| schema | position | cold | after an edit | entries |');
console.log('| --- | --- | ---: | ---: | ---: |');
for (const tables of (arg('tables') ?? '25,200').split(',').map(Number)) {
  for (const row of await measure({ tables, translated: 0 })) {
    console.log(
      `| ${tables} tables + hub | ${row.position} | ${
        row.cold.toFixed(0)
      } ms | ${row.median.toFixed(0)} ms | ${row.entries} |`,
    );
  }
}
