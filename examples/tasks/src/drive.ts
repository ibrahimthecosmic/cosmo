// The fleet driver: what this example is for.
//
// It starts a `cosmo relay` and two instances of the app against it, then runs
// the scenario a single-process smoke test cannot reach — a live query on one
// instance watching writes made on another, a second tenant writing at the same
// time, ten concurrent creates racing for the next task number, six workers
// claiming work, and the relay dying and coming back while a write happens in
// the dark. It asserts as it goes and exits non-zero on the first surprise.
//
//   pnpm run seed && pnpm run drive
//
// With TASKS_FLEET set to a comma-separated list of base URLs it drives an
// already-running fleet instead of starting one (and skips the outage test).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import process from 'node:process';

const RELAY_PORT = 7434;
const RELAY_URL = `ws://127.0.0.1:${RELAY_PORT}/v1/stream`;
const TOKEN = process.env.COSMO_RELAY_TOKEN ?? 'dogfood-secret';
const ADA = { Authorization: 'Bearer ada@example.tasks' };
const GRACE = { Authorization: 'Bearer grace@example.tasks' };
const JSON_HEADERS = { 'content-type': 'application/json' };

const children: ChildProcess[] = [];
const log = (message: string) => console.log(`· ${message}`);

function start(command: string, args: string[], env: Record<string, string>) {
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  children.push(child);
  return child;
}

function stopAll() {
  for (const child of children.splice(0)) child.kill('SIGTERM');
}

async function until<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch {
      // not ready yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// The driver reads its own app's JSON; `Payload` is as much shape as it needs.
// deno-lint-ignore no-explicit-any
type Payload = any;

async function api(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Payload }> {
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    body: text === '' ? null : JSON.parse(text),
  };
}

/** An SSE consumer that records every event, the way a browser-facing service
 * would hand the stream to its own clients. */
function listen(base: string, path: string, headers: Record<string, string>) {
  const events: { event: string; data: Payload }[] = [];
  const controller = new AbortController();
  const done = (async () => {
    const response = await fetch(`${base}${path}`, {
      headers,
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event = /^event: (.+)$/m.exec(frame);
        const data = /^data: (.+)$/m.exec(frame);
        if (event !== null && data !== null) {
          events.push({ event: event[1], data: JSON.parse(data[1]) });
        }
      }
    }
  })().catch(() => {});
  return {
    events,
    close: () => controller.abort(),
    done,
    /** Resolve once `events.length` passes `from`, and return what arrived. */
    next: (from: number, what: string) =>
      until(
        what,
        () =>
          Promise.resolve(
            events.length > from ? events.slice(from) : undefined,
          ),
      ),
  };
}

// ── The fleet ───────────────────────────────────────────────────────────────

const preset = process.env.TASKS_FLEET;
let bases: string[];
let relay: ChildProcess | undefined;

if (preset !== undefined) {
  bases = preset.split(',');
  log(`driving the fleet at ${bases.join(' ')}`);
} else {
  const url = process.env.DATABASE_URL;
  if (url === undefined) throw new Error('DATABASE_URL is not set');
  relay = start('node', ['node_modules/cosmo/dist/cli/main.js', 'relay'], {
    COSMO_RELAY_TOKEN: TOKEN,
  });
  await until('the relay', async () => {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    return response.ok ? true : undefined;
  });
  log('relay up');

  bases = ['http://127.0.0.1:8082', 'http://127.0.0.1:8083'];
  for (const [index, base] of bases.entries()) {
    start('node', ['src/server.ts'], {
      PORT: String(8082 + index),
      COSMO_RELAY_URL: RELAY_URL,
      COSMO_RELAY_TOKEN: TOKEN,
    });
    await until(`instance ${base}`, async () => {
      const { status } = await api(base, '/healthz');
      return status === 200 ? true : undefined;
    });
  }
  log(`two instances up in relay mode (${bases.join(' ')})`);
}

const [A, B] = bases;

try {
  // ── 1. The tenant boundary ────────────────────────────────────────────────
  {
    const mine = await api(A, '/w/acme/board', { headers: ADA });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.slug, 'acme');
    const theirs = await api(A, '/w/globex/board', { headers: ADA });
    assert.equal(theirs.status, 403, 'ada is not a member of globex');
    const anonymous = await api(A, '/w/acme/board');
    assert.equal(anonymous.status, 401);
    log('tenancy: a non-member gets 403, an anonymous request 401');
  }

  // ── 2. A live query on A sees a write made on B ───────────────────────────
  const board = listen(A, '/w/acme/live', ADA);
  await board.next(0, 'the first board frame');
  {
    const mark = board.events.length;
    const created = await api(B, '/w/acme/tasks', {
      method: 'POST',
      headers: { ...ADA, ...JSON_HEADERS },
      body: JSON.stringify({ title: 'written on the other instance' }),
    });
    assert.equal(created.status, 200);
    const arrived = await board.next(mark, 'the cross-instance delta');
    const delta = arrived.find((e) => e.event === 'delta');
    assert.ok(delta, 'a delta event arrived');
    assert.ok(
      delta.data.added.includes(created.body.number),
      `delta names task ${created.body.number}`,
    );
    log(`live: a write on ${B} reached a subscriber on ${A}`);
  }

  // ── 3. Another tenant's writes cost this subscriber nothing ──────────────
  {
    const mark = board.events.length;
    const other = await api(B, '/w/globex/tasks', {
      method: 'POST',
      headers: { ...GRACE, ...JSON_HEADERS },
      body: JSON.stringify({ title: 'other tenant' }),
    });
    assert.equal(other.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(
      board.events.length,
      mark,
      'a write in another workspace must not wake this subscription',
    );
    log('tenancy: a write in the other workspace produced no emission here');
  }

  // ── 4. Ten concurrent creates race for the next task number ──────────────
  {
    const created = await Promise.all(
      Array.from(
        { length: 10 },
        (_, i) =>
          api(bases[i % bases.length], '/w/acme/tasks', {
            method: 'POST',
            headers: { ...ADA, ...JSON_HEADERS },
            body: JSON.stringify({ title: `race ${i}` }),
          }),
      ),
    );
    const numbers = created.map((r) => r.body.number);
    assert.equal(
      new Set(numbers).size,
      numbers.length,
      'every number distinct',
    );
    log(
      `concurrency: 10 creates across ${bases.length} instances → 10 distinct numbers`,
    );
  }

  // ── 5. Six workers claim work without stepping on each other ─────────────
  {
    const claims = await Promise.all(
      Array.from(
        { length: 6 },
        (_, i) =>
          api(bases[i % bases.length], '/w/acme/claim', {
            method: 'POST',
            headers: i % 2 === 0 ? ADA : GRACE,
          }),
      ),
    );
    const claimed = claims.filter((c) => c.status === 200).map((c) =>
      c.body.id
    );
    assert.equal(
      new Set(claimed).size,
      claimed.length,
      'no task claimed twice',
    );
    assert.ok(claimed.length >= 1);
    log(
      `concurrency: ${claimed.length} claims → ${
        new Set(claimed).size
      } distinct tasks (skipLocked)`,
    );
  }

  // ── 6. Optimistic concurrency ────────────────────────────────────────────
  {
    const [task] =
      (await api(A, '/w/acme/tasks?pageSize=1', { headers: ADA })).body;
    const patch = (title: string) =>
      api(A, `/w/acme/tasks/${task.number}`, {
        method: 'PATCH',
        headers: { ...ADA, ...JSON_HEADERS },
        body: JSON.stringify({ version: task.version, title }),
      });
    assert.equal((await patch('first writer')).status, 200);
    const second = await patch('second writer');
    assert.equal(second.status, 409, 'the stale version loses');
    assert.equal(second.body.retry, true);
    log('versions: the second writer of a stale version gets 409');
  }

  // ── 7. A comment lands in its own workspace, and only there ─────────────
  {
    const acme = (await api(A, '/w/acme/board', { headers: ADA })).body;
    const posted = await api(A, '/w/acme/tasks/1/comments', {
      method: 'POST',
      headers: { ...ADA, ...JSON_HEADERS },
      body: JSON.stringify({ body: 'looked at it' }),
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.workspaceId, acme.id, 'stamped by the scope');
    // Acme has 20-odd tasks by now and Globex 13: number 20 exists only in
    // Acme, and Globex's scope does not find it.
    const elsewhere = await api(A, '/w/globex/tasks/20/comments', {
      method: 'POST',
      headers: { ...GRACE, ...JSON_HEADERS },
      body: JSON.stringify({ body: 'wrong workspace' }),
    });
    assert.equal(
      elsewhere.status,
      404,
      'another workspace’s task is not found',
    );
    log(
      'tenancy: a comment is stamped with its workspace; a foreign number 404s',
    );
  }

  // ── 8. The relay dies with a write in the dark, and comes back ───────────
  if (relay !== undefined) {
    const mark = board.events.length;
    relay.kill('SIGTERM');
    const errored = await board.next(mark, 'the outage error');
    assert.ok(
      errored.some((e) =>
        e.event === 'error' && /relay connection lost/.test(e.data.message)
      ),
      'the subscriber is told the stream is gone',
    );
    const dark = await api(B, '/w/acme/tasks', {
      method: 'POST',
      headers: { ...ADA, ...JSON_HEADERS },
      body: JSON.stringify({ title: 'written during the outage' }),
    });
    assert.equal(dark.status, 200, 'writes do not depend on the relay');

    const after = board.events.length;
    relay = start('node', ['node_modules/cosmo/dist/cli/main.js', 'relay'], {
      COSMO_RELAY_TOKEN: TOKEN,
    });
    const resumed = await until('the catch-up delta', () => {
      const seen = board.events.slice(after)
        .find((e) =>
          e.event === 'delta' && e.data.added.includes(dark.body.number)
        );
      return Promise.resolve(seen ?? undefined);
    }, 60_000);
    assert.ok(resumed);
    log(`outage: the write made while the relay was down arrived on resume`);
  }

  board.close();

  // ── 9. What it cost ──────────────────────────────────────────────────────
  const metrics = (await api(A, '/metrics')).body;
  const relayMetrics = relay === undefined ? null : await (await fetch(
    `http://127.0.0.1:${RELAY_PORT}/metrics`,
    { headers: { Authorization: `Bearer ${TOKEN}` } },
  )).json();
  console.log('\n─── what it cost ───');
  console.log(
    'instance A  live:',
    JSON.stringify({
      subscriptions: metrics.live.subscriptions,
      transactions: metrics.live.transactions,
      marks: metrics.live.marks,
      refreshes: metrics.live.refreshes,
      suppressed: metrics.live.suppressed,
      marksIn: metrics.live.relay.marksIn,
      marked: metrics.live.relay.marked,
    }),
  );
  console.log(
    'instance A  read cache:',
    JSON.stringify({
      hits: metrics.readCache.hits,
      misses: metrics.readCache.misses,
      entries: metrics.readCache.entries,
      bytes: metrics.readCache.bytes,
    }),
  );
  if (relayMetrics !== null) {
    console.log(
      'relay:',
      JSON.stringify({
        transactions: relayMetrics.transactions,
        frames: relayMetrics.frames,
        bytesOut: relayMetrics.bytesOut,
        connections: relayMetrics.connections,
        matching: relayMetrics.matching,
      }),
    );
  }
  console.log('\nall assertions passed');
} finally {
  stopAll();
}

process.exit(0);
