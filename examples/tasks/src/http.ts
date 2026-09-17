// The small amount of HTTP plumbing this example needs. No framework: cosmo is
// the dependency under test and a router would only add noise.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CheckViolationError,
  CosmoError,
  ForeignKeyError,
  LockTimeoutError,
  NotFoundError,
  QueryCancelledError,
  UniqueViolationError,
  ValidationError,
  VersionConflictError,
} from 'cosmo';

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
}

export class HttpError extends Error {
  readonly status: number;
  // A parameter property (`constructor(readonly status: number)`) is not
  // erasable syntax, and this file is type-stripped by Node — the same rule
  // cosmo's own source follows. `erasableSyntaxOnly` in tsconfig.json makes
  // that a compile error here instead of a crash at start.
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(
    body,
    (_key, value) => typeof value === 'bigint' ? value.toString() : value,
  );
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body is not JSON');
  }
}

/** cosmo's typed errors are the whole error-mapping layer this app needs: every
 * branch below is a class, not a string match on a Postgres message
 * (specs/errors.md). */
export function statusFor(error: unknown): { status: number; body: unknown } {
  if (error instanceof HttpError) {
    return { status: error.status, body: { error: error.message } };
  }
  if (error instanceof ValidationError) {
    return {
      status: 422,
      body: {
        error: 'invalid payload',
        issues: error.issues.map((i) => ({
          path: i.path,
          code: i.code,
          message: i.message,
        })),
      },
    };
  }
  if (error instanceof VersionConflictError) {
    return {
      status: 409,
      body: { error: 'the task changed since you read it', retry: true },
    };
  }
  if (error instanceof NotFoundError) {
    return { status: 404, body: { error: error.message } };
  }
  if (error instanceof UniqueViolationError) {
    return {
      status: 409,
      body: { error: 'already exists', on: error.columns },
    };
  }
  if (error instanceof ForeignKeyError) {
    return { status: 409, body: { error: 'referenced row is missing' } };
  }
  if (error instanceof CheckViolationError) {
    return { status: 422, body: { error: 'violates a database rule' } };
  }
  if (error instanceof LockTimeoutError) {
    return { status: 423, body: { error: 'row is busy', retry: true } };
  }
  if (error instanceof QueryCancelledError) {
    return { status: 499, body: { error: 'cancelled' } };
  }
  if (error instanceof CosmoError) {
    return { status: 500, body: { error: error.message } };
  }
  return { status: 500, body: { error: String(error) } };
}
