// The relay's listener (specs/relay.md "Runtime notes"): plain HTTP plus
// WebSocket upgrades, on `Deno.serve` + `Deno.upgradeWebSocket` under Deno
// and `node:http` + the `ws` package under Node. Both hand the core
// (src/relay/mod.ts) the same request shape and the same socket shape; the
// core decides every response and owns every accepted socket.
//
// Coverage-ignore policy as in env.ts: the gate runs under Deno, so the Node
// listener is exercised by the same e2e suite on Node (`pnpm test`) and by
// the tsc build, never by `deno coverage`.
import type {
  HttpRequest,
  RelaySocket,
  Route,
  SocketHandlers,
} from '../relay/mod.ts';
import { clearInterval, setInterval } from './timers.ts';

export interface ServeOptions {
  hostname: string;
  /** 0 picks a free port; the listener reports the one bound. */
  port: number;
  route(request: HttpRequest): Route;
  accept(socket: RelaySocket): SocketHandlers;
  /** How often an app socket is pinged (B197); one that has not answered
   * the previous ping by the next is dropped, which frees its backlog and
   * its watches. A link that stopped delivering without closing would
   * otherwise hold both until TCP gives up (default 30000). */
  pingMs?: number;
}

/** `ServeOptions.pingMs`'s default. */
export const PING_MS = 30_000;

export interface Listener {
  hostname: string;
  port: number;
  /** Stop accepting, drop every connection, resolve when the port is free. */
  close(): Promise<void>;
}

function headersOf(route: Extract<Route, { kind: 'response' }>) {
  return { 'content-type': route.contentType ?? 'application/json' };
}

function protocolsOf(header: string | null | undefined): string[] {
  if (header === null || header === undefined) return [];
  return header.split(',').map((entry) => entry.trim()).filter((entry) =>
    entry.length > 0
  );
}

// ---------------------- Deno ----------------------

interface DenoWebSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly bufferedAmount: number;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

interface DenoHost {
  Deno?: {
    serve(
      options: {
        hostname: string;
        port: number;
        onListen(address: { hostname: string; port: number }): void;
      },
      handler: (request: Request) => Response,
    ): {
      addr: { hostname: string; port: number };
      shutdown(): Promise<void>;
    };
    upgradeWebSocket(
      request: Request,
      options: { protocol: string; idleTimeout?: number },
    ): { socket: DenoWebSocket; response: Response };
  };
}

const host = globalThis as DenoHost;

function requestOf(
  method: string,
  url: string,
  header: (name: string) => string | null | undefined,
): HttpRequest {
  return {
    method,
    path: new URL(url, 'http://relay').pathname,
    authorization: header('authorization') ?? null,
    accept: header('accept') ?? null,
    protocols: protocolsOf(header('sec-websocket-protocol')),
    upgrade: (header('upgrade') ?? '').toLowerCase() === 'websocket',
  };
}

function wire(
  handlers: SocketHandlers,
  onText: (fn: (text: string) => void) => void,
  onClose: (fn: () => void) => void,
): void {
  onText((text) => handlers.message(text));
  onClose(() => handlers.closed());
}

function serveDeno(
  deno: NonNullable<DenoHost['Deno']>,
  options: ServeOptions,
): Promise<Listener> {
  return new Promise((resolve, reject) => {
    let server: ReturnType<typeof deno.serve>;
    try {
      server = deno.serve(
        {
          hostname: options.hostname,
          port: options.port,
          // Fires synchronously inside serve(): `server` is not assigned
          // yet, so the address comes from the argument and shutdown reads
          // the variable lazily.
          onListen: (address) => {
            resolve({
              hostname: address.hostname,
              port: address.port,
              close: () => server.shutdown(),
            });
          },
        },
        (request) => {
          const route = options.route(
            requestOf(
              request.method,
              request.url,
              (name) => request.headers.get(name),
            ),
          );
          if (route.kind === 'response') {
            return new Response(route.body, {
              status: route.status,
              headers: headersOf(route),
            });
          }
          // Deno pings an idle socket and closes one that does not answer
          // within `idleTimeout` seconds — the same check the Node path
          // runs by hand.
          const { socket, response } = deno.upgradeWebSocket(request, {
            protocol: route.protocol,
            idleTimeout: Math.max(
              1,
              Math.round((options.pingMs ?? PING_MS) / 1000),
            ),
          });
          const handlers = options.accept({
            send: (text) => socket.send(text),
            close: (code, reason) => socket.close(code, reason),
            get bufferedAmount() {
              return socket.bufferedAmount;
            },
          });
          wire(
            handlers,
            (fn) => {
              socket.onmessage = (event) => {
                if (typeof event.data === 'string') fn(event.data);
                else socket.close(1003, 'text frames only');
              };
            },
            (fn) => {
              socket.onclose = fn;
              socket.onerror = () => {}; // the close follows
            },
          );
          return response;
        },
      );
    } catch (error) {
      reject(error);
    }
  });
}

// ---------------------- Node ----------------------

// deno-coverage-ignore-start -- Node-only listener; the coverage gate runs
// under Deno, `pnpm test` runs the same relay suite over this one
async function serveNode(options: ServeOptions): Promise<Listener> {
  const { createServer, STATUS_CODES } = await import('node:http');
  const { WebSocketServer } = await import('ws');
  let selected = '';
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: () => selected,
  });
  const server = createServer((request, response) => {
    const route = options.route(
      requestOf(
        request.method ?? 'GET',
        request.url ?? '/',
        (name) => {
          const value = request.headers[name];
          return Array.isArray(value) ? value.join(', ') : value;
        },
      ),
    );
    // A non-upgrade request never routes to an upgrade.
    const answer = route as Extract<Route, { kind: 'response' }>;
    response.writeHead(answer.status, headersOf(answer));
    response.end(answer.body);
  });
  server.on('upgrade', (request, socket, head) => {
    const route = options.route(
      requestOf(
        request.method ?? 'GET',
        request.url ?? '/',
        (name) => {
          const value = request.headers[name];
          return Array.isArray(value) ? value.join(', ') : value;
        },
      ),
    );
    if (route.kind === 'response') {
      socket.write(
        `HTTP/1.1 ${route.status} ${STATUS_CODES[route.status] ?? ''}\r\n` +
          `Content-Type: ${route.contentType ?? 'application/json'}\r\n` +
          `Content-Length: ${Buffer.byteLength(route.body)}\r\n` +
          `Connection: close\r\n\r\n${route.body}`,
      );
      socket.destroy();
      return;
    }
    selected = route.protocol;
    wss.handleUpgrade(request, socket, head, (ws) => {
      // Ping each interval; no pong since the last one is a dead link.
      let answered = true;
      ws.on('pong', () => answered = true);
      const pinger = setInterval(() => {
        if (!answered) {
          ws.terminate();
          return;
        }
        answered = false;
        ws.ping();
      }, options.pingMs ?? PING_MS);
      ws.on('close', () => clearInterval(pinger));
      const handlers = options.accept({
        send: (text) => ws.send(text),
        close: (code, reason) => ws.close(code, reason),
        get bufferedAmount() {
          return ws.bufferedAmount;
        },
      });
      wire(
        handlers,
        (fn) => {
          ws.on('message', (data, isBinary) => {
            if (isBinary) ws.close(1003, 'text frames only');
            else fn(data.toString());
          });
        },
        (fn) => {
          ws.on('close', fn);
          ws.on('error', () => {}); // the close follows
        },
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.hostname, () => resolve());
  });
  const address = server.address() as { address: string; port: number };
  return {
    hostname: address.address,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
// deno-coverage-ignore-stop

/** Listen on `hostname:port`; rejects when the address cannot be bound. */
export function serve(options: ServeOptions): Promise<Listener> {
  // deno-coverage-ignore-start -- Node-only path; the coverage gate runs under Deno
  if (!host.Deno) return serveNode(options);
  // deno-coverage-ignore-stop
  return serveDeno(host.Deno, options);
}
