// The test-runner shim: one `test` / `t.step` API over `Deno.test` (the Deno
// run keeps its op/resource sanitizers and `deno coverage`) and `node:test`
// (the Node run: `pnpm test`). Everything else the suite needs from a runtime
// — files, env, cwd, child processes — comes from `node:` builtins, which both
// runtimes provide, so this is the only file in `tests/` that knows which
// runtime it is on.
import process from 'node:process';
import { spawn } from 'node:child_process';

export interface TestContext {
  step(name: string, fn: TestFn): Promise<void>;
}
export type TestFn = (t: TestContext) => void | Promise<void>;

interface DenoStep {
  step(
    name: string,
    fn: (t: DenoStep) => void | Promise<void>,
  ): Promise<boolean>;
}
interface NodeStep {
  test(name: string, fn: (t: NodeStep) => void | Promise<void>): Promise<void>;
}
type Host = {
  Deno?: {
    test(name: string, fn: (t: DenoStep) => void | Promise<void>): void;
    execPath(): string;
  };
  Bun?: unknown;
};

const host = globalThis as Host;
export const isDeno = host.Deno !== undefined;
/** Bun, i.e. JavaScriptCore rather than V8. Only two unit tests care —
 * an engine-worded error message and a timing ratio — and both say why. */
export const isJsc = host.Bun !== undefined;

function denoContext(t: DenoStep): TestContext {
  return {
    async step(name, fn) {
      await t.step(name, (inner) => fn(denoContext(inner)));
    },
  };
}

function nodeContext(t: NodeStep): TestContext {
  return {
    step: (name, fn) => t.test(name, (inner) => fn(nodeContext(inner))),
  };
}

const nodeTest = isDeno
  ? undefined
  : (await import('node:test')).test as unknown as (
    name: string,
    fn: (t: NodeStep) => void | Promise<void>,
  ) => Promise<void>;

/** Register a top-level test. Sub-steps come from `t.step`. */
export function test(name: string, fn: TestFn): void {
  if (host.Deno) {
    host.Deno.test(name, (t) => fn(denoContext(t)));
  } else {
    void nodeTest!(name, (t) => fn(nodeContext(t)));
  }
}

/** The `deno` executable to shell out to: the running one on Deno, `deno`
 * from PATH on Node (emitted-code checks use `deno check` / `deno fmt`). */
export function denoExecutable(): string {
  return host.Deno ? host.Deno.execPath() : 'deno';
}

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command to completion with captured output (NO_COLOR set). */
export function spawnCapture(
  command: string,
  args: string[],
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}
