import { readFile } from "node:fs/promises";
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { CALLER_AUTHORIZATION_HEADER_NAME } from "@bb/config/app-surface";
import { isLoopbackHostname } from "@bb/config/loopback";
import { superviseTcpServerSockets } from "@bb/process-utils";
import { runtimeErrorLogFields } from "./error-utils.js";
import type { HostDaemonLogger } from "./logger.js";
import { writeFileAtomically } from "./server-move/fs.js";

const LOOPBACK_HOST = "127.0.0.1";

export interface MachineAuthProxyTarget {
  url: string;
  headers: Record<string, string>;
}

interface StartMachineAuthProxyOptions {
  logger: Pick<HostDaemonLogger, "warn">;
  target: () => MachineAuthProxyTarget;
  port?: number;
}

interface ResolvedProxyTarget {
  url: URL;
  headers: Record<string, string>;
}

function resolveProxyTarget(
  target: MachineAuthProxyTarget,
): ResolvedProxyTarget | null {
  const url = new URL(target.url);
  return url.protocol === "http:" || url.protocol === "https:"
    ? { url, headers: target.headers }
    : null;
}

export interface MachineAuthProxy {
  serverUrl: string;
  close(): Promise<void>;
}

const UPSTREAM_READY_TIMEOUT_MS = 10_000;
const UPSTREAM_READY_ATTEMPTS = 3;

class UpstreamNotReadyError extends Error {
  constructor() {
    super(
      `Upstream connection did not finish connecting within ${UPSTREAM_READY_TIMEOUT_MS} ms`,
    );
    this.name = "UpstreamNotReadyError";
  }
}

export function signedMachineProxyTarget(args: {
  hostKey: string;
  target: MachineAuthProxyTarget;
  sharesServerDataDir: boolean;
}): MachineAuthProxyTarget {
  if (
    Object.keys(args.target.headers).length === 0 &&
    args.sharesServerDataDir &&
    isLoopbackHostname(new URL(args.target.url).hostname)
  ) {
    return args.target;
  }
  return {
    url: args.target.url,
    headers: {
      authorization: `Bearer ${args.hostKey}`,
      ...args.target.headers,
    },
  };
}

const BROWSER_REQUEST_HEADERS = ["origin", "sec-fetch-site"] as const;

const REJECTED_SOCKET_MESSAGES = {
  400: "Bad Request",
  403: "Forbidden",
  405: "Method Not Allowed",
} as const;

type RejectedSocketStatus = keyof typeof REJECTED_SOCKET_MESSAGES;

function isBrowserRequest(headers: IncomingHttpHeaders): boolean {
  return BROWSER_REQUEST_HEADERS.some((name) => headers[name] !== undefined);
}

const LOOPBACK_AUTHORITY_HOSTNAMES = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
]);

function parseHostAuthority(
  host: string,
): { hostname: string; port: string } | null {
  try {
    const url = new URL(`http://${host}`);
    return url.username.length === 0 &&
      url.password.length === 0 &&
      url.pathname === "/" &&
      url.search.length === 0 &&
      url.hash.length === 0
      ? { hostname: url.hostname, port: url.port }
      : null;
  } catch {
    return null;
  }
}

function isProxyLoopbackAuthority(
  host: string | undefined,
  boundPort: number,
): boolean {
  if (host === undefined) {
    return false;
  }
  const parsed = parseHostAuthority(host);
  if (parsed === null) {
    return false;
  }
  const hostPort = parsed.port.length > 0 ? Number(parsed.port) : 80;
  return (
    hostPort === boundPort && LOOPBACK_AUTHORITY_HOSTNAMES.has(parsed.hostname)
  );
}

function isOriginFormTarget(target: string | undefined): target is string {
  return (
    target !== undefined && target.startsWith("/") && !target.startsWith("//")
  );
}

function writeRejectedSocket(
  socket: Duplex,
  status: RejectedSocketStatus,
): void {
  socket.end(
    `HTTP/1.1 ${status} ${REJECTED_SOCKET_MESSAGES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

function rejectedProxyStatus(
  request: IncomingMessage,
  boundPort: number | null,
): Extract<RejectedSocketStatus, 400 | 403> | null {
  if (
    boundPort === null ||
    isBrowserRequest(request.headers) ||
    !isProxyLoopbackAuthority(request.headers.host, boundPort)
  ) {
    return 403;
  }
  if (!isOriginFormTarget(request.url)) {
    return 400;
  }
  return null;
}

const NATIVE_TERMINAL_PATH =
  /^\/api\/v1\/threads\/[^/?]+\/native-terminal(?:[/?]|$)/u;

function forwardedCallerHeaders(
  request: IncomingMessage,
  target: ResolvedProxyTarget,
): IncomingHttpHeaders {
  const { [CALLER_AUTHORIZATION_HEADER_NAME]: _untrusted, ...headers } =
    request.headers;
  return headers.authorization === undefined ||
    target.headers.authorization === undefined ||
    !NATIVE_TERMINAL_PATH.test(request.url ?? "")
    ? headers
    : { ...headers, [CALLER_AUTHORIZATION_HEADER_NAME]: headers.authorization };
}

function openUpstreamRequest(
  request: IncomingMessage,
  target: ResolvedProxyTarget,
): http.ClientRequest {
  const requestFn =
    target.url.protocol === "https:" ? https.request : http.request;
  return requestFn({
    protocol: target.url.protocol,
    hostname: target.url.hostname,
    port: target.url.port,
    method: request.method,
    path: request.url,
    headers: {
      ...forwardedCallerHeaders(request, target),
      host: target.url.host,
      ...target.headers,
    },
  });
}

function whenUpstreamReady(
  upstream: http.ClientRequest,
  target: ResolvedProxyTarget,
  onReady: () => void,
): void {
  upstream.once("socket", (socket) => {
    if (upstream.reusedSocket) {
      onReady();
      return;
    }
    const timer = setTimeout(
      () => upstream.destroy(new UpstreamNotReadyError()),
      UPSTREAM_READY_TIMEOUT_MS,
    );
    upstream.once("close", () => clearTimeout(timer));
    socket.once(
      target.url.protocol === "https:" ? "secureConnect" : "connect",
      () => {
        clearTimeout(timer);
        onReady();
      },
    );
  });
}

function shouldRetryUpstream(error: Error, attempt: number): boolean {
  return (
    error instanceof UpstreamNotReadyError && attempt < UPSTREAM_READY_ATTEMPTS
  );
}

function proxyRequest(args: {
  boundPort: number | null;
  request: IncomingMessage;
  response: ServerResponse;
  target: ResolvedProxyTarget | null;
}): void {
  const rejectedStatus = rejectedProxyStatus(args.request, args.boundPort);
  if (rejectedStatus !== null) {
    args.response.writeHead(rejectedStatus).end();
    return;
  }
  if (args.target === null) {
    args.response.writeHead(502).end();
    return;
  }

  const target = args.target;
  let upstream: http.ClientRequest | null = null;
  args.response.once("close", () => {
    if (!args.response.writableFinished) upstream?.destroy();
  });
  const forward = (attempt: number): void => {
    const current = openUpstreamRequest(args.request, target);
    upstream = current;
    current.once("response", (upstreamResponse) => {
      args.response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        upstreamResponse.headers,
      );
      upstreamResponse.on("error", () => args.response.destroy());
      upstreamResponse.on("close", () => {
        if (!upstreamResponse.complete) args.response.destroy();
      });
      upstreamResponse.pipe(args.response);
    });
    current.on("error", (error) => {
      if (args.response.destroyed) return;
      if (shouldRetryUpstream(error, attempt)) {
        forward(attempt + 1);
        return;
      }
      if (args.response.headersSent) {
        args.response.destroy();
        return;
      }
      args.response
        .writeHead(error instanceof UpstreamNotReadyError ? 504 : 502)
        .end();
    });
    whenUpstreamReady(current, target, () => args.request.pipe(current));
  };
  forward(1);
}

function proxyUpgrade(args: {
  boundPort: number | null;
  clientSocket: Duplex;
  head: Buffer;
  request: IncomingMessage;
  target: ResolvedProxyTarget | null;
}): void {
  const rejectedStatus = rejectedProxyStatus(args.request, args.boundPort);
  if (rejectedStatus !== null) {
    writeRejectedSocket(args.clientSocket, rejectedStatus);
    return;
  }
  if (args.target === null) {
    writeRejectedSocket(args.clientSocket, 400);
    return;
  }

  const target = args.target;
  let upstreamRequest: http.ClientRequest | null = null;
  const forward = (attempt: number): void => {
    const current = openUpstreamRequest(args.request, target);
    upstreamRequest = current;
    current.on("upgrade", (response, upstreamSocket, upstreamHead) => {
      upstreamSocket.on("error", () => upstreamSocket.destroy());
      upstreamSocket.on("close", () => args.clientSocket.destroy());
      args.clientSocket.on("close", () => upstreamSocket.destroy());
      if (args.clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      const statusLine = `HTTP/${response.httpVersion} ${response.statusCode ?? 101} ${response.statusMessage ?? "Switching Protocols"}\r\n`;
      const headerLines = response.rawHeaders
        .reduce<string[]>((lines, value, index) => {
          if (index % 2 === 0)
            lines.push(`${value}: ${response.rawHeaders[index + 1] ?? ""}\r\n`);
          return lines;
        }, [])
        .join("");
      args.clientSocket.write(`${statusLine}${headerLines}\r\n`);
      if (upstreamHead.length > 0) args.clientSocket.write(upstreamHead);
      if (args.head.length > 0) upstreamSocket.write(args.head);
      upstreamSocket.pipe(args.clientSocket).pipe(upstreamSocket);
    });
    current.on("response", () => writeRejectedSocket(args.clientSocket, 400));
    current.on("error", (error) => {
      if (!args.clientSocket.destroyed && shouldRetryUpstream(error, attempt)) {
        forward(attempt + 1);
        return;
      }
      args.clientSocket.destroy();
    });
    whenUpstreamReady(current, target, () => current.end());
  };
  args.clientSocket.on("error", () => args.clientSocket.destroy());
  args.clientSocket.on("close", () => upstreamRequest?.destroy());
  forward(1);
}

export async function startMachineAuthProxy(
  options: StartMachineAuthProxyOptions,
): Promise<MachineAuthProxy> {
  if (resolveProxyTarget(options.target()) === null) {
    throw new Error(
      `Unsupported machine proxy server protocol: ${new URL(options.target().url).protocol}`,
    );
  }
  const sockets = new Set<Socket>();
  let boundPort: number | null = null;
  const server = http.createServer((request, response) =>
    proxyRequest({
      boundPort,
      request,
      response,
      target: resolveProxyTarget(options.target()),
    }),
  );
  superviseTcpServerSockets(server, (error, _socket, context) => {
    options.logger.warn(
      {
        err: error,
        ...context,
      },
      "Machine auth proxy TCP client socket failed",
    );
  });
  server.on("connect", (_request, socket) => writeRejectedSocket(socket, 405));
  server.on("upgrade", (request, socket, head) =>
    proxyUpgrade({
      boundPort,
      clientSocket: socket,
      head,
      request,
      target: resolveProxyTarget(options.target()),
    }),
  );
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port ?? 0, LOOPBACK_HOST);
  });

  const address = server.address() as AddressInfo;
  boundPort = address.port;
  return {
    serverUrl: `http://${LOOPBACK_HOST}:${address.port}`,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}

const MACHINE_AUTH_PROXY_PORT_FILE = "machine-auth-proxy-port";
const SAVED_PORT_BUSY_WAIT_MS = 5_000;
const SAVED_PORT_BUSY_RETRY_MS = 250;
const savedPortSchema = z.coerce.number().int().min(1).max(65_535);

interface StartPersistentMachineAuthProxyOptions extends Omit<
  StartMachineAuthProxyOptions,
  "port"
> {
  dataDir: string;
  busyWaitMs?: number;
}

export async function startPersistentMachineAuthProxy(
  options: StartPersistentMachineAuthProxyOptions,
): Promise<MachineAuthProxy> {
  const portFile = join(options.dataDir, MACHINE_AUTH_PROXY_PORT_FILE);
  const savedPort = await readSavedPort(portFile, options.logger);
  const proxy =
    (savedPort === null
      ? null
      : await startOnSavedPort({ ...options, port: savedPort })) ??
    (await startMachineAuthProxy({
      logger: options.logger,
      target: options.target,
    }));
  const port = Number(new URL(proxy.serverUrl).port);
  if (port !== savedPort) {
    try {
      await writeFileAtomically({
        path: portFile,
        content: `${port}\n`,
        mode: 0o600,
      });
    } catch (error) {
      options.logger.warn(
        { ...runtimeErrorLogFields(error) },
        "Could not save the machine auth proxy port; terminals will lose bb when the daemon restarts",
      );
    }
  }
  return proxy;
}

async function readSavedPort(
  portFile: string,
  logger: StartMachineAuthProxyOptions["logger"],
): Promise<number | null> {
  let raw: string;
  try {
    raw = await readFile(portFile, "utf8");
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      logger.warn(
        { ...runtimeErrorLogFields(error) },
        "Could not read the saved machine auth proxy port",
      );
    }
    return null;
  }
  const parsed = savedPortSchema.safeParse(raw.trim());
  if (parsed.success) return parsed.data;
  logger.warn({}, "Ignoring an invalid saved machine auth proxy port");
  return null;
}

async function startOnSavedPort(
  options: StartPersistentMachineAuthProxyOptions & { port: number },
): Promise<MachineAuthProxy | null> {
  const deadline = Date.now() + (options.busyWaitMs ?? SAVED_PORT_BUSY_WAIT_MS);
  for (;;) {
    try {
      return await startMachineAuthProxy({
        logger: options.logger,
        port: options.port,
        target: options.target,
      });
    } catch (error) {
      const busy = hasErrorCode(error, "EADDRINUSE");
      if (!busy && !hasErrorCode(error, "EACCES")) throw error;
      if (!busy || Date.now() >= deadline) {
        options.logger.warn(
          { ...runtimeErrorLogFields(error), port: options.port },
          "Saved machine auth proxy port is unavailable; terminals from before this restart cannot reach bb",
        );
        return null;
      }
      await delay(SAVED_PORT_BUSY_RETRY_MS);
    }
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
