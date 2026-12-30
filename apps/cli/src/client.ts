import {
  createNodeBbSdk,
  createNodeWebsocketFactory,
  type BbSdk,
} from "@bb/sdk/node";
import {
  CALLER_AUTHORIZATION_HEADER_NAME,
  CALLER_THREAD_HEADER_NAME,
  CALLER_THREAD_TOKEN_HEADER_NAME,
  CLI_REQUEST_HEADER_NAME,
  THREAD_TOKEN_ENV_NAME,
} from "@bb/config/app-surface";
import { loadCliServerHeaders } from "@bb/config/cli";
import type { Dispatcher } from "undici";
import { resolveContextThreadId } from "./context-env.js";
import {
  deviceRequestHeaders,
  freshDeviceCredential,
  isRetryableDeviceFailure,
  resolveServerAuthorization,
  websocketHeaders,
  type ServerAuthorization,
} from "./server-auth.js";

type CliRequestInit = RequestInit & { dispatcher?: Dispatcher };

function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  return (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
}

function isNativeTerminalCredentialRoute(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url, "http://localhost").pathname;
  } catch {
    return false;
  }
  return /\/native-terminal\/(?:agent-tools(?:\/[^/]+\/call)?|activity|idle-reap|launch|session)(?:\/|$)/u.test(
    pathname,
  );
}

function isReplayableBody(body: RequestInit["body"]): boolean {
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    body instanceof URLSearchParams ||
    body instanceof FormData ||
    body instanceof Blob ||
    body instanceof ArrayBuffer
  );
}

export async function cliFetch(
  input: RequestInfo | URL,
  init?: CliRequestInit,
): Promise<Response> {
  const headers = new Headers(loadCliServerHeaders());
  if (input instanceof Request) {
    input.headers.forEach((value, name) => {
      headers.set(name, value);
    });
  }
  new Headers(init?.headers).forEach((value, name) => {
    headers.set(name, value);
  });
  const url = requestUrl(input);
  if (
    !headers.has(CALLER_AUTHORIZATION_HEADER_NAME) &&
    isNativeTerminalCredentialRoute(url)
  ) {
    const terminalCredential = headers.get("authorization");
    if (terminalCredential !== null) {
      headers.set(CALLER_AUTHORIZATION_HEADER_NAME, terminalCredential);
      headers.delete("authorization");
    }
  }
  headers.set("x-bb-app-surface", "cli");
  const fetchInit: CliRequestInit = {
    ...init,
    headers,
    ...(headers.has(CALLER_AUTHORIZATION_HEADER_NAME)
      ? { redirect: "error" }
      : {}),
  };
  const auth: ServerAuthorization = headers.has("authorization")
    ? { kind: "none" }
    : resolveServerAuthorization(url);
  if (auth.kind === "local") {
    headers.set("authorization", auth.authorization);
    return fetch(input, fetchInit);
  }
  if (auth.kind === "none") return fetch(input, fetchInit);
  const method = requestMethod(input, init);
  const send = async (forceRenew: boolean): Promise<Response> => {
    const credential = await freshDeviceCredential(auth, { forceRenew });
    const signed = new Headers(headers);
    for (const [name, value] of Object.entries(
      await deviceRequestHeaders(credential, method, url),
    )) {
      signed.set(name, value);
    }
    return fetch(input, { ...fetchInit, headers: signed });
  };
  const response = await send(false);
  if (
    isReplayableBody(init?.body) &&
    (await isRetryableDeviceFailure(response))
  ) {
    return send(true);
  }
  return response;
}

function cliSdkFetch(timeoutMs: number | undefined): typeof cliFetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(CLI_REQUEST_HEADER_NAME, "1");
    const callerThreadId = resolveContextThreadId();
    if (callerThreadId !== undefined) {
      headers.set(CALLER_THREAD_HEADER_NAME, callerThreadId);
      const threadToken = process.env[THREAD_TOKEN_ENV_NAME];
      if (threadToken) {
        headers.set(CALLER_THREAD_TOKEN_HEADER_NAME, threadToken);
      }
    }
    if (timeoutMs === undefined) return cliFetch(input, { ...init, headers });
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return cliFetch(input, {
      ...init,
      headers,
      signal: init?.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal,
    });
  };
}

export function createCliBbSdk(baseUrl: string, timeoutMs?: number): BbSdk {
  return createNodeBbSdk({
    baseUrl,
    fetch: cliSdkFetch(timeoutMs),
    websocket: createNodeWebsocketFactory({ headers: websocketHeaders }),
  });
}
