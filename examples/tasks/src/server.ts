// A multi-tenant task tracker on cosmo. One process is one instance of the
// app; `src/fleet.ts` runs several against one relay, which is the shape that
// makes live queries expensive and the relay worth having.
//
//   DATABASE_URL=… node src/server.ts            # direct replication slot
//   DATABASE_URL=… COSMO_RELAY_URL=ws://…/v1/stream node src/server.ts
import { createServer } from 'node:http';
import process from 'node:process';
import { client, mode, validators } from './client.ts';
import { HttpError, json, readJson, statusFor } from './http.ts';
import type { Ctx } from './http.ts';
import { type Session, workspaceScope } from './tenancy.ts';

const port = Number(process.env.PORT ?? 8080);

// ── Sessions ────────────────────────────────────────────────────────────────
// `Authorization: Bearer <email>` stands in for real auth. What matters here is
// that the tenant boundary is resolved once per request and every query below
// is scoped by it — cosmo has no session context to lean on.

async function authorize(ctx: Ctx, slug: string): Promise<Session> {
  const header = ctx.req.headers.authorization ?? '';
  const email = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (email === '') throw new HttpError(401, 'missing bearer token');

  // `workspace` and `membership` are cached models: this pair of reads is one
  // statement each on a cold client and none at all on a warm one, until a
  // write to either table invalidates them (specs/read-cache.md).
  const [user, workspace] = await Promise.all([
    client.user.findOne({ where: { email } }),
    client.workspace.findOne({ where: { slug } }),
  ]);
  if (user === null) throw new HttpError(401, 'unknown user');
  if (workspace === null) throw new HttpError(404, 'no such workspace');

  const membership = await client.membership.findOne({
    where: { workspaceId: workspace.id, userId: user.id },
  });
  if (membership === null) throw new HttpError(403, 'not a member');

  return {
    userId: user.id,
    email: user.email,
    workspaceId: workspace.id,
    workspaceSlug: workspace.slug,
    role: membership.role,
    scope: workspaceScope(workspace.id),
  };
}

// ── The board ───────────────────────────────────────────────────────────────

/** Shape A: rooted at the tenant row. Nothing in this query can reach another
 * workspace's rows, because the join is the scope. */
async function board(session: Session) {
  const now = new Date();
  return await client.workspace.findOne({
    where: { id: session.workspaceId },
    include: {
      Labels: { orderBy: { name: 'asc' } },
      Tasks: {
        where: { status: { neq: 'done' } },
        // An object, and its key order is the sort order — there is no array
        // form (docs/from-prisma.md "Ordering"). A nested read pages by
        // `page`/`pageSize`; cursors are top-level only.
        orderBy: { priority: 'asc', number: 'asc' },
        pageSize: 100,
        select: {
          id: true,
          number: true,
          title: true,
          status: true,
          priority: true,
          dueAt: true,
          overdue: { args: { asOf: now } },
          version: true,
          Assignee: { select: { id: true, name: true } },
          LabelsViaTaskLabels: { select: { name: true, color: true } },
          _count: { select: { Comments: true } },
        },
      },
    },
  });
}

/** Shape B: rooted at the tenant's rows, which is what paging, aggregates and
 * live queries need. Every call site carries `scoped(...)`. */
async function tasks(session: Session, url: URL) {
  const status = url.searchParams.get('status');
  const page = Number(url.searchParams.get('page') ?? 1);
  const pageSize = Number(url.searchParams.get('pageSize') ?? 20);
  return await client.task.findMany({
    where: session.scope.task({
      ...(status === null ? {} : { status: status as 'todo' }),
    }),
    orderBy: { number: 'asc' },
    page,
    pageSize,
  });
}

async function stats(session: Session) {
  const [byStatus, totals] = await Promise.all([
    client.task.groupBy({
      by: ['status'],
      where: session.scope.task(),
      _count: true,
      _avg: { priority: true },
      orderBy: { status: 'asc' },
    }),
    client.task.aggregate({
      where: session.scope.task(),
      _count: true,
      _max: { updatedAt: true },
    }),
  ]);
  return { byStatus, totals };
}

// ── Writes ──────────────────────────────────────────────────────────────────

async function createTask(session: Session, body: unknown) {
  const input = body as Record<string, unknown>;
  // Everything the metadata already knows, checked before the statement runs
  // (specs/validators.md). The tenant column and the per-workspace number are
  // the app's to supply, so they are added after the payload is parsed.
  const parsed = validators.task.create.safeParse({
    title: input.title,
    body: input.body ?? undefined,
    status: input.status ?? undefined,
    priority: input.priority ?? undefined,
    dueAt: input.dueAt === undefined
      ? undefined
      : new Date(String(input.dueAt)),
    workspaceId: session.workspaceId,
    number: 0,
  });
  if (!parsed.ok) {
    throw new HttpError(
      422,
      parsed.issues.map((i) => i.message).join('; '),
    );
  }

  // The per-workspace number is a read-then-write, so it needs a transaction
  // and a lock: two concurrent creates must not pick the same number. The lock
  // is taken on the workspace row, which is also what serializes them.
  return await client.$transaction(async (tx) => {
    await tx.workspace.findOne({
      where: { id: session.workspaceId },
      lock: 'update',
    });
    const last = await tx.task.aggregate({
      where: session.scope.task(),
      withDeleted: true,
      _max: { number: true },
    });
    return await tx.task.create({
      data: { ...parsed.value, number: (last._max.number ?? 0) + 1 },
    });
  });
}

async function updateTask(session: Session, number: number, body: unknown) {
  const input = body as { version?: number; [key: string]: unknown };
  if (typeof input.version !== 'number') {
    throw new HttpError(428, 'version is required — send the one you read');
  }
  const found = await client.task.findOne({
    where: session.scope.task({ number }),
    select: { id: true },
  });
  if (found === null) throw new HttpError(404, 'no such task');

  // `ifVersion` is the optimistic lock: a stale version is a
  // VersionConflictError, which the error mapper turns into a 409
  // (specs/timestamps-versions.md).
  return await client.task.update({
    where: { id: found.id },
    ifVersion: input.version,
    data: {
      ...(input.title === undefined ? {} : { title: String(input.title) }),
      ...(input.status === undefined ? {} : { status: input.status as 'todo' }),
      ...(input.priority === undefined
        ? {}
        : { priority: Number(input.priority) }),
    },
  });
}

/** Claim the highest-priority unclaimed task: the classic "pick up work"
 * operation, and the reason `lock` exists. `skipLocked` means two workers
 * racing take two different tasks instead of one waiting for the other. */
async function claimTask(session: Session) {
  return await client.$transaction(async (tx) => {
    const [next] = await tx.task.findMany({
      where: session.scope.task({
        assigneeId: { isNull: true },
        status: { neq: 'done' },
      }),
      orderBy: { priority: 'asc', number: 'asc' },
      // `take`/`skip` belong to cursor mode; the offset form spells one row
      // as `pageSize` (specs/pagination.md).
      pageSize: 1,
      lock: { mode: 'update', skipLocked: true },
    });
    if (next === undefined) throw new HttpError(404, 'nothing to claim');
    return await tx.task.update({
      where: { id: next.id },
      data: { assigneeId: session.userId, status: 'doing' },
    });
  });
}

async function deleteTask(session: Session, number: number) {
  const found = await client.task.findOne({
    where: session.scope.task({ number }),
    select: { id: true },
  });
  if (found === null) throw new HttpError(404, 'no such task');
  return await client.task.delete({ where: { id: found.id } });
}

async function comment(session: Session, number: number, body: unknown) {
  const input = body as { body?: unknown };
  const found = await client.task.findOne({
    where: session.scope.task({ number }),
    select: { id: true },
  });
  if (found === null) throw new HttpError(404, 'no such task');
  return await client.comment.create({
    data: {
      taskId: found.id,
      authorId: session.userId,
      body: String(input.body ?? ''),
    },
  });
}

// ── The live board (SSE) ────────────────────────────────────────────────────

function live(ctx: Ctx, session: Session): void {
  ctx.res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const send = (event: string, data: unknown) => {
    ctx.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const sub = client.task.findMany({
    where: session.scope.task({ status: { neq: 'done' } }),
    orderBy: { priority: 'asc', number: 'asc' },
    pageSize: 50,
    select: {
      id: true,
      number: true,
      title: true,
      status: true,
      priority: true,
      assigneeId: true,
      version: true,
    },
    subscribe: true,
  });

  sub.on('data', ({ data, count }, settled) => {
    send('board', { rows: data.length, count, settled });
  });
  // Deltas are what an SSE consumer actually wants: the rows that changed, not
  // the page again. Retained only while a listener is attached
  // (specs/subscriptions.md "Delta emissions").
  sub.on('delta', ({ added, changed, removed }, settled) => {
    send('delta', {
      added: added.map((t) => t.number),
      changed: changed.map((t) => ({ number: t.number, status: t.status })),
      removed: removed.map((k) => k.id),
      settled,
    });
  });
  sub.on('error', (error) => send('error', { message: String(error) }));

  const keepalive = setInterval(() => ctx.res.write(': ping\n\n'), 15_000);
  const stop = () => {
    clearInterval(keepalive);
    sub.destroy();
  };
  ctx.req.on('close', stop);
  ctx.req.on('error', stop);
}

// ── Export (streaming read) ─────────────────────────────────────────────────

async function exportTasks(ctx: Ctx, session: Session): Promise<void> {
  ctx.res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  // A cursor, not a buffer: the whole workspace can be larger than the heap
  // (specs/streaming-reads.md).
  const stream = client.task.findMany({
    where: session.scope.task(),
    withDeleted: true,
    orderBy: { number: 'asc' },
    stream: true,
  });
  for await (const task of stream) {
    ctx.res.write(`${JSON.stringify(task)}\n`);
  }
  ctx.res.end();
}

// ── Routing ─────────────────────────────────────────────────────────────────

const ROUTES: [string, RegExp, (ctx: Ctx) => Promise<unknown> | unknown][] = [
  ['GET', /^\/healthz$/, () => ({ ok: true, mode, pid: process.pid })],
  ['GET', /^\/metrics$/, () => client.$metrics()],
  [
    'GET',
    /^\/w\/([^/]+)\/board$/,
    async (ctx) => await board(await authorize(ctx, ctx.params[0])),
  ],
  [
    'GET',
    /^\/w\/([^/]+)\/tasks$/,
    async (ctx) => await tasks(await authorize(ctx, ctx.params[0]), ctx.url),
  ],
  [
    'GET',
    /^\/w\/([^/]+)\/stats$/,
    async (ctx) => await stats(await authorize(ctx, ctx.params[0])),
  ],
  [
    'POST',
    /^\/w\/([^/]+)\/tasks$/,
    async (ctx) =>
      await createTask(
        await authorize(ctx, ctx.params[0]),
        await readJson(ctx.req),
      ),
  ],
  ['PATCH', /^\/w\/([^/]+)\/tasks\/(\d+)$/, async (ctx) =>
    await updateTask(
      await authorize(ctx, ctx.params[0]),
      Number(ctx.params[1]),
      await readJson(ctx.req),
    )],
  [
    'POST',
    /^\/w\/([^/]+)\/claim$/,
    async (ctx) => await claimTask(await authorize(ctx, ctx.params[0])),
  ],
  [
    'DELETE',
    /^\/w\/([^/]+)\/tasks\/(\d+)$/,
    async (ctx) =>
      await deleteTask(
        await authorize(ctx, ctx.params[0]),
        Number(ctx.params[1]),
      ),
  ],
  [
    'POST',
    /^\/w\/([^/]+)\/tasks\/(\d+)\/comments$/,
    async (ctx) =>
      await comment(
        await authorize(ctx, ctx.params[0]),
        Number(ctx.params[1]),
        await readJson(ctx.req),
      ),
  ],
];

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x'}`);

  // The two streaming endpoints own their response, so they are matched before
  // the JSON routes.
  const streaming = /^\/w\/([^/]+)\/(live|export)$/.exec(url.pathname);
  if (streaming !== null && req.method === 'GET') {
    const ctx: Ctx = { req, res, url, params: { 0: streaming[1] } };
    authorize(ctx, streaming[1])
      .then((session) =>
        streaming[2] === 'live' ? live(ctx, session) : exportTasks(ctx, session)
      )
      .catch((error) => {
        const { status, body } = statusFor(error);
        json(res, status, body);
      });
    return;
  }

  for (const [method, pattern, handler] of ROUTES) {
    const match = pattern.exec(url.pathname);
    if (match === null || req.method !== method) continue;
    const ctx: Ctx = {
      req,
      res,
      url,
      params: Object.fromEntries(
        match.slice(1).map((value, index) => [String(index), value]),
      ),
    };
    Promise.resolve(handler(ctx))
      .then((body) => json(res, 200, body ?? null))
      .catch((error) => {
        const { status, body } = statusFor(error);
        json(res, status, body);
      });
    return;
  }
  json(res, 404, { error: 'no such route' });
});

server.listen(port, () => {
  console.log(`tasks: listening on ${port} (${mode}, pid ${process.pid})`);
});

const shutdown = async () => {
  server.close();
  await client.$disconnect();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
