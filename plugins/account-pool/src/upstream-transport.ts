import { lookup as dnsLookup } from "node:dns";
import { Socket, type LookupFunction } from "node:net";
import {
  buildConnector,
  Client,
  EnvHttpProxyAgent,
  errors,
  Pool,
} from "undici";

export const CONNECT_TIMEOUT_MS = 9_000;
export const CONNECT_SURFACE_LIMIT_MS = 10_000;
export const CONNECT_MAX_ADDRESSES = 4;
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2_400;

function withConnectDeadline(
  connect: buildConnector.connector,
): buildConnector.connector {
  return (options, callback) => {
    let settled = false;
    let socket: unknown;
    const timer = setTimeout(() => {
      settled = true;
      const error = new errors.ConnectTimeoutError();
      if (socket instanceof Socket) socket.destroy(error);
      callback(error, null);
    }, CONNECT_TIMEOUT_MS);
    timer.unref();
    try {
      socket = connect(options, (...result) => {
        clearTimeout(timer);
        if (settled) {
          result[1]?.destroy();
          return;
        }
        settled = true;
        callback(...result);
      });
      if (socket instanceof Socket)
        socket.once("close", () => clearTimeout(timer));
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  };
}

function connectionOptions(options: Pool.Options) {
  const connect =
    typeof options.connect === "function"
      ? options.connect
      : buildConnector(options.connect);
  return { ...options, connect: withConnectDeadline(connect) };
}

export function createUpstreamTransport(
  connect: { lookup?: LookupFunction } = {},
) {
  const resolve = connect.lookup ?? dnsLookup;
  const lookup: LookupFunction = (hostname, options, done) => {
    resolve(hostname, options, (error, address, family) => {
      done(
        error,
        Array.isArray(address)
          ? address.slice(0, CONNECT_MAX_ADDRESSES)
          : address,
        family,
      );
    });
  };
  const dispatcher = new EnvHttpProxyAgent({
    allowH2: false,
    factory: (origin, options: Pool.Options) =>
      options.connections === 1
        ? new Client(origin, connectionOptions(options))
        : new Pool(origin, connectionOptions(options)),
    clientFactory: (origin, options) =>
      new Client(origin, connectionOptions(options)),
    connect: {
      timeout: CONNECT_TIMEOUT_MS,
      autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
      lookup,
    },
  });
  const upstreamFetch: typeof fetch = (input, init) => {
    const options = { ...init, dispatcher };
    return fetch(input, options);
  };
  return {
    fetch: upstreamFetch,
    destroy: () => dispatcher.destroy(),
  };
}

const TRANSPORT_CODES = new Set([
  "ERR_HTTP2_INVALID_SESSION",
  "ERR_HTTP2_GOAWAY_SESSION",
  "UND_ERR_DESTROYED",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

const HOST_UNREACHABLE_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

const MAX_AGGREGATE_ERRORS_INSPECTED = 8;

function findTransportError(
  error: unknown,
  depth: number,
): { error: Error; code: string } | null {
  if (depth >= 6 || !(error instanceof Error)) return null;
  if (
    "code" in error &&
    typeof error.code === "string" &&
    TRANSPORT_CODES.has(error.code)
  ) {
    return { error, code: error.code };
  }
  const fromCause = findTransportError(error.cause, depth + 1);
  if (fromCause !== null) return fromCause;
  if (error instanceof AggregateError) {
    const limit = Math.min(error.errors.length, MAX_AGGREGATE_ERRORS_INSPECTED);
    for (let index = 0; index < limit; index++) {
      const fromInner = findTransportError(error.errors[index], depth + 1);
      if (fromInner !== null) return fromInner;
    }
  }
  return null;
}

export function transportErrorCode(error: unknown): string {
  const found = findTransportError(error, 0);
  return found === null
    ? "unclassified transport error"
    : withMemberCodes(found.error, found.code);
}

export function isHostUnreachableTransportError(error: unknown): boolean {
  const found = findTransportError(error, 0);
  return found !== null && HOST_UNREACHABLE_CODES.has(found.code);
}

function withMemberCodes(error: Error, code: string): string {
  if (!("errors" in error) || !Array.isArray(error.errors)) return code;
  const members = error.errors.flatMap((member: unknown) =>
    member instanceof Error &&
    "code" in member &&
    typeof member.code === "string"
      ? [member.code]
      : [],
  );
  return members.length === 0 ? code : `${code} [${members.join(", ")}]`;
}
