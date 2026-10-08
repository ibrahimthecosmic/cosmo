// What a cancel leaves behind on the connection it used (driver fork
// v3.8.16). B379: an abort's CancelRequest lands late — after the statement
// it was for finished and the pool handed the connection on — and cancelled
// the next borrower's statement. B380: a COMMIT that fails at its start
// leaves the session in its transaction, aborted; the connection must close
// (the server rolls back) rather than stay reserved for good (callback,
// batch) or go back to the pool to fail every later BEGIN with 25P02
// (manual).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, QueryCancelledError } from '../../src/mod.ts';
import {
  assert,
  faultProxy,
  generateFixtureArtifacts,
  portOf,
  readFixtureSql,
  readSeedSql,
  throughProxy,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const CUSTOM: Loose = {
  user: {
    resolvers: {
      totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
    },
  },
  place: {
    expressions: {
      distance: { sql: (s: Loose) => s`0` },
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

/** A seeded xorshift: the abort timings are the same every run. */
function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

/** A simple Query message: what the proxy sends instead of a COMMIT. */
function simpleQuery(text: string): Uint8Array {
  const body = new TextEncoder().encode(`${text}\0`);
  const message = new Uint8Array(5 + body.length);
  message[0] = 0x51; // Q
  new DataView(message.buffer).setInt32(1, body.length + 4);
  message.set(body, 5);
  return message;
}

const COMMIT = new TextEncoder().encode('commit\0');

function includes(chunk: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= chunk.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (chunk[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/** `run` settled within `ms`, or a rejection saying it hung. */
function within<T>(run: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    run,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} hung`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

test('a cancel leaves its connection clean (B379, B380)', async (t) => {
  await withDatabase(
    'cancel_reuse',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);

      await t.step(
        'an abort never cancels the next caller on its connection (B379)',
        async () => {
          // Worker loops on a pool of 2, half the ops aborted shortly after
          // dispatch, half transactions with no signal at all. Before fork
          // v3.8.16 every mode failed 1–9 innocent transactions per
          // thousand with 57014.
          const sql = postgres(url, { max: 2, onnotice: () => {} });
          const client: Loose = createClient({
            connection: sql,
            metadata,
            custom: CUSTOM,
          });
          const random = prng(379);
          const innocent: string[] = [];
          let next = 0;
          let innocents = 0;
          const N = 3000;
          const guilty = async (i: number, mode: number) => {
            const controller = new AbortController();
            const signal = controller.signal;
            const abortIn = (ms: number) =>
              setTimeout(() => controller.abort(), ms);
            try {
              if (mode === 0) {
                const read = client.user.findMany({ signal })
                  .then((rows: unknown) => rows);
                abortIn(random() * 2);
                await read;
              } else if (mode === 1) {
                const write = client.label.create({
                  data: { name: `b379-w${i}` },
                  signal,
                }).then((row: unknown) => row);
                abortIn(random() * 2);
                await write;
              } else {
                await client.$transaction(async (tx: Loose) => {
                  await tx.label.create({ data: { name: `b379-t${i}` } });
                  abortIn(random() * 4);
                  await tx.user.count();
                }, { signal });
              }
            } catch {
              // Aborted: the op's own business.
            }
          };
          const worker = async () => {
            while (next < N) {
              const i = next++;
              if (random() < 0.5) {
                await guilty(i, Math.floor(random() * 3));
                continue;
              }
              try {
                await client.$transaction(async (tx: Loose) => {
                  await tx.user.count();
                  await tx.label.count();
                });
                innocents++;
              } catch (error) {
                innocent.push(String((error as Error).message).slice(0, 160));
              }
            }
          };
          await Promise.all(Array.from({ length: 4 }, worker));
          assert(innocents > N / 3, `innocent ops ran: ${innocents}`);
          assertSame(
            innocent.length,
            0,
            `innocent transactions failed: ${innocent.slice(0, 3).join(' | ')}`,
          );
          await within(sql.end({ timeout: 5 }), 10_000, 'end()');
        },
      );

      await t.step(
        'a COMMIT cancelled at its start closes its connection (B380)',
        async () => {
          const admin = postgres(url, { max: 1, onnotice: () => {} });
          const proxy = await faultProxy(portOf(url), new URL(url).hostname);
          try {
            const forms: Record<string, (client: Loose) => Promise<unknown>> = {
              callback: (client) =>
                client.$transaction((tx: Loose) =>
                  tx.label.create({ data: { name: 'b380-callback' } })
                ),
              batch: (client) =>
                client.$transaction([
                  client.label.create({ data: { name: 'b380-batch' } }),
                ]),
              manual: async (client) => {
                const tx = await client.$transaction();
                await tx.label.create({ data: { name: 'b380-manual' } });
                await tx.$commit();
              },
            };
            for (const [form, run] of Object.entries(forms)) {
              // A fresh pool of one per form: its first COMMIT is a Parse
              // that carries the text the proxy looks for.
              const sql = postgres(throughProxy(url, proxy.port), {
                max: 1,
                onnotice: () => {},
              });
              const client: Loose = createClient({
                connection: sql,
                metadata,
                custom: CUSTOM,
              });
              // The COMMIT is swapped on the wire for a statement that
              // cancels itself: 57014, and the server's session left in its
              // transaction, aborted — what a cancel landing at COMMIT's
              // start does.
              proxy.rewrite = (chunk) => {
                if (!includes(chunk, COMMIT)) return chunk;
                proxy.rewrite = undefined;
                return simpleQuery(
                  'select pg_cancel_backend(pg_backend_pid())',
                );
              };
              let caught: unknown;
              try {
                await within(run(client), 5_000, `${form}: the transaction`);
              } catch (error) {
                caught = error;
              }
              assert(
                caught instanceof QueryCancelledError,
                `${form}: ${caught}`,
              );
              assert(
                (caught as Error).message.includes(
                  'nothing in the transaction was committed',
                ),
                `${form}: ${(caught as Error).message}`,
              );
              // The pool of one serves again: the connection closed and a
              // fresh one opened, not one stranded or in an aborted
              // transaction.
              for (let i = 0; i < 5; i++) {
                await within(
                  client.$transaction((tx: Loose) => tx.label.count()),
                  5_000,
                  `${form}: transaction ${i} after`,
                );
                const tx = await within(
                  client.$transaction(),
                  5_000,
                  `${form}: manual transaction ${i} after`,
                ) as Loose;
                await tx.label.count();
                await tx.$commit();
              }
              const [{ n }] = await admin`
                select count(*)::int as n from labels
                where name = ${`b380-${form}`}`;
              assertSame(n, 0, `${form}: nothing was committed`);
              await within(sql.end({ timeout: 5 }), 10_000, `${form}: end()`);
            }
          } finally {
            await proxy.close();
            await admin.end();
          }
        },
      );

      rmSync(dir, { recursive: true, force: true });
    },
  );
});
