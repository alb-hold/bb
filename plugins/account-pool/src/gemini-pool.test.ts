import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { statusSchema } from "./contracts.js";
import { retryAvailabilityMethod } from "./retry-contract.js";
import { createGeminiAdapter, geminiQuotaRejection, geminiWindowsFromQuota, parseGoogleDuration, parseLoadCodeAssist } from "./gemini-adapter.js";
import {
  importGeminiCredentials,
  keychainReadOutcome,
  readAntigravityInstalledAppClient,
  parseGeminiCredentials,
  type ImportedGeminiCredentials,
} from "./gemini-credentials.js";
import {
  codeAssistModel,
  codeAssistModels,
  hasCodeAssistModelList,
  geminiRuntimeRefusal,
  geminiUpstreamUserAgent,
  unwrapSse,
} from "./gemini-gateway.js";
import { isSignInRejection } from "./provider-adapter.js";
import { pruneGeminiHomes, writeGeminiHome } from "./gemini-home.js";
import { PARENT_TOKEN_ENV, PARENT_URL_ENV } from "./parent-pool.js";
import { createAccountPoolPlugin } from "./server.js";
import { createAccountPoolTestHost } from "./test-host.js";


const GEMINI_PROVIDER_ID = "acp-antigravity-acp";
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const FAKE_RUNTIME = path.join(FIXTURES, "fake-antigravity-acp.mjs");
const FAKE_CHROME = path.join(FIXTURES, "fake-chrome.mjs");

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fs.access(file);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`${file} never appeared`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function accountSecretFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { recursive: true }).catch(() => [] as string[]);
  return entries.filter((entry) => /(^|\/)account-[^/]*\.json$/u.test(entry));
}
const THREAD = "thr_gemini2345";
const CLIENT = {
  clientId: "123456789012-fakeagyclient0123456789xyz9q7.apps.googleusercontent.com",
  clientSecret: "agy-secret",
};

const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.stubEnv(PARENT_URL_ENV, undefined);
  vi.stubEnv(PARENT_TOKEN_ENV, undefined);
});

const upstreams: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (upstreams.length > 0) await upstreams.pop()?.();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeSignIn(args: {
  refresh: string;
  projectId?: string;
}): Promise<string> {
  const home = await tempDir("bb-agy-home-");
  await fs.mkdir(path.join(home, "antigravity-acp"), { recursive: true });
  await fs.writeFile(
    path.join(home, "antigravity-acp", "acp_token.json"),
    JSON.stringify({
      type: "authorized_user",
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
      refresh_token: args.refresh,
      ...(args.projectId === undefined ? {} : { project_id: args.projectId }),
    }),
  );
  return home;
}

describe("Gemini credentials from an antigravity-acp GEMINI_HOME", () => {
  it("reads one sign-in per home, with the client its token belongs to", async () => {
    const homeA = await writeSignIn({ refresh: "refresh-a", projectId: "proj-a" });
    const homeB = await writeSignIn({ refresh: "refresh-b" });
    await expect(importGeminiCredentials(homeA)).resolves.toEqual({
      refreshToken: "refresh-a",
      client: CLIENT,
      projectId: "proj-a",
      source: { kind: "file", path: path.join(homeA, "antigravity-acp", "acp_token.json") },
      storedExpiresAt: null,
    });
    await expect(importGeminiCredentials(homeB)).resolves.toEqual({
      refreshToken: "refresh-b",
      client: CLIENT,
      projectId: null,
      source: { kind: "file", path: path.join(homeB, "antigravity-acp", "acp_token.json") },
      storedExpiresAt: null,
    });
  });

  it.each<[string, unknown, number | null]>([
    ["an ISO time", "2026-11-23T20:00:00Z", Date.parse("2026-11-23T20:00:00Z")],
    ["epoch milliseconds", 1_795_000_000_000, 1_795_000_000_000],
    ["epoch seconds", 1_795_000_000, 1_795_000_000_000],
    ["a numeric string", "1795000000", 1_795_000_000_000],
    ["no usable value", "soon", null],
  ])("reads the stored token expiry from %s", (_name, expiry, expected) => {
    expect(
      parseGeminiCredentials(JSON.stringify({ refresh_token: "fake-refresh", expiry })).storedExpiresAt,
    ).toBe(expected);
  });

  it("falls back to GEMINI_HOME, and says how to sign in when there is none", async () => {
    const home = await writeSignIn({ refresh: "refresh-env" });
    vi.stubEnv("GEMINI_HOME", home);
    await expect(importGeminiCredentials()).resolves.toMatchObject({
      refreshToken: "refresh-env",
    });
    const empty = await tempDir("bb-agy-empty-");
    await expect(importGeminiCredentials(empty)).rejects.toThrow(
      /GEMINI_HOME=<dir> and AGY_ACP_FORCE_FILE_STORAGE=1/u,
    );
  });

  it("requires a refresh token and identifies a client-less file as consumer", () => {
    expect(() =>
      parseGeminiCredentials(
        JSON.stringify({ client_id: "c", client_secret: "s" }),
      ),
    ).toThrow();
    expect(parseGeminiCredentials(JSON.stringify({ refresh_token: "fake-refresh" }))).toEqual({
      refreshToken: "fake-refresh", client: null, installedAppClient: "consumer", projectId: null, storedExpiresAt: null,
    });
  });
});

describe("Gemini credentials from the macOS keychain", () => {
  const secret = JSON.stringify({
    type: "authorized_user",
    client_id: CLIENT.clientId,
    client_secret: "fake-secret-kc",
    refresh_token: "fake-refresh-kc",
    project_id: "proj-kc",
  });
  const expected = {
    refreshToken: "fake-refresh-kc",
    client: { clientId: CLIENT.clientId, clientSecret: "fake-secret-kc" },
    projectId: "proj-kc",
    storedExpiresAt: null,
  };

  it("imports credentials from the antigravity-acp keychain account", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    const readKeychain = vi.fn(async () => ({ kind: "found" as const, secret }));
    const readInstalledAppClient = vi.fn();
    await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain, readInstalledAppClient })).resolves.toEqual({
      ...expected,
      source: { kind: "keychain", service: "gemini", account: "antigravity-acp" },
    });
    expect(readInstalledAppClient).not.toHaveBeenCalled();
    expect(readKeychain).toHaveBeenCalledWith("gemini", "antigravity-acp");
  });

  const goToken = { refresh_token: "fake-refresh-kc", access_token: "fake-access", token_type: "Bearer", expiry: "2030-01-01T00:00:00Z" };

  it.each([
    ["plain", JSON.stringify(goToken)],
    ["go-keyring", `go-keyring-base64:${Buffer.from(JSON.stringify(goToken)).toString("base64")}`],
    ["nested", JSON.stringify({ token: goToken })],
    ["camelCase", JSON.stringify({ refreshToken: goToken.refresh_token })],
    ["business", JSON.stringify(goToken)],
  ])("resolves the installed client for a %s item", async (variant, item) => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    const business = variant === "business";
    const target = business ? "antigravity-acp-business" : "antigravity";
    const readKeychain = vi.fn(async (_service: string, account: string) => account === target
      ? { kind: "found" as const, secret: item }
      : { kind: "missing" as const });
    const readInstalledAppClient = vi.fn(async () => CLIENT);
    await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain, readInstalledAppClient })).resolves.toEqual({
      refreshToken: goToken.refresh_token, client: CLIENT, projectId: null, clientSource: "antigravity-installed-app",
      source: { kind: "keychain", service: "gemini", account: target },
      storedExpiresAt: variant === "camelCase" ? null : Date.parse(goToken.expiry),
    });
    expect(readInstalledAppClient).toHaveBeenCalledWith(business ? "business" : "consumer");
    expect(readKeychain.mock.calls.map(([, account]) => account)).toEqual(
      business ? ["antigravity-acp", "antigravity", target] : ["antigravity-acp", target],
    );
  });

  it("propagates a client reader failure", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    const failure = new Error("synthetic reader failure");
    await expect(importGeminiCredentials(undefined, {
      platform: "darwin",
      readKeychain: async () => ({ kind: "found", secret: JSON.stringify(goToken) }),
      readInstalledAppClient: async () => { throw failure; },
    })).rejects.toBe(failure);
  });

  it("reports only usable field names for each account", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    const items: Record<string, string> = {
      "antigravity-acp": JSON.stringify({ access_token: "fake-access", expiry: 0 }),
      antigravity: JSON.stringify({ token: { refresh_token: 42 } }),
      "antigravity-acp-business": "fake-invalid-json",
    };
    const result = importGeminiCredentials(undefined, {
      platform: "darwin", readInstalledAppClient: vi.fn(),
      readKeychain: async (_service, account) => ({ kind: "found", secret: items[account]! }),
    });
    await expect(result).rejects.toThrow('"antigravity-acp": present: access_token, expiry; missing: refresh_token, client_id, client_secret, token_uri');
    await expect(result).rejects.toThrow('"antigravity": present: none; missing: refresh_token, access_token, expiry, client_id, client_secret, token_uri');
    await expect(result).rejects.toThrow('"antigravity-acp-business": not readable as JSON');
    await expect(result).rejects.not.toThrow(/fake-access|fake-invalid-json/u);
  });

  it("tries the antigravity account and decodes go-keyring credentials", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    const readKeychain = vi.fn(async (_service: string, account: string) => account === "antigravity-acp"
      ? { kind: "missing" as const }
      : { kind: "found" as const, secret: `go-keyring-base64:${Buffer.from(secret).toString("base64")}` });
    await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain })).resolves.toEqual({
      ...expected,
      source: { kind: "keychain", service: "gemini", account: "antigravity" },
    });
    expect(readKeychain.mock.calls.map(([service, account]) => [service, account])).toEqual([
      ["gemini", "antigravity-acp"],
      ["gemini", "antigravity"],
    ]);
  });

  it("reports when neither keychain account has a sign-in", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    const readKeychain = vi.fn(async () => ({ kind: "missing" as const }));
    await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain })).rejects.toThrow(/not found or usable.*without --home/u);
  });

  it("rejects unusable keychain values without exposing secret contents", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    for (const value of ["fake-secret-kc", JSON.stringify({ client_secret: "fake-secret-kc", refresh_token: 42 })]) {
      const readKeychain = vi.fn(async () => ({ kind: "found" as const, secret: value }));
      let message = "";
      try {
        await importGeminiCredentials(undefined, { platform: "darwin", readKeychain });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/has no refresh token that bb can read/u);
      expect(message).not.toContain("fake-secret-kc");
    }
  });

  it("explains keychain access outcomes", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    for (const kind of ["needs-allow", "denied", "timeout"] as const) {
      const readKeychain = vi.fn(async () => ({ kind }));
      await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain })).rejects.toThrow(/Click Allow/u);
      await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain })).rejects.not.toThrow(/password/u);
    }
    const failed = vi.fn(async () => ({ kind: "failed" as const }));
    await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain: failed })).rejects.toThrow(/Unlock the login keychain/u);
  });

  it("does not read the keychain when an explicit home is supplied", async () => {
    const home = await tempDir("bb-agy-empty-kc-");
    const readKeychain = vi.fn(async () => ({ kind: "found" as const, secret }));
    await expect(importGeminiCredentials(home, { platform: "darwin", readKeychain })).rejects.toThrow(/omit --home/u);
    expect(readKeychain).not.toHaveBeenCalled();
  });

  it("prefers a token file in GEMINI_HOME", async () => {
    const home = await writeSignIn({ refresh: "file-refresh-kc" });
    vi.stubEnv("GEMINI_HOME", home);
    const readKeychain = vi.fn(async () => ({ kind: "found" as const, secret }));
    await expect(importGeminiCredentials(undefined, { platform: "darwin", readKeychain })).resolves.toMatchObject({ refreshToken: "file-refresh-kc" });
    expect(readKeychain).not.toHaveBeenCalled();
  });

  it("does not read the keychain on Linux", async () => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-kc-"));
    const readKeychain = vi.fn(async () => ({ kind: "found" as const, secret }));
    await expect(importGeminiCredentials(undefined, { platform: "linux", readKeychain })).rejects.toThrow(/not found or usable/u);
    expect(readKeychain).not.toHaveBeenCalled();
  });

  it("maps macOS security command outcomes", () => {
    expect(keychainReadOutcome(null, "secret-out", "")).toEqual({ kind: "found", secret: "secret-out" });
    expect(keychainReadOutcome({ killed: true }, "", "")).toEqual({ kind: "timeout" });
    expect(keychainReadOutcome({ code: 44 }, "", "")).toEqual({ kind: "missing" });
    expect(keychainReadOutcome({ code: 36 }, "", "")).toEqual({ kind: "needs-allow" });
    expect(keychainReadOutcome({ code: 128 }, "", "")).toEqual({ kind: "denied" });
    expect(keychainReadOutcome({ code: 51 }, "", "")).toEqual({ kind: "denied" });
    expect(keychainReadOutcome({ code: 2 }, "", "User canceled the operation.")).toEqual({ kind: "denied" });
    expect(keychainReadOutcome({ code: 1 }, "", "Other error")).toEqual({ kind: "failed" });
  });
});

describe("Antigravity runtime client reader", () => {
  const id = "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";
  const consumer = { clientId: id, clientSecret: "fake-installed-secret-consumer" };
  const business = { clientId: id.replace("123456", "654321"), clientSecret: "fake-installed-secret-business" };
  const markers = `_DEFAULT_CLIENT_ID = (\n "${consumer.clientId}"\n)\n_DEFAULT_CLIENT_SECRET = "${consumer.clientSecret}"\n_BUSINESS_CLIENT_ID = "${business.clientId}"\n_BUSINESS_CLIENT_SECRET = "${business.clientSecret}"`;

  async function runtime(root: string, version: string, contents: string) {
    const directory = path.join(root, version);
    await fs.mkdir(directory);
    const file = path.join(directory, "agy_acp_server.par");
    await fs.writeFile(file, Buffer.concat([Buffer.from([0xff, 0, 0x81]), Buffer.from(contents)]));
    return file;
  }

  it("reads both clients from the newest version containing a runtime", async () => {
    const runtimeRoot = await tempDir("bb-agy-runtime-");
    await runtime(runtimeRoot, "1.4.0", "");
    await runtime(runtimeRoot, "1.10.0", markers);
    await fs.mkdir(path.join(runtimeRoot, "2.0.0"));
    await expect(readAntigravityInstalledAppClient("consumer", { runtimeRoot })).resolves.toEqual(consumer);
    await expect(readAntigravityInstalledAppClient("business", { runtimeRoot })).resolves.toEqual(business);
  });

  it("names the missing runtime root", async () => {
    const runtimeRoot = path.join(await tempDir("bb-agy-runtime-"), "missing");
    const result = readAntigravityInstalledAppClient("consumer", { runtimeRoot });
    await expect(result).rejects.toThrow("no Antigravity runtime");
    await expect(result).rejects.toThrow(runtimeRoot);
  });

  it.each([
    ["absent", consumer.clientSecret],
    ["ambiguous", `${markers}\n_DEFAULT_CLIENT_SECRET = "fake-installed-secret-other"`],
  ])("redacts %s runtime markers", async (_variant, contents) => {
    const runtimeRoot = await tempDir("bb-agy-runtime-");
    const file = await runtime(runtimeRoot, "1.10.0", contents);
    const result = readAntigravityInstalledAppClient("consumer", { runtimeRoot });
    await expect(result).rejects.toThrow(`consumer installed-app client was not found in ${file} (version 1.10.0)`);
    await expect(result).rejects.not.toThrow(/fake-installed-secret/u);
  });
});

describe("Gemini import refresh errors", () => {
  it.each(["invalid_grant", "invalid_client"])("reports %s from the configured refresh endpoint", async (code) => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-refresh-"));
    const refreshUrl = "https://example.invalid/token";
    const installed = code === "invalid_grant";
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: code }, { status: 400 }));
    const adapter = createGeminiAdapter({
      runtimeUserAgent: async () => "antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
      refreshUrl, fetch, upstreamBaseUrls: { prod: "https://example.invalid", daily: "https://example.invalid" },
      importCredentials: async () => ({
        refreshToken: "fake-refresh-kc", client: CLIENT, projectId: null,
        source: { kind: "keychain", service: "gemini", account: "antigravity" }, storedExpiresAt: null,
        ...(installed && { clientSource: "antigravity-installed-app" as const }),
      }),
    });
    const result = adapter.importAccount();
    await expect(result).rejects.toThrow(installed ? /installed-app client.*invalid_grant/u : /HTTP 400\. invalid_client\.$/u);
    await expect(result).rejects.not.toThrow("fake-refresh-kc");
    if (!installed) {
      const message = await result.then(() => "", (error: Error) => error.message);
      expect(isSignInRejection(message)).toBe(true);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(refreshUrl);
    expect(init?.method).toBe("POST");
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("client_id")).toBe(CLIENT.clientId);
    expect(form.get("client_secret")).toBe(CLIENT.clientSecret);
  });
});

describe("Gemini import refresh with a stalled error body", () => {
  it.each([400, 401])("rejects an import whose HTTP %s error body never arrives", async (status) => {
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-stall-"));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream({ start() {} }), {
      status, headers: { "content-type": "application/json" },
    }));
    const adapter = createGeminiAdapter({
      runtimeUserAgent: async () => "antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
      refreshUrl: "https://example.invalid/token", fetch,
      upstreamBaseUrls: { prod: "https://example.invalid", daily: "https://example.invalid" },
      importCredentials: async () => ({
        refreshToken: "fake-refresh-stall", client: CLIENT, projectId: null, clientSource: "antigravity-installed-app" as const,
        source: { kind: "keychain", service: "gemini", account: "antigravity" }, storedExpiresAt: null,
      }),
    });
    const started = Date.now();
    const result = adapter.importAccount();
    await expect(result).rejects.toThrow(`OAuth refresh failed with HTTP ${status}.`);
    await expect(result).rejects.not.toThrow("fake-refresh-stall");
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 5_000);
});

describe("Gemini adapter local login", () => {
  it("returns null when the empty GEMINI_HOME has no local sign-in", async () => {
    const home = await tempDir("bb-agy-empty-local-login-");
    vi.stubEnv("GEMINI_HOME", home);
    const adapter = createGeminiAdapter({
      runtimeUserAgent: async () => "antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
      refreshUrl: "https://example.invalid/token",
      upstreamBaseUrls: { prod: "https://example.invalid", daily: "https://example.invalid" },
    });
    await expect(adapter.localLogin()).resolves.toBeNull();
  });

  it("reads only the token file and never the import override", async () => {
    const importCredentials = vi.fn(async () => {
      throw new Error("keychain-capable import must not run during listing");
    });
    const adapter = createGeminiAdapter({
      runtimeUserAgent: async () => "antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
      refreshUrl: "https://example.invalid/token",
      upstreamBaseUrls: { prod: "https://example.invalid", daily: "https://example.invalid" },
      importCredentials,
    });
    vi.stubEnv("GEMINI_HOME", await tempDir("bb-agy-empty-override-"));
    await expect(adapter.localLogin()).resolves.toBeNull();
    vi.stubEnv("GEMINI_HOME", await writeSignIn({ refresh: "fake-refresh-local" }));
    await expect(adapter.localLogin()).resolves.toEqual({ email: null, planLabel: null });
    expect(importCredentials).not.toHaveBeenCalled();
  });
});

describe("Gemini homes the host worker writes", () => {
  it("holds only settings that select the gateway sign-in, privately, and no token", async () => {
    const dataDir = await tempDir("bb-host-data-");
    const runtimeDir = path.join(dataDir, "gemini-homes", THREAD, "antigravity-acp");
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.writeFile(path.join(runtimeDir, "acp_token.json"), '{"refresh_token":"old"}');
    await fs.writeFile(
      path.join(runtimeDir, "settings.json"),
      '{"auth":{"type":"oauth-personal","extra":true},"x":1}',
    );
    const home = await writeGeminiHome({ dataDir, key: THREAD });
    expect(home).toBe(path.join(dataDir, "gemini-homes", THREAD));
    expect(await fs.readdir(runtimeDir)).toEqual(["settings.json"]);
    const settings = path.join(runtimeDir, "settings.json");
    expect(JSON.parse(await fs.readFile(settings, "utf8"))).toEqual({
      auth: { type: "gateway", extra: true },
      x: 1,
    });
    expect((await fs.stat(settings)).mode & 0o777).toBe(0o600);
    for (const dir of [path.join(dataDir, "gemini-homes"), home, runtimeDir])
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    const fresh = await writeGeminiHome({ dataDir, key: "catalog" });
    expect(
      JSON.parse(
        await fs.readFile(path.join(fresh, "antigravity-acp", "settings.json"), "utf8"),
      ),
    ).toEqual({ auth: { type: "gateway" } });
  });

  it("refuses a key that is not a thread id, and a home that is a symlink", async () => {
    const dataDir = await tempDir("bb-host-data-");
    for (const key of ["../escape", "thr_short", "thr_gemini2345/x", ""])
      await expect(
        writeGeminiHome({ dataDir, key }),
      ).rejects.toThrow(/invalid thread id/u);
    const elsewhere = await tempDir("bb-elsewhere-");
    await fs.mkdir(path.join(dataDir, "gemini-homes"), { recursive: true });
    await fs.symlink(elsewhere, path.join(dataDir, "gemini-homes", THREAD));
    await expect(
      writeGeminiHome({ dataDir, key: THREAD }),
    ).rejects.toThrow(/not a directory/u);
    expect(await fs.readdir(elsewhere)).toEqual([]);
  });

  it("prunes homes of threads that lost their route, never the catalog's", async () => {
    const dataDir = await tempDir("bb-host-data-");
    for (const key of [THREAD, "thr_revkd23456", "catalog"])
      await writeGeminiHome({ dataDir, key });
    await expect(pruneGeminiHomes({ dataDir, keep: [THREAD] })).resolves.toBe(1);
    expect((await fs.readdir(path.join(dataDir, "gemini-homes"))).sort()).toEqual([
      "catalog",
      THREAD,
    ]);
  });
});

describe("Gemini quota parsing", () => {
  it("parses protobuf durations", () => {
    expect(parseGoogleDuration("3600s")).toBe(3_600_000);
    expect(parseGoogleDuration("1h2m3.5s")).toBe(3_723_500);
    expect(parseGoogleDuration("250ms")).toBe(250);
    expect(parseGoogleDuration("soon")).toBeNull();
    expect(parseGoogleDuration(5)).toBeNull();
  });

  it("treats RESOURCE_EXHAUSTED with a quota reason as this account being out", () => {
    const body = JSON.stringify({
      error: {
        code: 429,
        message: "You have exhausted your capacity on this model.",
        status: "RESOURCE_EXHAUSTED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "QUOTA_EXHAUSTED",
            metadata: { quotaResetDelay: "90s" },
          },
        ],
      },
    });
    expect(geminiQuotaRejection(body, 1_000)).toEqual({
      reason: "quota_exhausted",
      resetAt: 91_000,
      message: body,
    });
  });

  it("does not blame the account for a third-party model's quota", () => {
    const body = JSON.stringify({
      error: {
        status: "RESOURCE_EXHAUSTED",
        details: [
          {
            reason: "QUOTA_EXHAUSTED",
            metadata: { quotaResetDelay: "90s", model: "claude-sonnet-4-5" },
          },
        ],
      },
    });
    expect(geminiQuotaRejection(body, 0)).toBeNull();
  });

  it("does not blame the account for Google-side model capacity", () => {
    const body = JSON.stringify({
      error: {
        status: "RESOURCE_EXHAUSTED",
        details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }],
      },
    });
    expect(geminiQuotaRejection(body, 0)).toBeNull();
    expect(
      geminiQuotaRejection(
        JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Resource exhausted" } }),
        0,
      ),
    ).toBeNull();
    expect(
      geminiQuotaRejection(
        JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", details: [{ reason: "SOMETHING_NEW" }] } }),
        0,
      ),
    ).toBeNull();
    expect(geminiQuotaRejection('{"error":{"status":"INTERNAL"}}', 0)).toBeNull();
    expect(geminiQuotaRejection("upstream connect error", 0)).toBeNull();
  });

  it("emits a 5h and a weekly window from the Gemini group and leaves the third-party group out", () => {
    const windows = geminiWindowsFromQuota(
      {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.8, resetTime: "2100-01-01T05:00:00Z" },
              { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.35, resetTime: "2100-01-07T00:00:00Z" },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { bucketId: "3p-5h", window: "5h", remainingFraction: 0 },
              { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0 },
            ],
          },
        ],
      },
      5,
    );
    expect(windows).toEqual([
      expect.objectContaining({
        slot: "primary",
        windowMinutes: 300,
        resetAt: Date.parse("2100-01-01T05:00:00Z"),
        status: "allowed",
      }),
      expect.objectContaining({
        slot: "secondary",
        windowMinutes: 10_080,
        resetAt: Date.parse("2100-01-07T00:00:00Z"),
        status: "allowed",
      }),
    ]);
    expect(windows[0]?.utilization).toBeCloseTo(0.2);
    expect(windows[1]?.utilization).toBeCloseTo(0.65);
  });

  it("accepts the 5-hour and five_hour window names", () => {
    for (const name of ["5-hour", "five_hour"])
      expect(
        geminiWindowsFromQuota(
          { buckets: [{ bucketId: "gemini-x", window: name, remainingFraction: 0.5 }] },
          5,
        ),
      ).toEqual([expect.objectContaining({ slot: "primary", windowMinutes: 300 })]);
  });

  it("falls back to the bucket id or display name when window is missing", () => {
    const windows = geminiWindowsFromQuota(
      {
        buckets: [
          { bucketId: "gemini-5h", remainingFraction: 0.9 },
          { displayName: "Gemini Weekly Limit Remaining", remainingFraction: 0.4 },
        ],
      },
      5,
    );
    expect(windows.map((window) => [window.slot, window.windowMinutes])).toEqual([
      ["primary", 300],
      ["secondary", 10_080],
    ]);
  });

  it("keeps the most used reading when two buckets share a window", () => {
    const windows = geminiWindowsFromQuota(
      {
        buckets: [
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9 },
          { bucketId: "gemini-extra-5h", window: "5h", remainingFraction: 0.1 },
        ],
      },
      5,
    );
    expect(windows).toHaveLength(1);
    expect(windows[0]?.utilization).toBeCloseTo(0.9);
  });

  it("maps only the routed Neon bucket to the account's window", () => {
    const windows = geminiWindowsFromQuota(
      {
        buckets: [
          {
            bucketId: "gemini-4-neon",
            remainingFraction: 0.25,
            resetTime: "2100-01-01T00:00:00Z",
          },
          { bucketId: "gemini-3-flash", remainingFraction: 0 },
        ],
      },
      5,
    );
    expect(windows).toEqual([
      expect.objectContaining({
        slot: "primary",
        utilization: 0.75,
        status: "allowed",
        resetAt: Date.parse("2100-01-01T00:00:00Z"),
      }),
    ]);
    expect(
      geminiWindowsFromQuota(
        { buckets: [{ bucketId: "gemini-4-neon", remainingFraction: 0 }] },
        5,
      )[0],
    ).toMatchObject({ status: "rejected", utilization: 1 });
  });

  it("does not exhaust the account when an unrelated bucket is at 0 and the routed one has 60% left", () => {
    expect(
      geminiWindowsFromQuota(
        {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [{ displayName: "Weekly Limit Remaining", remainingFraction: 0.6 }],
            },
            {
              displayName: "Claude and GPT models",
              buckets: [{ displayName: "Weekly Limit Remaining", remainingFraction: 0 }],
            },
          ],
        },
        5,
      ),
    ).toEqual([
      {
        slot: "secondary",
        utilization: 0.4,
        resetAt: null,
        windowMinutes: 10_080,
        status: "allowed",
        observedAt: 5,
        source: "usage",
      },
    ]);
  });

  it("exhausts the account when the routed bucket is at 0", () => {
    expect(
      geminiWindowsFromQuota(
        {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                { bucketId: "gemini-3-flash", remainingFraction: 0.9 },
                { bucketId: "gemini-4-neon", remainingFraction: 0 },
              ],
            },
          ],
        },
        5,
      ),
    ).toEqual([
      {
        slot: "primary",
        utilization: 1,
        resetAt: null,
        windowMinutes: null,
        status: "rejected",
        observedAt: 5,
        source: "usage",
      },
    ]);
  });

  it("reads grouped buckets, and skips disabled, third-party and other-model ones", () => {
    const windows = geminiWindowsFromQuota(
      {
        buckets: [
          { bucketId: "claude-opus", remainingFraction: 0 },
          { displayName: "GPT-OSS 120B", remainingFraction: 0 },
          { bucketId: "gemini-image", remainingFraction: 0 },
        ],
        groups: [
          {
            displayName: "Gemini",
            buckets: [
              { bucketId: "weekly", remainingFraction: 0.6 },
              { bucketId: "daily", remainingFraction: 0, disabled: true },
              { bucketId: "carbon", remainingFraction: 0 },
              { bucketId: "gemini-3-flash", remainingFraction: 0 },
            ],
          },
        ],
      },
      5,
    );
    expect(windows).toEqual([
      expect.objectContaining({ slot: "secondary", utilization: 0.4, status: "allowed" }),
    ]);
    expect(
      geminiWindowsFromQuota(
        { buckets: [{ bucketId: "claude-sonnet", remainingFraction: 0 }] },
        5,
      ),
    ).toEqual([]);
  });

  it("reads the onboarded project and tier", () => {
    expect(
      parseLoadCodeAssist({
        cloudaicompanionProject: "proj-1",
        currentTier: { name: "Standard" },
        paidTier: { name: "Ultra" },
      }),
    ).toEqual({ project: "proj-1", tier: "Ultra", endpoint: "daily" });
    expect(
      parseLoadCodeAssist({ cloudaicompanionProject: { id: "proj-2" } }),
    ).toEqual({ project: "proj-2", tier: null, endpoint: "daily" });
    expect(
      parseLoadCodeAssist({
        cloudaicompanionProject: "proj-3",
        paidTier: { name: "Enterprise", usesGcpTos: true },
      }),
    ).toEqual({ project: "proj-3", tier: "Enterprise", endpoint: "prod" });
  });
});

const RUNTIME_UA =
  "google-antigravity-sdk/0.0.0-dev python/3.12.9 antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64; auth_method=gateway; host_path=bb-probe/0; proxy_client=antigravity/sdk)";
const UPSTREAM_UA =
  "antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64; host_path=bb-probe/0; proxy_client=antigravity/sdk)";

async function piped(
  transform: TransformStream<Uint8Array, Uint8Array>,
  chunks: Uint8Array[],
): Promise<string> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(source.pipeThrough(transform)).text();
}

function sseData(text: string): unknown[] {
  return text
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)) as unknown);
}

describe("Gemini gateway translation", () => {
  it("unwraps each SSE event's response across any chunk boundary, keeping line endings", async () => {
    const wire =
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"h\u00e9"}]}}]},"traceId":"t"}\r\n\r\n' +
      ": keep-alive\n\n" +
      'data: {"response":{"usageMetadata":{"totalTokenCount":3}}}\n\n';
    const bytes = new TextEncoder().encode(wire);
    const errors: string[] = [];
    const whole = await piped(unwrapSse((detail) => errors.push(detail)), [bytes]);
    expect(whole).toBe(
      'data: {"candidates":[{"content":{"parts":[{"text":"h\u00e9"}]}}]}\r\n\r\n' +
        ": keep-alive\n\n" +
        'data: {"usageMetadata":{"totalTokenCount":3}}\n\n',
    );
    for (let cut = 1; cut < bytes.length; cut += 1)
      expect(
        await piped(unwrapSse(() => undefined), [bytes.slice(0, cut), bytes.slice(cut)]),
      ).toBe(whole);
    expect(errors).toEqual([]);
  });

  it("passes an in-stream error event on unchanged after reporting it", async () => {
    const event = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } });
    const errors: string[] = [];
    const out = await piped(unwrapSse((detail) => errors.push(detail)), [
      new TextEncoder().encode(`data: ${event}\r\n\r\n`),
    ]);
    expect(out).toBe(`data: ${event}\r\n\r\n`);
    expect(errors).toEqual([event]);
  });

  it("joins a mapped model id back the way the runtime's OAuth path names it", () => {
    expect(
      codeAssistModel("gemini-4-carbon", {
        contents: [],
        generationConfig: {
          temperature: 1,
          thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
        },
      }),
    ).toEqual({
      model: "gemini-4-carbon-high",
      request: {
        contents: [],
        generationConfig: { temperature: 1, thinkingConfig: { includeThoughts: true } },
      },
    });
    expect(
      codeAssistModel("gemini-3.1-pro-preview", {
        generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
      }).model,
    ).toBe("gemini-3.1-pro-low");
    const literal = { contents: [], generationConfig: { thinkingConfig: { thinkingLevel: "low" } } };
    expect(codeAssistModel("gemini-3-flash-preview", literal)).toEqual({
      model: "gemini-3-flash-preview",
      request: literal,
    });
    const minimal = { generationConfig: { thinkingConfig: { thinkingLevel: "minimal" } } };
    expect(codeAssistModel("gemini-4-argon", minimal)).toEqual({
      model: "gemini-4-argon",
      request: minimal,
    });
    expect(codeAssistModel("gemini-3.1-flash-lite-image", { contents: [] }).model).toBe(
      "gemini-3.1-flash-image",
    );
    expect(
      codeAssistModel("gemini-4-carbon", {
        contents: [],
        generationConfig: { maxOutputTokens: 65535, thinkingConfig: { thinkingLevel: "high" } },
      }),
    ).toEqual({
      model: "gemini-4-carbon-high",
      request: { contents: [], generationConfig: { maxOutputTokens: 65535 } },
    });
  });

  it("drops models agentModelSorts leaves out, as the runtime does, unless there are no sorts", () => {
    const models = {
      ...MODELS_PAYLOAD.models,
      "gemini-unsorted": { displayName: "Unsorted" },
    };
    expect(codeAssistModels({ ...MODELS_PAYLOAD, models }).map((model) => model.id)).toEqual([
      "gemini-orchestrator",
      "gemini-4-carbon-high",
      "gemini-3.8-flash",
    ]);
    const expected = ["gemini-4-carbon-high", "gemini-3.8-flash", "gemini-orchestrator", "gemini-unsorted"];
    for (const agentModelSorts of [undefined, [], [{ groups: [] }]])
      expect(
        codeAssistModels({ models, ...(agentModelSorts === undefined ? {} : { agentModelSorts }) }).map(
          (model) => model.id,
        ),
      ).toEqual(expected);
    expect(codeAssistModels({ agentModelSorts: MODELS_PAYLOAD.agentModelSorts })).toEqual([]);
  });

  it("serves only antigravity-acp 1.5.0, and names the reason otherwise", () => {
    const ua = (value: string) => new Headers({ "user-agent": value });
    expect(geminiRuntimeRefusal(ua(RUNTIME_UA))).toBeNull();
    expect(geminiRuntimeRefusal(ua(RUNTIME_UA.replace("acp/1.5.0", "acp/1.6.0")))).toBe(
      "Gemini routing is not available: antigravity-acp 1.6.0 is installed, and the Account Pooler supports only 1.5.0.",
    );
    expect(geminiRuntimeRefusal(ua("curl/8.7.1"))).toBe(
      "Gemini routing is not available: the request is not from antigravity-acp.",
    );
    expect(geminiRuntimeRefusal(new Headers())).not.toBeNull();
    expect(geminiUpstreamUserAgent(ua(RUNTIME_UA))).toBe(UPSTREAM_UA);
  });
});

interface UpstreamCall {
  method: string;
  bearer: string;
  project: unknown;
  sessionId: unknown;
  endpoint?: "prod" | "daily";
  body?: unknown;
  url?: string;
  userAgent?: string;
  headerNames?: string[];
}

type StreamBehavior = (bearer: string) => {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  sse?: string[];
};

async function startGoogle(args: {
  projects: Record<string, string>;
  gcpTos?: string[];
  quotaFraction: Record<string, number>;
  extraBuckets?: unknown[];
  quotaBuckets?: unknown[];
  groups?: unknown[];
  models?: unknown;
  rejectUnservedModels?: boolean;
  modelListFails?: () => boolean;
  stream: StreamBehavior;
}): Promise<{ url: string; calls: UpstreamCall[]; close: () => Promise<void> }> {
  const calls: UpstreamCall[] = [];
  const server = http.createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const bearer = String(request.headers.authorization ?? "").replace(
          /^Bearer /u,
          "",
        );
        const raw = Buffer.concat(chunks).toString("utf8");
        const send = (
          status: number,
          payload: unknown,
          headers: Record<string, string> = {},
        ) => {
          response.statusCode = status;
          response.setHeader("content-type", "application/json");
          for (const [key, value] of Object.entries(headers))
            response.setHeader(key, value);
          response.end(JSON.stringify(payload));
        };
        if (request.url === "/token") {
          const form = new URLSearchParams(raw);
          const refresh = form.get("refresh_token") ?? "";
          calls.push({ method: "token", bearer: refresh, project: null, sessionId: null });
          if (
            form.get("client_id") !== CLIENT.clientId ||
            form.get("client_secret") !== CLIENT.clientSecret ||
            !refresh.startsWith("refresh-")
          )
            send(400, { error: "invalid_grant" });
          else
            send(200, {
              access_token: refresh.slice("refresh-".length),
              expires_in: 3600,
              token_type: "Bearer",
            });
          return;
        }
        if (request.url === "/userinfo") {
          if (bearer.startsWith("tok-noemail")) {
            send(503, { error: "unavailable" });
            return;
          }
          send(200, {
            email: `${bearer.replace(/^tok-/u, "").replace(/~.*$/u, "")}@example.com`,
          });
          return;
        }
        const mount = /^\/(prod|daily)(\/.*)$/u.exec(String(request.url));
        if (mount === null) {
          calls.push({ method: String(request.url), bearer, project: null, sessionId: null });
          send(200, { ok: true });
          return;
        }
        const endpoint = mount[1] as "prod" | "daily";
        const apiPath = (mount[2] ?? "").replace(/\?.*$/u, "");
        const method = apiPath.replace(/^\/v1internal:/u, "");
        const body: Record<string, unknown> =
          raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
        const inner = (body.request ?? {}) as Record<string, unknown>;
        calls.push({
          method,
          bearer,
          project: body.project,
          sessionId: inner.sessionId,
          endpoint,
          body,
          url: String(request.url),
          userAgent: String(request.headers["user-agent"] ?? ""),
          headerNames: Object.keys(request.headers).sort(),
        });
        if (!apiPath.startsWith("/v1internal:")) {
          send(200, { ok: true });
          return;
        }
        if (method === "loadCodeAssist")
          send(200, {
            cloudaicompanionProject: args.projects[bearer],
            paidTier: (args.gcpTos ?? []).includes(bearer)
              ? { name: "Gemini Code Assist Enterprise", usesGcpTos: true }
              : { name: "Google AI Ultra" },
          });
        else if (method === "retrieveUserQuotaSummary")
          send(200, {
            buckets:
              args.quotaBuckets ?? [
                ...(args.extraBuckets ?? []),
                {
                  bucketId: "gemini-4-neon",
                  remainingFraction: args.quotaFraction[bearer] ?? 1,
                  resetTime: "2100-01-01T00:00:00Z",
                },
              ],
            ...(args.groups === undefined ? {} : { groups: args.groups }),
          });
        else if (method === "fetchAvailableModels") {
          if (args.modelListFails?.() === true)
            send(503, { error: { code: 503, status: "UNAVAILABLE" } });
          else send(200, args.models ?? MODELS_PAYLOAD);
        } else if (method === "streamGenerateContent" || method === "generateContent") {
          const rawModels = (
            args.models !== undefined &&
            typeof args.models === "object" &&
            args.models !== null &&
            "models" in args.models
              ? (args.models as { models: unknown }).models
              : args.models === undefined
                ? MODELS_PAYLOAD.models
                : {}
          );
          const served =
            typeof rawModels === "object" &&
            rawModels !== null &&
            !Array.isArray(rawModels)
              ? Object.keys(rawModels)
              : [];
          if (
            args.rejectUnservedModels === true &&
            !served.includes(String(body.model))
          ) {
            send(400, {
              error: {
                code: 400,
                message: `Model '${String(body.model)}' is not available for the current authentication method.`,
                status: "INVALID_ARGUMENT",
              },
            });
            return;
          }
          const outcome = args.stream(bearer);
          if (outcome.status !== 200 || method === "generateContent") {
            send(outcome.status, outcome.body, outcome.headers);
            return;
          }
          response.statusCode = 200;
          response.setHeader("content-type", "text/event-stream");
          for (const chunk of outcome.sse ?? [
            `data: ${JSON.stringify(outcome.body)}\r\n\r\n`,
          ])
            response.write(chunk);
          response.end();
        } else send(404, { error: { status: "NOT_FOUND" } });
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Fake Google did not bind a port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const QUOTA_BODY = {
  error: {
    code: 429,
    message: "Quota exceeded for this account.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "QUOTA_EXHAUSTED",
        metadata: { quotaResetDelay: "3600s" },
      },
    ],
  },
};

const CAPACITY_BODY = {
  error: {
    code: 429,
    message: "No capacity available for this model.",
    status: "RESOURCE_EXHAUSTED",
    details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }],
  },
};

const OK_BODY = { response: { candidates: [] } };

const MODELS_PAYLOAD = {
  models: {
    "gemini-4-carbon-high": { displayName: "Gemini 4 Carbon (High)", maxTokens: 1048576 },
    "gemini-3.8-flash": { displayName: "Gemini 3.8 Flash" },
    "gemini-orchestrator": { displayName: "Gemini Orchestrator" },
    "claude-opus-4-6": { displayName: "Claude Opus 4.6" },
    "gemini-retired": { displayName: "Retired", disabled: true },
    "gpt-oss-120b": { displayName: "GPT-OSS" },
  },
  agentModelSorts: [
    {
      groups: [
        { modelIds: ["gemini-orchestrator", "claude-opus-4-6", "gemini-4-carbon-high"] },
        { modelIds: ["gemini-retired", "gemini-3.8-flash", "gpt-oss-120b", "gemini-orchestrator"] },
      ],
    },
  ],
};

const TRANSPORT_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "connection",
  "content-length",
  "host",
  "sec-fetch-mode",
  "transfer-encoding",
]);

async function createGeminiFixture(
  google: { url: string },
  homes: Record<string, ImportedGeminiCredentials>,
  options: {
    withCodex?: boolean;
    hostWorker?: "current" | "old";
    kv?: Record<string, unknown>;
    loginControl?: string;
    loginTimeoutMs?: number;
    loginStartupTimeoutMs?: number;
    runtimeGate?: Promise<void>;
    now?: () => number;
    dataDir?: string;
  } = {},
) {
  const dataDir =
    options.dataDir ?? (await mkdtemp(path.join(tmpdir(), "bb-account-pool-gemini-")));
  const hostDataDir = await tempDir("bb-host-worker-");
  const requestedHomes: Array<string | undefined> = [];
  const host = createAccountPoolTestHost({
    pluginId: "account-pool",
    dataDir,
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "One" }] },
      threads: {
        events: { list: async () => [] },
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ id: threadId }),
      },
      system: { providerStates: async () => ({ providers: [] }) },
      plugins: {
        list: async () => ({ plugins: [{ id: "account-pool", enabled: true }] }),
        getSettings: async () => ({ ok: true as const, schema: {}, values: {} }),
      },
    },
    experimental_callHostRpc: async (call) => {
      if (call.method === "writeGeminiHome" || call.method === "pruneGeminiHomes") {
        if (options.hostWorker === "old")
          throw new Error(`unknown host rpc method "${call.method}"`);
      }
      if (call.method === "writeGeminiHome") {
        const input = call.input as { key: string };
        return {
          home: await writeGeminiHome({ dataDir: hostDataDir, key: input.key }),
        };
      }
      if (call.method === "pruneGeminiHomes") {
        const input = call.input as { keep: string[] };
        return {
          removed: await pruneGeminiHomes({ dataDir: hostDataDir, keep: input.keep }),
        };
      }
      throw new Error("This fixture has no Artifact proxy.");
    },
  });
  await host.bb.storage.kv.set("config", {
    anthropicUpstreamBaseUrl: google.url,
    codexUpstreamBaseUrl: google.url,
  });
  for (const [key, value] of Object.entries(options.kv ?? {}))
    await host.bb.storage.kv.set(key, value);
  const pluginFactory = () =>
    createAccountPoolPlugin({
      ...(options.now === undefined ? {} : { now: options.now }),
      usageUrl: "data:application/json,{}",
      codexRefreshUrl: `${google.url}/oauth`,
      codexUsageUrl: `${google.url}/usage`,
      ...(options.withCodex === true
        ? {
            importCodexCredentials: async () => ({
              accessToken: "codex-fake-access",
              refreshToken: "codex-fake-refresh",
              idToken: "codex-fake-id",
              accountId: "chatgpt-account-fake",
              planType: null,
              email: "codex@example.com",
              expiresAt: Date.now() + 3_600_000,
            }),
          }
        : {}),
      geminiRefreshUrl: `${google.url}/token`,
      geminiUserinfoUrl: `${google.url}/userinfo`,
      geminiRuntimeUserAgent: async () =>
        "antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
      geminiUpstreamBaseUrls: {
        prod: `${google.url}/prod`,
        daily: `${google.url}/daily`,
      },
      ...(options.loginControl === undefined
        ? {}
        : {
            resolveGeminiRuntime: async () => {
              await options.runtimeGate;
              return {
                command: process.execPath,
                args: [FAKE_RUNTIME, options.loginControl as string],
              };
            },
            geminiLoginBrowser: {
              command: process.execPath,
              args: [FAKE_CHROME, options.loginControl],
            },
            ...(options.loginTimeoutMs === undefined
              ? {}
              : { geminiLoginTimeoutMs: options.loginTimeoutMs }),
            ...(options.loginStartupTimeoutMs === undefined
              ? {}
              : { geminiLoginStartupTimeoutMs: options.loginStartupTimeoutMs }),
          }),
      importGeminiCredentials: async (home?: string) => {
        requestedHomes.push(home);
        const found = home === undefined ? undefined : homes[home];
        if (found !== undefined) return found;
        const written =
          home === undefined
            ? null
            : await fs
                .readFile(path.join(home, "antigravity-acp", "acp_token.json"), "utf8")
                .catch(() => null);
        if (written === null) throw new Error("no fake login for that home");
        return creds((JSON.parse(written) as { access: string }).access);
      },
    });
  await pluginFactory()(host.bb);
  const service = host.harness.behavior.runService("hub");
  let stopped: Promise<void> | null = null;
  const stop = () =>
    (stopped ??= (async () => {
      service.controller.abort();
      await service.done;
      await host.harness.lifecycle.dispose();
    })());
  cleanups.push(async () => {
    await stop();
    if (options.dataDir === undefined)
      await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  await vi.waitFor(
    async () => {
      expect(
        statusSchema.parse(await host.harness.behavior.callRpc("status.get", null))
          .accepting,
      ).toBe(true);
    },
    { timeout: 20_000 },
  );
  const secretDir = path.join(host.bb.storage.experimental_directory(), "accounts");
  const restart = async (kvOverrides: Record<string, unknown> = {}) => {
    service.controller.abort();
    await service.done;
    for (const [key, value] of Object.entries(kvOverrides))
      await host.bb.storage.kv.set(key, value);
    const reloaded = await host.harness.lifecycle.reload(pluginFactory());
    reloaded.bb.storage.database().pragma("synchronous = OFF");
    const nextService = reloaded.harness.behavior.runService("hub");
    let nextStopped: Promise<void> | null = null;
    const stopNext = () =>
      (nextStopped ??= (async () => {
        nextService.controller.abort();
        await nextService.done;
        await reloaded.harness.lifecycle.dispose();
      })());
    cleanups.push(stopNext);
    await vi.waitFor(
      async () => {
        expect(
          statusSchema.parse(
            await reloaded.harness.behavior.callRpc("status.get", null),
          ).accepting,
        ).toBe(true);
      },
      { timeout: 20_000 },
    );
    return {
      host: reloaded,
      requestedHomes,
      dataDir,
      hostDataDir,
      secretDir: path.join(reloaded.bb.storage.experimental_directory(), "accounts"),
      stop: stopNext,
    };
  };
  return { host, requestedHomes, dataDir, hostDataDir, secretDir, stop, restart };
}

function creds(access: string): ImportedGeminiCredentials {
  return {
    refreshToken: `refresh-${access}`,
    client: CLIENT,
    projectId: null,
    source: { kind: "keychain", service: "gemini", account: "antigravity-acp" },
    storedExpiresAt: null,
  };
}

type GeminiHost = Awaited<ReturnType<typeof createGeminiFixture>>["host"];

function resolveGeminiEnv(host: GeminiHost, threadId: string | null = THREAD) {
  return host.harness.behavior.resolveProviderEnv(GEMINI_PROVIDER_ID, {
    threadId,
    projectId: threadId === null ? null : "project-one",
    hostId: "host-one",
  });
}

const GENERATE_ROUTE =
  "/gemini/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent";

async function geminiEnv(host: GeminiHost, threadId = THREAD) {
  const entries = await resolveGeminiEnv(host, threadId);
  const byName = new Map(entries.map((entry) => [entry.name, entry.value]));
  const home = byName.get("GEMINI_HOME");
  const token = byName.get("AGY_GATEWAY_API_KEY");
  if (typeof home !== "string" || typeof token !== "string")
    throw new Error("Gemini env missing.");
  return { token, home, byName, entries };
}

function runtimeCall(
  host: GeminiHost,
  token: string,
  options: { method?: "GET" | "POST"; path?: string; body?: unknown; userAgent?: string } = {},
) {
  const method = options.method ?? "POST";
  const response = host.harness.behavior.fetchHttp(method, options.path ?? `${GENERATE_ROUTE}?alt=sse`, {
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": options.userAgent ?? RUNTIME_UA,
    },
    ...(method === "GET"
      ? {}
      : { body: JSON.stringify(options.body ?? { contents: [], sessionId: "s" }) }),
  });
  upstreams.push(async () => {
    const settled = await response.catch(() => null);
    if (settled !== null && !settled.bodyUsed) await settled.body?.cancel();
  });
  return response;
}

async function addGemini(host: GeminiHost, home: string, priority: number) {
  return (await host.harness.behavior.callRpc("account.add", {
    provider: "gemini",
    source: { kind: "import", home },
    label: null,
    priority,
  })) as { id: string };
}

describe("Gemini account pool", () => {
  async function twoAccounts(
    stream: StreamBehavior,
    fractions: Record<string, number> = {},
    extraBuckets?: unknown[],
    quotaBuckets?: unknown[],
  ) {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a", "tok-b": "proj-b" },
      quotaFraction: fractions,
      ...(extraBuckets === undefined ? {} : { extraBuckets }),
      ...(quotaBuckets === undefined ? {} : { quotaBuckets }),
      stream,
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/a": creds("tok-a"),
      "/homes/b": creds("tok-b"),
    });
    const a = await addGemini(fixture.host, "/homes/a", 0);
    const b = await addGemini(fixture.host, "/homes/b", 100);
    const env = await geminiEnv(fixture.host);
    const post = (sessionId = "session-1", token = env.token) =>
      runtimeCall(fixture.host, token, { body: { contents: [], sessionId } });
    return { google, fixture, env, post, ids: { a: a.id, b: b.id } };
  }

  it("adds accounts from separate homes and records each one's email and project", async () => {
    const { google, fixture } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    expect(fixture.requestedHomes).toEqual(["/homes/a", "/homes/b"]);
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const gemini = status.accounts.filter((account) => account.provider === "gemini");
    expect(gemini.map((account) => account.email).sort()).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
    expect(
      google.calls.filter((call) => call.method === "token").map((call) => call.bearer).sort(),
    ).toEqual(["refresh-tok-a", "refresh-tok-b"]);
    expect(
      [...new Set(google.calls.filter((call) => call.method === "loadCodeAssist").map((call) => call.bearer))].sort(),
    ).toEqual(["tok-a", "tok-b"]);
    await expect(addGemini(fixture.host, "/homes/a", 5)).rejects.toThrow();
  });

  it("refuses an import whose Google email cannot be read, so a login never enters twice", async () => {
    const google = await startGoogle({
      projects: { "tok-noemail": "proj-n", "tok-a": "proj-a" },
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/n": creds("tok-noemail"),
      "/homes/a": creds("tok-a"),
    });
    const secretFiles = () => accountSecretFiles(fixture.secretDir);
    for (let attempt = 0; attempt < 2; attempt += 1)
      await expect(addGemini(fixture.host, "/homes/n", attempt)).rejects.toThrow(
        /could not read this Google account's email/u,
      );
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    expect(status.accounts.filter((account) => account.provider === "gemini")).toEqual([]);
    expect(await fixture.host.bb.storage.kv.get("accounts:gemini:v1")).toBeUndefined();
    expect(google.calls.filter((call) => call.method === "loadCodeAssist")).toEqual([]);
    expect(await secretFiles()).toEqual([]);
    await addGemini(fixture.host, "/homes/a", 0);
    expect(await secretFiles()).toHaveLength(1);
  });

  it("fails over across three accounts and lands on the third one's project", async () => {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a", "tok-b": "proj-b", "tok-c": "proj-c" },
      quotaFraction: {},
      stream: (bearer) =>
        bearer === "tok-c"
          ? { status: 200, body: OK_BODY }
          : { status: 429, body: QUOTA_BODY },
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/a": creds("tok-a"),
      "/homes/b": creds("tok-b"),
      "/homes/c": creds("tok-c"),
    });
    for (const [home, priority] of [
      ["/homes/a", 100],
      ["/homes/b", 200],
      ["/homes/c", 300],
    ] as const)
      await addGemini(fixture.host, home, priority);
    const env = await geminiEnv(fixture.host);
    const response = await runtimeCall(fixture.host, env.token, {
      body: { contents: [], sessionId: "s3" },
    });
    expect(response.status).toBe(200);
    const stream = google.calls.filter((call) => call.method === "streamGenerateContent");
    expect(stream.map((call) => call.bearer)).toEqual(["tok-a", "tok-b", "tok-c"]);
    expect(stream.map((call) => call.project)).toEqual(["proj-a", "proj-b", "proj-c"]);
  });

  it("adds an account from the CLI with --home", async () => {
    const google = await startGoogle({
      projects: { "tok-c": "proj-c" },
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/c": creds("tok-c"),
    });
    const added = await fixture.host.harness.behavior.runCli([
      "account",
      "add",
      "--provider",
      "gemini",
      "--import",
      "--home",
      "/homes/c",
    ]);
    expect(added.exitCode).toBe(0);
    expect(fixture.requestedHomes).toEqual(["/homes/c"]);
    const listed = await fixture.host.harness.behavior.runCli(["account", "list"]);
    expect(listed.stdout).toContain("gemini");
    const login = await fixture.host.harness.behavior.runCli([
      "account",
      "add",
      "--provider",
      "gemini",
      "--login",
    ]);
    expect(login.exitCode).not.toBe(0);
    expect(login.stderr).toContain("No antigravity-acp agent is configured");
  });

  it("dry-runs a Gemini import from the CLI without adding or onboarding anything", async () => {
    const google = await startGoogle({
      projects: { "tok-c": "proj-c" },
      quotaFraction: {},
      groups: [
        {
          displayName: "Claude and GPT models",
          buckets: [{ displayName: "Weekly Limit Remaining", remainingFraction: 0 }],
        },
        {
          displayName: "Gemini Models",
          buckets: [
            {
              bucketId: "weekly",
              displayName: "Weekly Limit Remaining",
              remainingFraction: 0.6,
              resetTime: "2100-01-02T00:00:00Z",
            },
            { bucketId: "daily", remainingFraction: 0, disabled: true },
          ],
        },
      ],
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/c": creds("tok-c"),
    });
    const probe = await fixture.host.harness.behavior.runCli([
      "account",
      "add",
      "--provider",
      "gemini",
      "--import",
      "--dry-run",
      "--home",
      "/homes/c",
    ]);
    expect(probe.exitCode).toBe(0);
    const lines = probe.stdout.split("\n");
    expect(lines[3]).toMatch(/^refreshed token expires: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
    expect([...lines.slice(0, 3), ...lines.slice(4)]).toEqual([
      "credential: keychain",
      "oauth client: ...xyz9q7 (from the sign-in)",
      "stored expiry: absent",
      "request user-agent: antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
      "daily: answered; current=none, paid=none, allowed=none, ineligible=none; project: yes",
      "prod: not-loaded",
      "would import: project from daily, serves on daily",
      "quota summary: answered, 1 window",
      "quota bucket: group=none; id=gemini-4-neon; name=none; remaining=1; resets=2100-01-01T00:00:00Z; disabled=no; slot=primary",
      "quota bucket: group=Claude and GPT models; id=none; name=Weekly Limit Remaining; remaining=0; resets=unknown; disabled=no; slot=skipped",
      "quota bucket: group=Gemini Models; id=weekly; name=Weekly Limit Remaining; remaining=0.6; resets=2100-01-02T00:00:00Z; disabled=no; slot=primary",
      "quota bucket: group=Gemini Models; id=daily; name=none; remaining=0; resets=unknown; disabled=yes; slot=skipped",
      "",
    ]);
    for (const secret of ["proj-c", "tok-c", "refresh-tok-c", CLIENT.clientId, CLIENT.clientSecret, "fakeagyclient"])
      expect(`${probe.stdout}${probe.stderr}`).not.toContain(secret);
    expect(
      google.calls
        .filter((call) => call.endpoint !== undefined)
        .map((call) => [call.method, call.endpoint]),
    ).toEqual([
      ["loadCodeAssist", "daily"],
      ["retrieveUserQuotaSummary", "daily"],
    ]);
    const listed = await fixture.host.harness.behavior.runCli(["account", "list"]);
    expect(listed.stdout).not.toContain("gemini");
    const rejected = await fixture.host.harness.behavior.runCli([
      "account",
      "add",
      "--provider",
      "claude",
      "--import",
      "--dry-run",
    ]);
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stderr).toContain("--dry-run works only with --provider gemini --import.");
  });

  it.each([
    {
      kind: "file" as const,
      source: { kind: "file" as const, path: "/homes/d/leak-path-d/acp_token.json" },
      hidden: ["leak-path-d"],
    },
    {
      kind: "keychain" as const,
      source: {
        kind: "keychain" as const,
        service: "leak-keychain-service-d",
        account: "leak-keychain-account-d",
      },
      hidden: ["leak-keychain-service-d", "leak-keychain-account-d"],
    },
  ])("prints and returns no email, token, project id or $kind location in the dry run", async ({ kind, source, hidden }) => {
    const google = await startGoogle({
      projects: { "tok-d": "proj-d" },
      quotaFraction: {},
      groups: [
        {
          displayName: "Gemini Models",
          leakGroupField: "leak-group-field-d",
          buckets: [
            {
              bucketId: "weekly",
              remainingFraction: 0.5,
              description: "leak-bucket-description-d",
              window: "leak-bucket-window-d",
              remainingAmount: "leak-bucket-amount-d",
            },
          ],
        },
      ],
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/d": { ...creds("tok-d"), source },
    });
    const printed = await fixture.host.harness.behavior.runCli([
      "account",
      "add",
      "--provider",
      "gemini",
      "--import",
      "--dry-run",
      "--home",
      "/homes/d",
    ]);
    expect(printed.exitCode).toBe(0);
    const payload = JSON.stringify(
      await fixture.host.harness.behavior.callRpc("account.probeImport", {
        provider: "gemini",
        home: "/homes/d",
      }),
    );
    const text = `${printed.stdout}${printed.stderr}`;
    for (const hiddenValue of [
      "d@example.com",
      "tok-d",
      "refresh-tok-d",
      "proj-d",
      "leak-group-field-d",
      "leak-bucket-description-d",
      "leak-bucket-window-d",
      "leak-bucket-amount-d",
      ...hidden,
    ]) {
      expect(text).not.toContain(hiddenValue);
      expect(payload).not.toContain(hiddenValue);
    }
    const lines = printed.stdout.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      `credential: ${kind}`,
      "oauth client: ...xyz9q7 (from the sign-in)",
      "stored expiry: absent",
    ]);
    expect(lines[3]).toMatch(/^refreshed token expires: \d{4}-\d\d-\d\dT/u);
    expect(lines[4]).toBe(
      "request user-agent: antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
    );
    const unloaded = {
      currentTier: null,
      paidTier: null,
      allowedTiers: [],
      ineligibleTiers: [],
    };
    expect(JSON.parse(payload)).toEqual({
      provider: "gemini",
      credential: {
        source: kind,
        clientIdSuffix: "xyz9q7",
        clientSource: "own",
        storedExpiresAt: null,
        accessTokenExpiresAt: expect.any(Number),
      },
      userAgent: "antigravity/acp/1.5.0 (aidev_client; os_type=darwin; arch=arm64)",
      endpoints: [
        { endpoint: "daily", status: "answered", ...unloaded, projectPresent: true },
        { endpoint: "prod", status: "not-loaded", ...unloaded, projectPresent: false },
      ],
      wouldUse: { kind: "project", loadedFrom: "daily", servesOn: "daily" },
      quota: {
        kind: "answered",
        windows: 1,
        buckets: [
          {
            group: null,
            bucketId: "gemini-4-neon",
            displayName: null,
            remainingFraction: 1,
            resetTime: "2100-01-01T00:00:00Z",
            disabled: false,
            window: null,
            slot: "primary",
          },
          {
            group: "Gemini Models",
            bucketId: "weekly",
            displayName: null,
            remainingFraction: 0.5,
            resetTime: null,
            disabled: false,
            window: "weekly",
            slot: "primary",
          },
        ],
      },
    });
    expect(lines.filter((line) => line.startsWith("quota bucket: "))).toEqual([
      "quota bucket: group=none; id=gemini-4-neon; name=none; remaining=1; resets=2100-01-01T00:00:00Z; disabled=no; slot=primary",
      "quota bucket: group=Gemini Models; id=weekly; name=none; remaining=0.5; resets=unknown; disabled=no; slot=primary",
    ]);
  });

  it("signs a Google account in with --login, adds it, and refuses the same email twice", async () => {
    const google = await startGoogle({
      projects: { "tok-c": "proj-c", "tok-d": "proj-d" },
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const control = await tempDir("bb-gemini-login-control-");
    const fixture = await createGeminiFixture(
      google,
      { "/homes/c": creds("tok-c") },
      { loginControl: control },
    );
    const cli = fixture.host.harness.behavior;
    const signIn = async (access: string, extra: string[] = []) => {
      await fs.rm(path.join(control, "approve"), { force: true });
      await fs.rm(path.join(control, "browser.json"), { force: true });
      await fs.writeFile(
        path.join(control, "config.json"),
        JSON.stringify({ version: "1.5.0", token: { access } }),
      );
      const running = cli.runCli([
        "account",
        "add",
        "--provider",
        "gemini",
        "--login",
        ...extra,
      ]);
      await waitForFile(path.join(control, "browser.json"));
      await fs.writeFile(path.join(control, "approve"), "");
      return running;
    };

    const added = await signIn("tok-d", ["--label", "ultra-d", "--priority", "7"]);
    expect(added.exitCode).toBe(0);
    expect(added.stdout).toContain(
      "Signed in through a separate, temporary Chrome profile (not your own Chrome profile), opened on https://accounts.google.com/",
    );
    expect(added.stdout).toMatch(/\nAdded ultra-d \(/u);
    expect(added.stdout).toContain("the temporary profile and sign-in folder were deleted");
    const browser = JSON.parse(
      await fs.readFile(path.join(control, "browser.json"), "utf8"),
    ) as { args: string[]; pid: number };
    expect(browser.args).toContain("--use-mock-keychain");
    expect(isAlive(browser.pid)).toBe(false);

    await cli.runCli(["account", "add", "--provider", "gemini", "--import", "--home", "/homes/c"]);
    const duplicate = await signIn("tok-c");
    expect(duplicate.exitCode).not.toBe(0);
    expect(duplicate.stderr).toContain("already in the account pool");

    const listed = JSON.parse(
      (await cli.runCli(["account", "list", "--json"])).stdout,
    ) as { accounts: Array<{ provider: string; label: string; priority: number }> };
    const gemini = listed.accounts.filter((account) => account.provider === "gemini");
    expect(gemini).toHaveLength(2);
    expect(gemini.map((account) => account.label)).toContain("ultra-d");
    expect(gemini.find((account) => account.label === "ultra-d")?.priority).toBe(7);
    const loginRoot = path.join(fixture.dataDir, "plugins", "account-pool", "gemini-login");
    expect(await fs.readdir(loginRoot).catch(() => [])).toEqual([]);
  });

  it("returns at once and starts nothing when add --login is interrupted while the runtime is still being resolved", async () => {
    const google = await startGoogle({
      projects: {},
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const control = await tempDir("bb-gemini-login-control-");
    await fs.writeFile(
      path.join(control, "config.json"),
      JSON.stringify({ version: "1.5.0", token: { access: "tok-f" } }),
    );
    let resolved = false;
    let release = () => {};
    const runtimeGate = new Promise<void>((resolve) => {
      release = () => {
        resolved = true;
        resolve();
      };
    });
    const fixture = await createGeminiFixture(
      google,
      {},
      { loginControl: control, runtimeGate },
    );
    const cli = fixture.host.harness.behavior;
    const abort = new AbortController();
    const running = cli.runCli(["account", "add", "--provider", "gemini", "--login"], {
      signal: abort.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    abort.abort();
    const result = await running;
    expect(resolved).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("cancelled");

    release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await fs.readdir(control)).toEqual(["config.json"]);
    const loginRoot = path.join(fixture.dataDir, "plugins", "account-pool", "gemini-login");
    expect(await fs.readdir(loginRoot).catch(() => [])).toEqual([]);
    expect(await accountSecretFiles(fixture.secretDir)).toEqual([]);
    const listed = JSON.parse(
      (await cli.runCli(["account", "list", "--json"])).stdout,
    ) as { accounts: Array<{ provider: string }> };
    expect(listed.accounts.filter((account) => account.provider === "gemini")).toEqual([]);
  });

  for (const ending of ["interrupted", "timed out"] as const) {
    it(`adds nothing and leaves nothing behind when add --login is ${ending}`, async () => {
      const google = await startGoogle({
        projects: { "tok-e": "proj-e" },
        quotaFraction: {},
        stream: () => ({ status: 200, body: OK_BODY }),
      });
      upstreams.push(google.close);
      const control = await tempDir("bb-gemini-login-control-");
      await fs.writeFile(
        path.join(control, "config.json"),
        JSON.stringify({ version: "1.5.0", token: { access: "tok-e" } }),
      );
      const fixture = await createGeminiFixture(
        google,
        {},
        {
          loginControl: control,
          ...(ending === "timed out" ? { loginTimeoutMs: 300 } : {}),
        },
      );
      const cli = fixture.host.harness.behavior;
      const abort = new AbortController();
      const running = cli.runCli(
        ["account", "add", "--provider", "gemini", "--login", "--label", "never"],
        { signal: abort.signal },
      );
      await waitForFile(path.join(control, "browser.json"));
      if (ending === "interrupted") abort.abort();
      const result = await running;

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(
        "The temporary Chrome profile and sign-in folder were deleted.",
      );
      expect(result.stderr).toContain("https://accounts.google.com/");
      expect(result.stderr).not.toContain("tok-e");
      const listed = JSON.parse(
        (await cli.runCli(["account", "list", "--json"])).stdout,
      ) as { accounts: Array<{ provider: string }> };
      expect(listed.accounts.filter((account) => account.provider === "gemini")).toEqual([]);
      expect(await accountSecretFiles(fixture.secretDir)).toEqual([]);
      const loginRoot = path.join(fixture.dataDir, "plugins", "account-pool", "gemini-login");
      expect(await fs.readdir(loginRoot).catch(() => [])).toEqual([]);
      const browser = JSON.parse(
        await fs.readFile(path.join(control, "browser.json"), "utf8"),
      ) as { pid: number };
      const runtime = JSON.parse(
        await fs.readFile(path.join(control, "env.json"), "utf8"),
      ) as { pid: number };
      expect(isAlive(browser.pid)).toBe(false);
      expect(isAlive(runtime.pid)).toBe(false);
    });
  }

  it("adds nothing and leaves nothing behind when the sign-in window never opens", async () => {
    const google = await startGoogle({
      projects: { "tok-e": "proj-e" },
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const control = await tempDir("bb-gemini-login-control-");
    await fs.writeFile(
      path.join(control, "config.json"),
      JSON.stringify({ version: "1.5.0", token: { access: "tok-e" } }),
    );
    await fs.writeFile(path.join(control, "never-open"), "");
    const fixture = await createGeminiFixture(
      google,
      {},
      { loginControl: control, loginStartupTimeoutMs: 1_000 },
    );
    const cli = fixture.host.harness.behavior;
    const startedAt = Date.now();
    const result = await cli.runCli([
      "account",
      "add",
      "--provider",
      "gemini",
      "--login",
      "--label",
      "never",
    ]);
    const elapsed = Date.now() - startedAt;

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("The Gemini sign-in window did not open within");
    expect(result.stderr).not.toContain("tok-e");
    expect(elapsed).toBeGreaterThanOrEqual(1_000);
    expect(elapsed).toBeLessThan(8_000);
    const listed = JSON.parse(
      (await cli.runCli(["account", "list", "--json"])).stdout,
    ) as { accounts: Array<{ provider: string }> };
    expect(listed.accounts.filter((account) => account.provider === "gemini")).toEqual([]);
    expect(await accountSecretFiles(fixture.secretDir)).toEqual([]);
    const loginRoot = path.join(fixture.dataDir, "plugins", "account-pool", "gemini-login");
    expect(await fs.readdir(loginRoot).catch(() => [])).toEqual([]);
    await expect(fs.access(path.join(control, "browser.json"))).rejects.toThrow();
    const stuck = JSON.parse(
      await fs.readFile(path.join(control, "stuck-browser.json"), "utf8"),
    ) as { pid: number };
    const runtime = JSON.parse(
      await fs.readFile(path.join(control, "env.json"), "utf8"),
    ) as { pid: number };
    expect(isAlive(stuck.pid)).toBe(false);
    expect(isAlive(runtime.pid)).toBe(false);
  });

  it("points antigravity-acp at the hub with env only, through a home that holds no credential", async () => {
    const { env, fixture } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    expect(env.entries.map((entry) => entry.name).sort()).toEqual([
      "AGY_ACP_ENABLE_GATEWAY_AUTH",
      "AGY_ACP_FORCE_FILE_STORAGE",
      "AGY_GATEWAY_API_KEY",
      "AGY_GATEWAY_URL",
      "BB_ACCOUNT_POOL_PARENT_TOKEN",
      "BB_ACCOUNT_POOL_PARENT_URL",
      "GEMINI_HOME",
    ]);
    expect(env.byName.get("AGY_ACP_FORCE_FILE_STORAGE")).toBe("1");
    expect(env.byName.get("AGY_ACP_ENABLE_GATEWAY_AUTH")).toBe("1");
    expect(env.byName.get("AGY_GATEWAY_URL")).toEqual({
      serverPath: "/api/v1/plugins/account-pool/http/gemini",
    });
    expect(env.home).toBe(path.join(fixture.hostDataDir, "gemini-homes", THREAD));
    const runtimeDir = path.join(env.home, "antigravity-acp");
    expect(await fs.readdir(runtimeDir)).toEqual(["settings.json"]);
    const written = await fs.readFile(path.join(runtimeDir, "settings.json"), "utf8");
    expect(JSON.parse(written)).toEqual({ auth: { type: "gateway" } });
    for (const secret of ["tok-a", "tok-b", "refresh-tok", CLIENT.clientSecret, env.token])
      expect(written).not.toContain(secret);
    expect(JSON.stringify(env.entries)).not.toMatch(/tok-a|tok-b|refresh-tok|agy-secret/u);
    await expect(
      fixture.host.harness.behavior.resolveProviderEnvHealth(GEMINI_PROVIDER_ID, {
        hostId: "host-one",
      }),
    ).resolves.toMatchObject({ label: "Proxied" });
  });

  it("gives the runtime only the hub to call, and never sends the hub token to Google", async () => {
    const { env, fixture, google, post } = await twoAccounts(() => ({
      status: 200,
      body: OK_BODY,
    }));
    for (const threadId of [THREAD, null]) {
      const entries = await resolveGeminiEnv(fixture.host, threadId);
      for (const entry of entries) {
        if (typeof entry.value === "string")
          expect(entry.value).not.toMatch(/^[a-z]+:\/\//iu);
        else
          expect(entry.value.serverPath).toMatch(
            /^\/api\/v1\/plugins\/account-pool\/http(?:\/|$)/u,
          );
      }
    }
    await (await post()).text();
    await (
      await runtimeCall(fixture.host, env.token, {
        path: "/gemini/v1beta/models/gemini-3.1-pro-preview:generateContent",
      })
    ).text();
    await (
      await runtimeCall(fixture.host, env.token, { method: "GET", path: "/gemini/v1beta/models" })
    ).text();
    await (
      await runtimeCall(fixture.host, env.token, { method: "GET", path: "/gemini/v1/models" })
    ).text();
    const served = google.calls.filter((call) => call.endpoint !== undefined);
    expect(served.map((call) => call.method)).toEqual(
      expect.arrayContaining(["streamGenerateContent", "generateContent", "fetchAvailableModels"]),
    );
    for (const call of google.calls) {
      expect(call.bearer).not.toBe(env.token);
      expect(JSON.stringify(call.body ?? null)).not.toContain(env.token);
    }
  });

  it("still lists the account's models, gemini-4-neon included, once its quota is exhausted", async () => {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: { "tok-a": 0 },
      models: {
        models: {
          "gemini-4-neon": { displayName: "Gemini 4 Neon" },
          "gemini-3.1-pro-preview": { displayName: "Gemini 3.1 Pro" },
        },
      },
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/a": creds("tok-a"),
    });
    const added = await addGemini(fixture.host, "/homes/a", 0);
    await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
      accountId: added.id,
    });
    const env = await geminiEnv(fixture.host);
    for (const route of ["/gemini/v1beta/models", "/gemini/v1/models"]) {
      const listed = await runtimeCall(fixture.host, env.token, {
        method: "GET",
        path: route,
      });
      expect(listed.status).toBe(200);
      expect(await listed.text()).toContain("gemini-4-neon");
    }
    const turn = await runtimeCall(fixture.host, env.token, {
      body: { contents: [], sessionId: "s-out" },
    });
    expect(turn.status).toBe(429);
    await turn.text();
    expect(
      google.calls.filter((call) => call.method === "streamGenerateContent"),
    ).toEqual([]);
  });

  it("sends a turn as the runtime's own Code Assist call and unwraps the stream", async () => {
    const { google, post } = await twoAccounts(() => ({
      status: 200,
      body: OK_BODY,
      sse: [
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]},"traceId":"t1"}\r\n\r\n',
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"lo"}]}}],"usageMetadata":{"totalTokenCount":3}}}\r\n\r\n',
      ],
    }));
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(sseData(await response.text())).toEqual([
      { candidates: [{ content: { parts: [{ text: "Hel" }] } }] },
      {
        candidates: [{ content: { parts: [{ text: "lo" }] } }],
        usageMetadata: { totalTokenCount: 3 },
      },
    ]);
    const [call, ...rest] = google.calls.filter(
      (entry) => entry.method === "streamGenerateContent",
    );
    expect(rest).toEqual([]);
    expect(call?.url).toBe("/daily/v1internal:streamGenerateContent?alt=sse");
    expect(call?.body).toEqual({
      model: "gemini-3.1-pro-preview",
      project: "proj-a",
      request: { contents: [], sessionId: "session-1" },
    });
    expect(call?.userAgent).toBe(UPSTREAM_UA);
    expect(call?.headerNames?.filter((name) => !TRANSPORT_HEADERS.has(name))).toEqual([
      "authorization",
      "content-type",
      "user-agent",
    ]);
  });

  it("joins a mapped model back and unwraps a unary reply", async () => {
    const { google, fixture, env } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    const response = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-carbon:generateContent",
      body: {
        contents: [],
        generationConfig: { thinkingConfig: { thinkingLevel: "high", includeThoughts: true } },
      },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(OK_BODY.response);
    const call = google.calls.find((entry) => entry.method === "generateContent");
    expect(call?.url).toBe("/daily/v1internal:generateContent");
    expect(call?.body).toEqual({
      model: "gemini-4-carbon-high",
      project: "proj-a",
      request: {
        contents: [],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      },
    });
  });

  it("lists the routed account's Gemini models in both shapes and routes each new id", async () => {
    const { google, fixture, env } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    const newModel = "/gemini/v1beta/models/gemini-orchestrator:streamGenerateContent";
    await expect(runtimeCall(fixture.host, env.token, { path: newModel })).rejects.toThrow(
      /no http route/u,
    );
    const v1beta = await runtimeCall(fixture.host, env.token, {
      method: "GET",
      path: "/gemini/v1beta/models?pageSize=1000",
    });
    expect(v1beta.status).toBe(200);
    expect(await v1beta.json()).toEqual({
      models: [
        {
          name: "models/gemini-orchestrator",
          displayName: "Gemini Orchestrator",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
        {
          name: "models/gemini-4-carbon",
          displayName: "Gemini 4 Carbon",
          inputTokenLimit: 1048576,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
        {
          name: "models/gemini-4-carbon-high",
          displayName: "Gemini 4 Carbon (High)",
          inputTokenLimit: 1048576,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
        {
          name: "models/gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
      ],
    });
    const v1 = await runtimeCall(fixture.host, env.token, {
      method: "GET",
      path: "/gemini/v1/models",
    });
    expect(await v1.json()).toEqual({
      object: "list",
      data: [
        { id: "gemini-orchestrator", object: "model" },
        { id: "gemini-4-carbon", object: "model" },
        { id: "gemini-4-carbon-high", object: "model" },
        { id: "gemini-3.8-flash", object: "model" },
      ],
    });
    const lists = google.calls.filter((call) => call.method === "fetchAvailableModels");
    expect(lists.map((call) => [call.bearer, call.body])).toEqual([
      ["tok-a", { project: "proj-a" }],
      ["tok-a", { project: "proj-a" }],
    ]);
    const routed = await runtimeCall(fixture.host, env.token, {
      path: `${newModel}?alt=sse`,
    });
    expect(routed.status).toBe(200);
    await routed.text();
  });

  it("keeps the ids each account served, and routes them after a restart with no model list", async () => {
    const { google, fixture, env, ids } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    await (
      await runtimeCall(fixture.host, env.token, { method: "GET", path: "/gemini/v1beta/models" })
    ).text();
    await vi.waitFor(async () => {
      expect(await fixture.host.bb.storage.kv.get("gemini-served-models:v1")).toEqual({
        [ids.a]: { served: ["gemini-orchestrator", "gemini-4-carbon-high", "gemini-3.8-flash"], aliases: ["gemini-4-carbon"] },
      });
    });

    const restarted = await createGeminiFixture(
      google,
      { "/homes/a": creds("tok-a") },
      {
        kv: {
          "gemini-served-models:v1": {
            [ids.a]: ["gemini-orchestrator"],
            "00000000-0000-4000-8000-000000000001": [
              "gemini-4-hydrogen-high",
              "gemini-4-hydrogen-xhigh",
              "gemini-pro-orchestrator",
              "gemini-pro-orchestrator-argon",
            ],
          },
        },
      },
    );
    await addGemini(restarted.host, "/homes/a", 0);
    const restartedEnv = await geminiEnv(restarted.host);
    const lists = google.calls.filter((call) => call.method === "fetchAvailableModels").length;
    for (const model of ["gemini-4-hydrogen-high", "gemini-pro-orchestrator-argon", "gemini-orchestrator"]) {
      const response = await runtimeCall(restarted.host, restartedEnv.token, {
        path: `/gemini/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      });
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(google.calls.filter((call) => call.method === "fetchAvailableModels")).toHaveLength(lists);
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => (call.body as { model: string }).model)
        .slice(-3),
    ).toEqual(["gemini-4-hydrogen-high", "gemini-pro-orchestrator-argon", "gemini-orchestrator"]);
  });

  it("refuses an unsupported runtime by name, never forwarding it, and clears once 1.5.0 calls", async () => {
    const { google, fixture, env } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    const health = () =>
      fixture.host.harness.behavior.resolveProviderEnvHealth(GEMINI_PROVIDER_ID, {
        hostId: "host-one",
      });
    const refused = await runtimeCall(fixture.host, env.token, {
      userAgent: RUNTIME_UA.replace("acp/1.5.0", "acp/1.6.0"),
    });
    expect(refused.status).toBe(400);
    const reason =
      "Gemini routing is not available: antigravity-acp 1.6.0 is installed, and the Account Pooler supports only 1.5.0.";
    expect(await refused.json()).toEqual({
      error: { code: 400, message: reason, status: "INVALID_ARGUMENT" },
    });
    await expect(health()).resolves.toEqual(
      expect.objectContaining({ label: "Not available", statusMessage: reason }),
    );
    const foreign = await runtimeCall(fixture.host, env.token, { userAgent: "curl/8.7.1" });
    expect(foreign.status).toBe(400);
    expect(
      google.calls.filter(
        (call) =>
          call.endpoint !== undefined &&
          !["loadCodeAssist", "retrieveUserQuotaSummary"].includes(call.method),
      ),
    ).toEqual([]);
    const accepted = await runtimeCall(fixture.host, env.token);
    expect(accepted.status).toBe(200);
    await accepted.text();
    await expect(health()).resolves.toMatchObject({ label: "Proxied" });
  });

  it("holds an account whose stream reports QUOTA_EXHAUSTED and fails the next request over", async () => {
    const { google, post, fixture } = await twoAccounts((bearer) =>
      bearer === "tok-a"
        ? {
            status: 200,
            body: null,
            sse: [
              'data: {"response":{"candidates":[{"content":{"parts":[{"text":"par"}]}}]}}\r\n\r\n',
              `data: ${JSON.stringify({ error: QUOTA_BODY.error })}\r\n\r\n`,
            ],
          }
        : { status: 200, body: OK_BODY },
    );
    const first = await post("session-mid");
    expect(first.status).toBe(200);
    expect(sseData(await first.text())).toEqual([
      { candidates: [{ content: { parts: [{ text: "par" }] } }] },
      { error: QUOTA_BODY.error },
    ]);
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const a = status.accounts.find((account) => account.email === "a@example.com");
    expect(a?.usageRestriction?.reason).toBe("quota_exhausted");
    const second = await post("session-mid");
    expect(sseData(await second.text())).toEqual([OK_BODY.response]);
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => [call.bearer, call.project]),
    ).toEqual([
      ["tok-a", "proj-a"],
      ["tok-b", "proj-b"],
    ]);
  });

  it("keeps an account out of quota when its usage refresh returns an unreadable quota summary", async () => {
    const { fixture, post, ids } = await twoAccounts(
      (bearer) =>
        bearer === "tok-a"
          ? { status: 429, body: QUOTA_BODY }
          : { status: 200, body: OK_BODY },
      {},
      [7],
    );
    expect((await post()).status).toBe(200);
    const before = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    ).accounts.find((account) => account.id === ids.a);
    await expect(
      fixture.host.harness.behavior.callRpc("account.refreshUsage", {
        accountId: ids.a,
      }),
    ).rejects.toThrow("Could not refresh account usage. Try again.");
    const cli = await fixture.host.harness.behavior.runCli([
      "account",
      "refresh",
      ids.a,
    ]);
    expect(cli.exitCode).not.toBe(0);
    expect(cli.stderr).toContain("Could not refresh account usage. Try again.");
    expect(cli.stdout).not.toContain("Refreshed usage");
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const a = status.accounts.find((account) => account.id === ids.a);
    expect(a?.usageRestriction?.reason).toBe("quota_exhausted");
    expect(a?.limitWindows).toEqual(before?.limitWindows);
    expect(a?.observedAt).toBe(before?.observedAt);
  });

  it.each([
    ["an exhausted account stays gated by its old quota", true],
    ["a usable account keeps sending with its old project", false],
  ] as const)(
    "after a failed project write, %s",
    async (_name, exhausted) => {
      const projects = { "tok-a": "proj-a" };
      const google = await startGoogle({
        projects,
        quotaFraction: {},
        stream: () =>
          exhausted
            ? { status: 429, body: QUOTA_BODY }
            : { status: 200, body: OK_BODY },
      });
      upstreams.push(google.close);
      const fixture = await createGeminiFixture(google, {
        "/homes/a": creds("tok-a"),
      });
      const a = await addGemini(fixture.host, "/homes/a", 0);
      const env = await geminiEnv(fixture.host);
      const post = (sessionId: string) =>
        runtimeCall(fixture.host, env.token, {
          body: { contents: [], sessionId },
        });
      const streamProjects = () =>
        google.calls
          .filter((call) => call.method === "streamGenerateContent")
          .map((call) => call.project);
      await post("session-1");
      const read = async () =>
        statusSchema
          .parse(await fixture.host.harness.behavior.callRpc("status.get", null))
          .accounts.find((account) => account.id === a.id);
      const before = await read();
      expect(before?.usageRestriction?.reason ?? null).toBe(
        exhausted ? "quota_exhausted" : null,
      );
      projects["tok-a"] = "proj-new";
      const kv = fixture.host.bb.storage.kv;
      const set = kv.set.bind(kv);
      const failing = vi
        .spyOn(kv, "set")
        .mockImplementation(async (key, value) => {
          if (JSON.stringify(value).includes("proj-new"))
            throw new Error("disk full");
          return set(key, value);
        });
      await expect(
        fixture.host.harness.behavior.callRpc("account.refreshUsage", {
          accountId: a.id,
        }),
      ).rejects.toThrow();
      failing.mockRestore();
      const after = await read();
      expect(after?.limitWindows).toEqual(before?.limitWindows);
      expect(after?.observedAt).toBe(before?.observedAt);
      expect(after?.usageRestriction).toEqual(before?.usageRestriction);
      const sent = streamProjects().length;
      const response = await post("session-2");
      expect(response.status).toBe(exhausted ? 429 : 200);
      expect(streamProjects().slice(sent)).toEqual(exhausted ? [] : ["proj-a"]);
      expect(streamProjects()).not.toContain("proj-new");
    },
  );

  describe("after a quota write fails once the project changed", () => {
    const setup = async () => {
      const projects = { "tok-a": "proj-a" };
      const google = await startGoogle({
        projects,
        quotaFraction: {},
        stream: () => ({ status: 200, body: OK_BODY }),
      });
      upstreams.push(google.close);
      const fixture = await createGeminiFixture(google, {
        "/homes/a": creds("tok-a"),
      });
      const a = await addGemini(fixture.host, "/homes/a", 0);
      const env = await geminiEnv(fixture.host);
      const post = (sessionId: string) =>
        runtimeCall(fixture.host, env.token, {
          body: { contents: [], sessionId },
        });
      const streamProjects = () =>
        google.calls
          .filter((call) => call.method === "streamGenerateContent")
          .map((call) => call.project);
      const read = async () =>
        statusSchema
          .parse(await fixture.host.harness.behavior.callRpc("status.get", null))
          .accounts.find((account) => account.id === a.id);
      await post("session-1");
      const database = fixture.host.bb.storage.database();
      const prepare = database.prepare.bind(database);
      const failWrite = (table: string, times = 1, skip = 0) => {
        let left = times;
        let skipped = skip;
        return vi.spyOn(database, "prepare").mockImplementation((sql: string) => {
          if (left > 0 && sql.includes(`INTO ${table}`)) {
            if (skipped > 0) {
              skipped -= 1;
              return prepare(sql);
            }
            left -= 1;
            throw new Error("disk full");
          }
          return prepare(sql);
        });
      };
      return { projects, google, fixture, a, post, streamProjects, read, failWrite };
    };

    it.each([
      ["pool_model_weekly", 0],
      ["account_quota", 1],
      ["account_quota", 0],
    ] as const)(
      "keeps the old project, quota and display, and sends the next request with the old project, when the %s write throws after %s earlier writes",
      async (table, skip) => {
        const { projects, fixture, a, post, streamProjects, read, failWrite } = await setup();
        const before = await read();
        projects["tok-a"] = "proj-new";
        const failing = failWrite(table, 1, skip);
        await expect(
          fixture.host.harness.behavior.callRpc("account.refreshUsage", {
            accountId: a.id,
          }),
        ).rejects.toThrow();
        failing.mockRestore();
        const after = await read();
        expect(after?.limitWindows).toEqual(before?.limitWindows);
        expect(after?.observedAt).toBe(before?.observedAt);
        expect(after?.usageRestriction).toEqual(before?.usageRestriction);
        const sent = streamProjects().length;
        const response = await post("session-2");
        expect(response.status).toBe(200);
        expect(streamProjects().slice(sent)).toEqual(["proj-a"]);
        expect(streamProjects()).not.toContain("proj-new");
      },
    );

    it("refuses requests while the commit, the restore and every later write failed, and serves again after the next successful refresh", async () => {
      const { projects, fixture, a, post, streamProjects, read, failWrite } = await setup();
      projects["tok-a"] = "proj-new";
      const kv = fixture.host.bb.storage.kv;
      const set = kv.set.bind(kv);
      let accountWrites = 0;
      const restoring = vi.spyOn(kv, "set").mockImplementation(async (key, value) => {
        if (JSON.stringify(value).includes("proj-a") && accountWrites > 0)
          throw new Error("restore failed");
        if (JSON.stringify(value).includes("proj-new")) accountWrites += 1;
        return set(key, value);
      });
      const failing = failWrite("account_quota", 99, 1);
      await expect(
        fixture.host.harness.behavior.callRpc("account.refreshUsage", {
          accountId: a.id,
        }),
      ).rejects.toThrow();
      failing.mockRestore();
      restoring.mockRestore();
      const sent = streamProjects().length;
      const refused = await post("session-2");
      expect(refused.status).not.toBe(200);
      expect(streamProjects().slice(sent)).toEqual([]);
      await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
        accountId: a.id,
      });
      expect((await read())?.usageRestriction ?? null).toBeNull();
      const served = await post("session-3");
      expect(served.status).toBe(200);
      expect(streamProjects().slice(sent)).toEqual(["proj-new"]);
    });
  });

  it("reports unknown-only quota buckets as a failed refresh through RPC and CLI", async () => {
    const { fixture, ids } = await twoAccounts(
      () => ({ status: 200, body: OK_BODY }),
      {},
      undefined,
      [{ bucketId: "future-model", remainingFraction: 0.2 }],
    );
    const before = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    ).accounts.find((account) => account.id === ids.a);

    await expect(
      fixture.host.harness.behavior.callRpc("account.refreshUsage", {
        accountId: ids.a,
      }),
    ).rejects.toThrow("Could not refresh account usage. Try again.");
    const cli = await fixture.host.harness.behavior.runCli([
      "account",
      "refresh",
      ids.a,
    ]);
    expect(cli.exitCode).not.toBe(0);
    expect(cli.stderr).toContain("Could not refresh account usage. Try again.");
    expect(cli.stdout).not.toContain("Refreshed usage");

    const after = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    ).accounts.find((account) => account.id === ids.a);
    expect(after?.limitWindows).toEqual(before?.limitWindows);
    expect(after?.observedAt).toBe(before?.observedAt);
  });

  it("serves from the first account with that account's project", async () => {
    const { google, post } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    const response = await post();
    expect(response.status).toBe(200);
    const stream = google.calls.filter((call) => call.method === "streamGenerateContent");
    expect(stream).toEqual([
      expect.objectContaining({ bearer: "tok-a", project: "proj-a" }),
    ]);
  });

  it("identifies as Antigravity and sends each account to the endpoint its tier is served on", async () => {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a", "tok-e": "proj-e" },
      gcpTos: ["tok-e"],
      quotaFraction: {},
      stream: (bearer) =>
        bearer === "tok-a"
          ? { status: 429, body: QUOTA_BODY }
          : { status: 200, body: OK_BODY },
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/a": creds("tok-a"),
      "/homes/e": creds("tok-e"),
    });
    await addGemini(fixture.host, "/homes/a", 0);
    await addGemini(fixture.host, "/homes/e", 100);
    const loads = google.calls.filter((call) => call.method === "loadCodeAssist");
    expect(loads.length).toBeGreaterThanOrEqual(2);
    expect(
      [...new Set(loads.map((call) => `${call.bearer} ${call.endpoint}`))].sort(),
    ).toEqual(["tok-a daily", "tok-e daily", "tok-e prod"]);
    for (const call of loads)
      expect(call.body).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    const env = await geminiEnv(fixture.host);
    const response = await runtimeCall(fixture.host, env.token, {
      body: { contents: [], sessionId: "ep" },
    });
    expect(response.status).toBe(200);
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => [call.bearer, call.endpoint]),
    ).toEqual([
      ["tok-a", "daily"],
      ["tok-e", "prod"],
    ]);
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    for (const account of status.accounts)
      await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
        accountId: account.id,
      });
    expect(
      [
        ...new Set(
          google.calls
            .filter((call) => call.method === "retrieveUserQuotaSummary")
            .map((call) => `${call.bearer} ${call.endpoint}`),
        ),
      ].sort(),
    ).toEqual(["tok-a daily", "tok-a prod", "tok-e daily", "tok-e prod"]);
  });

  it("reads a prod-served account's usage from the daily quota summary", async () => {
    const google = await startGoogle({
      projects: { "tok-e": "proj-e" },
      gcpTos: ["tok-e"],
      quotaFraction: { "tok-e": 0.4 },
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, {
      "/homes/e": creds("tok-e"),
    });
    const added = await addGemini(fixture.host, "/homes/e", 0);
    await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
      accountId: added.id,
    });
    const codeAssist = google.calls.filter((call) =>
      ["loadCodeAssist", "retrieveUserQuotaSummary"].includes(call.method),
    );
    expect(
      [...new Set(codeAssist.map((call) => `${call.method} ${call.endpoint}`))].sort(),
    ).toEqual([
      "loadCodeAssist daily",
      "loadCodeAssist prod",
      "retrieveUserQuotaSummary daily",
      "retrieveUserQuotaSummary prod",
    ]);
    const quotaCalls = codeAssist.filter(
      (call) => call.method === "retrieveUserQuotaSummary",
    );
    expect(quotaCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of quotaCalls) expect(call.project).toBe("proj-e");
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    expect(status.accounts).toHaveLength(1);
    expect(status.accounts[0]?.limitWindows[0]?.utilization).toBeCloseTo(0.6);
  });

  it("fails over on RESOURCE_EXHAUSTED and rewrites the project to the next account", async () => {
    const { google, post } = await twoAccounts((bearer) =>
      bearer === "tok-a"
        ? { status: 429, body: QUOTA_BODY }
        : { status: 200, body: OK_BODY },
    );
    const response = await post();
    expect(response.status).toBe(200);
    expect(sseData(await response.text())).toEqual([OK_BODY.response]);
    const stream = google.calls.filter((call) => call.method === "streamGenerateContent");
    expect(stream.map((call) => [call.bearer, call.project])).toEqual([
      ["tok-a", "proj-a"],
      ["tok-b", "proj-b"],
    ]);
    await (await post("session-2")).text();
    const after = google.calls.filter((call) => call.method === "streamGenerateContent");
    expect(after.slice(2).map((call) => call.bearer)).toEqual(["tok-b"]);
  });

  it("keeps an explicitly chosen account even when it is out of quota", async () => {
    const { google, fixture, ids } = await twoAccounts(() => ({ status: 429, body: QUOTA_BODY }));
    const configure =
      fixture.host.harness.registrations.hooks["experimental_thread.configure"];
    if (configure === null) throw new Error("configure hook missing");
    const pinned = "thr_pinned2345";
    await configure({
      thread: { id: pinned, providerId: GEMINI_PROVIDER_ID },
      data: { provider: "gemini", accountId: ids.b },
    });
    const env = await geminiEnv(fixture.host, pinned);
    const response = await runtimeCall(fixture.host, env.token, {
      body: { contents: [], sessionId: "p1" },
    });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual(QUOTA_BODY);
    expect(
      google.calls.filter((call) => call.method === "streamGenerateContent").map((call) => call.bearer),
    ).toEqual(["tok-b"]);
  });

  it("does not mark an account out of quota for Google-side model capacity", async () => {
    const { google, post, fixture } = await twoAccounts((bearer) =>
      bearer === "tok-a"
        ? { status: 429, body: CAPACITY_BODY }
        : { status: 200, body: OK_BODY },
    );
    expect((await post()).status).toBe(200);
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const a = status.accounts.find((account) => account.email === "a@example.com");
    expect(a?.usageRestriction ?? null).toBeNull();
    expect(
      google.calls.filter((call) => call.method === "streamGenerateContent")[0]?.bearer,
    ).toBe("tok-a");
  });

  describe("capacity 429 holds the account instead of waiting", () => {
    const capacity = (retryAfter: string) => ({
      status: 429,
      body: CAPACITY_BODY,
      headers: { "retry-after": retryAfter },
    });
    const timed = async <T,>(work: Promise<T>) => {
      const started = Date.now();
      const value = await Promise.race([
        work,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("request stalled on Retry-After")), 4_000),
        ),
      ]);
      return { value, elapsedMs: Date.now() - started };
    };
    const streamed = (google: { calls: Array<{ method: string; bearer?: string }> }) =>
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => call.bearer);

    it("fails over to the second account at once and skips the held one on the next request", async () => {
      const { google, post } = await twoAccounts((bearer) =>
        bearer === "tok-a" ? capacity("10") : { status: 200, body: OK_BODY },
      );
      const first = await timed(post("s-cap-1"));
      expect(first.value.status).toBe(200);
      expect(first.elapsedMs).toBeLessThan(2_000);
      expect(streamed(google)).toEqual(["tok-a", "tok-b"]);
      const next = await timed(post("s-cap-2"));
      expect(next.value.status).toBe(200);
      expect(streamed(google)).toEqual(["tok-a", "tok-b", "tok-b"]);
    });

    it("returns the 429 at once with the upstream Retry-After when no other account exists", async () => {
      const { post } = await twoAccounts(() => capacity("10"));
      const first = await timed(post("s-cap-3"));
      expect(first.value.status).toBe(429);
      expect(first.value.headers.get("retry-after")).toBe("10");
      expect(first.elapsedMs).toBeLessThan(2_000);
      const held = await timed(post("s-cap-4"));
      expect(held.value.status).toBe(429);
      expect(Number(held.value.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(held.elapsedMs).toBeLessThan(2_000);
    });

    it("serves again once the hold has expired", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        let degraded = true;
        const { post } = await twoAccounts(() =>
          degraded ? capacity("10") : { status: 200, body: OK_BODY },
        );
        expect((await post("s-cap-5")).status).toBe(429);
        degraded = false;
        expect((await post("s-cap-6")).status).toBe(429);
        vi.setSystemTime(Date.now() + 11_000);
        expect((await post("s-cap-7")).status).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the Retry-After of an hour and holds both accounts", async () => {
      let degraded = true;
      const { post } = await twoAccounts(() =>
        degraded ? capacity("3600") : { status: 200, body: OK_BODY },
      );
      const first = await timed(post("s-capacity-1"));
      expect(first.value.status).toBe(429);
      expect(first.value.headers.get("retry-after")).toBe("3600");
      expect(first.elapsedMs).toBeLessThan(2_000);
      degraded = false;
      const held = await post("s-capacity-2");
      expect(held.status).toBe(429);
      expect(Number(held.headers.get("retry-after"))).toBeGreaterThan(0);
    });
  });

  it("balances Antigravity accounts by headroom, records the choice and previews the binding", async () => {
    const { fixture, post, ids } = await twoAccounts(
      () => ({ status: 200, body: OK_BODY }),
      { "tok-a": 0.2, "tok-b": 0.9 },
    );
    for (const id of Object.values(ids))
      await fixture.host.harness.behavior.callRpc("account.refreshUsage", { accountId: id });
    expect((await post("s-balance")).status).toBe(200);
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    expect(
      status.accounts.some((account) => account.lastAutomaticChoice !== null),
    ).toBe(true);
    const binding = await fixture.host.harness.behavior.callRpc("routing.binding.get", {
      threadId: "thr_gemini_balance",
      provider: "gemini",
    });
    expect(binding).toMatchObject({ nextAccountId: ids.b });
  });

  describe("stream end detection", () => {
    const relay = async (sse: string[]) => {
      const { fixture, post } = await twoAccounts(() => ({
        status: 200,
        body: OK_BODY,
        sse,
      }));
      const response = await post("s-end");
      expect(response.status).toBe(200);
      await response.text();
      return fixture.host.harness.inspection.logEntries.filter(({ message }) =>
        message.startsWith("Account Pooler gemini stream"),
      );
    };

    it("logs an early end when a part's function arguments merely contain a finishReason key", async () => {
      const entries = await relay([
        'data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"f","args":{"finishReason":"STOP"}}}]}}]}}\r\n\r\n',
      ]);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.message).toContain("stream ended-early");
    });

    it("logs an early end when no event carries a finishReason", async () => {
      const entries = await relay([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"a"}]}}]}}\r\n\r\n',
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"b"}]},"finishReason":"FINISH_REASON_UNSPECIFIED"}]}}\r\n\r\n',
      ]);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.message).toContain("stream ended-early");
    });

    it("does not log when the final event arrives split across chunks", async () => {
      expect(
        await relay([
          'data: {"response":{"candidates":[{"content":{"parts":[{"text":"a"}]}}]}}\r\n\r\ndata: {"response":{"candidates":[{"fini',
          'shReason":"STOP"}]}}\r\n\r\n',
        ]),
      ).toEqual([]);
    });

    it("does not log when a CR-only stream ends its last event with two carriage returns", async () => {
      expect(
        await relay(['data: {"candidates":[{"finishReason":"STOP"}]}\r\r']),
      ).toEqual([]);
    });

    it("does not log when a CRLF pair is split across chunks after the final event", async () => {
      expect(
        await relay([
          'data: {"candidates":[{"finishReason":"STOP"}]}\r\n\r',
          "\n",
        ]),
      ).toEqual([]);
    });

    it("logs an early end when a CR-only stream has no finishReason", async () => {
      const entries = await relay(['data: {"candidates":[{}]}\r\r']);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.message).toContain("stream ended-early");
    });

    it("logs an early end when the final data line is never terminated by a blank line", async () => {
      const entries = await relay([
        'data: {"candidates":[{"finishReason":"STOP"}]}\n',
      ]);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.message).toContain("stream ended-early");
    });

    it("does not log when a terminated bare finishReason event completes the stream", async () => {
      expect(
        await relay(['data: {"candidates":[{"finishReason":"STOP"}]}\n\n']),
      ).toEqual([]);
    });

    it("logs an early end when the stream is cut inside the final event", async () => {
      const entries = await relay([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"a"}]}}]}}\r\n\r\ndata: {"response":{"candidates":[{"finishReason":"ST',
      ]);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.message).toContain("stream ended-early");
    });
  });

  it("returns the last Google error when every account is out", async () => {
    const { post } = await twoAccounts(() => ({ status: 429, body: QUOTA_BODY }));
    const response = await post();
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual(QUOTA_BODY);
    const unauthorized = await post("s-bad", "not-a-hub-token");
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({
      error: {
        code: 401,
        message: "Invalid Account Pooler bearer token.",
        status: "UNAUTHENTICATED",
      },
    });
  });

  it("reads usage per account from retrieveUserQuotaSummary", async () => {
    const { fixture, google } = await twoAccounts(
      () => ({ status: 200, body: OK_BODY }),
      { "tok-a": 0.25, "tok-b": 0.9 },
    );
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    for (const account of status.accounts)
      await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
        accountId: account.id,
      });
    const refreshed = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const used = (email: string) =>
      refreshed.accounts.find((account) => account.email === email)
        ?.limitWindows[0]?.utilization;
    expect(used("a@example.com")).toBeCloseTo(0.75);
    expect(used("b@example.com")).toBeCloseTo(0.1);
    expect(
      google.calls.filter((call) => call.method === "retrieveUserQuotaSummary").map((call) => call.project).sort(),
    ).toEqual(expect.arrayContaining(["proj-a", "proj-b"]));
  });

  it("keeps serving from an account whose only exhausted bucket is a third-party model", async () => {
    const { fixture, google, post } = await twoAccounts(
      () => ({ status: 200, body: OK_BODY }),
      { "tok-a": 0.9, "tok-b": 0.3 },
      [{ bucketId: "claude-opus-4-5", remainingFraction: 0, resetTime: "2100-01-01T00:00:00Z" }],
    );
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    for (const account of status.accounts)
      await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
        accountId: account.id,
      });
    expect((await post("s-third-party")).status).toBe(200);
    const after = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const thirdParty = after.accounts.find((account) => account.email === "a@example.com");
    expect(thirdParty?.usageRestriction ?? null).toBeNull();
    const served = google.calls.filter(
      (call) => call.method === "streamGenerateContent",
    );
    expect(served.map((call) => call.bearer)).toEqual(["tok-a"]);
    expect(served.map((call) => call.project)).toEqual(["proj-a"]);
  });

  it("shows 40% used and keeps serving when the Gemini group has 60% left and the Claude and GPT group is at 0", async () => {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: { "tok-a": 0.6 },
      groups: [
        {
          displayName: "Claude and GPT models",
          buckets: [{ displayName: "Weekly Limit Remaining", remainingFraction: 0 }],
        },
        {
          displayName: "Gemini Models",
          buckets: [{ displayName: "Weekly Limit Remaining", remainingFraction: 0.6 }],
        },
      ],
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, { "/homes/a": creds("tok-a") });
    const added = await addGemini(fixture.host, "/homes/a", 0);
    await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
      accountId: added.id,
    });
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const account = status.accounts.find((entry) => entry.id === added.id);
    expect(account?.limitWindows.map((window) => [window.slot, window.status])).toEqual([
      ["secondary", "allowed"],
    ]);
    expect(account?.limitWindows[0]?.utilization).toBeCloseTo(0.4);
    const env = await geminiEnv(fixture.host);
    const response = await runtimeCall(fixture.host, env.token, {
      body: { contents: [], sessionId: "s-groups" },
    });
    expect(response.status).toBe(200);
    expect(
      google.calls.filter((call) => call.method === "streamGenerateContent").map((call) => call.bearer),
    ).toEqual(["tok-a"]);
  });

  it("removes a thread's home once its route is gone", async () => {
    const { fixture, env } = await twoAccounts(() => ({ status: 200, body: OK_BODY }));
    await fixture.host.harness.behavior.resolveProviderEnv(GEMINI_PROVIDER_ID, {
      threadId: null,
      projectId: null,
      hostId: "host-one",
    });
    await fs.rm(path.join(fixture.hostDataDir, "gemini-homes", "thr_expired234"), {
      recursive: true,
      force: true,
    });
    await writeGeminiHome({ dataDir: fixture.hostDataDir, key: "thr_expired234" });
    await fixture.host.harness.behavior.callRpc("account.add", {
      provider: "claude",
      source: { kind: "api-key", apiKey: "sk-fake-claude" },
      label: "Claude fake",
      priority: 50,
    });
    await fixture.host.harness.behavior.resolveProviderEnv("claude-code", {
      threadId: "thr_kaude23456",
      projectId: "project-one",
      hostId: "host-one",
    });
    await vi.waitFor(async () => {
      expect(
        (await fs.readdir(path.join(fixture.hostDataDir, "gemini-homes"))).sort(),
      ).toEqual(["catalog", THREAD].sort());
    });
    await expect(fs.stat(env.home)).resolves.toBeTruthy();
  });
});

describe("Gemini bare family ids through the pool", () => {
  const NEON_MODELS = {
    models: {
      "gemini-4-neon-low": { displayName: "Gemini 4 Neon (Low)", maxTokens: 1000 },
      "gemini-4-neon-medium": { displayName: "Gemini 4 Neon (Medium)", maxTokens: 2000 },
      "gemini-4-neon-high": { displayName: "Gemini 4 Neon (High)", maxTokens: 3000 },
      "gemini-4-neon-xhigh": { displayName: "Gemini 4 Neon (XHigh)", maxTokens: 4000 },
      "gemini-3.8-flash": { displayName: "Gemini 3.8 Flash" },
      "gemini-3.8-flash-high": { displayName: "Gemini 3.8 Flash (High)" },
    },
  };

  function servedOnly(ids: string[]) {
    return {
      models: Object.fromEntries(ids.map((id) => [id, { displayName: id }])),
    };
  }

  async function pooled(
    models: unknown,
    options: {
      accounts?: string[];
      exhausted?: string[];
      modelListFails?: () => boolean;
      now?: () => number;
    } = {},
  ) {
    const tokens = options.accounts ?? ["tok-a"];
    const google = await startGoogle({
      projects: Object.fromEntries(
        tokens.map((token) => [token, `proj-${token.slice(4)}`]),
      ),
      quotaFraction: Object.fromEntries(
        (options.exhausted ?? []).map((token) => [token, 0]),
      ),
      models,
      rejectUnservedModels: true,
      ...(options.modelListFails === undefined
        ? {}
        : { modelListFails: options.modelListFails }),
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(
      google,
      Object.fromEntries(tokens.map((token) => [`/homes/${token}`, creds(token)])),
      options.now === undefined ? {} : { now: options.now },
    );
    const ids: string[] = [];
    for (const [index, token] of tokens.entries())
      ids.push((await addGemini(fixture.host, `/homes/${token}`, index * 100)).id);
    for (const [index, token] of tokens.entries())
      if ((options.exhausted ?? []).includes(token))
        await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
          accountId: ids[index],
        });
    const env = await geminiEnv(fixture.host);
    const list = async (route = "/gemini/v1beta/models") => {
      const response = await runtimeCall(fixture.host, env.token, {
        method: "GET",
        path: route,
      });
      expect(response.status).toBe(200);
      return (await response.json()) as unknown;
    };
    const turn = (model: string, body: unknown = { contents: [], sessionId: "s" }) =>
      runtimeCall(fixture.host, env.token, {
        path: `/gemini/v1beta/models/${model}:streamGenerateContent?alt=sse`,
        body,
      });
    const sent = () =>
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => call.body as { model: string; project: string; request: unknown });
    const modelLists = () =>
      google.calls
        .filter((call) => call.method === "fetchAvailableModels")
        .map((call) => call.bearer);
    return { google, fixture, env, list, turn, sent, modelLists };
  }

  it("advertises each bare family id the account serves only with effort suffixes, in both shapes", async () => {
    const { list } = await pooled(NEON_MODELS);
    expect(await list()).toEqual({
      models: [
        {
          name: "models/gemini-4-neon",
          displayName: "Gemini 4 Neon",
          inputTokenLimit: 2000,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
        ...[
          ["gemini-4-neon-low", "Gemini 4 Neon (Low)", 1000],
          ["gemini-4-neon-medium", "Gemini 4 Neon (Medium)", 2000],
          ["gemini-4-neon-high", "Gemini 4 Neon (High)", 3000],
          ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)", 4000],
        ].map(([id, displayName, limit]) => ({
          name: `models/${id}`,
          displayName,
          inputTokenLimit: limit,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        })),
        {
          name: "models/gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
        {
          name: "models/gemini-3.8-flash-high",
          displayName: "Gemini 3.8 Flash (High)",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
      ],
    });
    expect(await list("/gemini/v1/models")).toEqual({
      object: "list",
      data: [
        "gemini-4-neon",
        "gemini-4-neon-low",
        "gemini-4-neon-medium",
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "gemini-3.8-flash",
        "gemini-3.8-flash-high",
      ].map((id) => ({ id, object: "model" })),
    });
  });

  it("runs a bare gemini-4-neon turn on an account that serves only suffixed ids, as gemini-4-neon-medium", async () => {
    const { list, turn, sent } = await pooled(NEON_MODELS);
    await list();
    const body = {
      contents: [],
      sessionId: "s-neon",
      generationConfig: { thinkingConfig: { thinkingLevel: "high" } },
    };
    const response = await turn("gemini-4-neon", body);
    expect(response.status).toBe(200);
    await response.text();
    expect(sent()).toEqual([
      { model: "gemini-4-neon-medium", project: "proj-a", request: body },
    ]);
  });

  it("falls back to the first served variant in the order medium, high, low, xhigh", async () => {
    for (const [served, expected] of [
      [["gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-neon-xhigh"], "gemini-4-neon-high"],
      [["gemini-4-neon-xhigh", "gemini-4-neon-low"], "gemini-4-neon-low"],
      [["gemini-4-neon-xhigh"], "gemini-4-neon-xhigh"],
    ] as const) {
      const { list, turn, sent } = await pooled(servedOnly([...served]));
      await list();
      const response = await turn("gemini-4-neon");
      expect(response.status).toBe(200);
      await response.text();
      expect(sent().map((call) => call.model)).toEqual([expected]);
    }
  });

  it("passes an id the account serves through unchanged, bare or suffixed", async () => {
    const { list, turn, sent } = await pooled(NEON_MODELS);
    await list();
    for (const model of ["gemini-4-neon-low", "gemini-3.8-flash", "gemini-3.8-flash-high"]) {
      const response = await turn(model);
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(sent().map((call) => call.model)).toEqual([
      "gemini-4-neon-low",
      "gemini-3.8-flash",
      "gemini-3.8-flash-high",
    ]);
  });

  it("still returns Google's not-available error for a family the account does not serve", async () => {
    const { list, turn, sent, modelLists } = await pooled(NEON_MODELS);
    await list();
    const listed = modelLists().length;
    const response = await turn("gemini-3.1-pro-preview");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      "Model 'gemini-3.1-pro-preview' is not available for the current authentication method.",
    );
    expect(sent().map((call) => call.model)).toEqual(["gemini-3.1-pro-preview"]);
    expect(modelLists()).toHaveLength(listed);
  });

  it("reads the served ids of an account that never answered a model list before resolving on it", async () => {
    const { list, turn, sent, modelLists } = await pooled(NEON_MODELS, {
      accounts: ["tok-a", "tok-b"],
      exhausted: ["tok-a"],
    });
    await list();
    expect(modelLists()).toEqual(["tok-a"]);
    const response = await turn("gemini-4-neon");
    expect(response.status).toBe(200);
    await response.text();
    expect(modelLists()).toEqual(["tok-a", "tok-b"]);
    expect(sent()).toEqual([
      {
        model: "gemini-4-neon-medium",
        project: "proj-b",
        request: { contents: [], sessionId: "s" },
      },
    ]);
  });

  it("refreshes a served-id set past its ten minutes, and keeps resolving on the old set when that refresh fails", async () => {
    let clock = Date.now();
    let failList = false;
    const { list, turn, sent, modelLists } = await pooled(NEON_MODELS, {
      now: () => clock,
      modelListFails: () => failList,
    });
    await list();
    const first = await turn("gemini-4-neon");
    expect(first.status).toBe(200);
    await first.text();
    expect(modelLists()).toHaveLength(1);
    clock += 11 * 60 * 1_000;
    failList = true;
    const second = await turn("gemini-4-neon");
    expect(second.status).toBe(200);
    await second.text();
    expect(modelLists()).toHaveLength(2);
    expect(sent().map((call) => call.model)).toEqual([
      "gemini-4-neon-medium",
      "gemini-4-neon-medium",
    ]);
  });

  it("resolves a bare family id after a restart from the saved ids, before any model list goes through the pool", async () => {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      models: NEON_MODELS,
      rejectUnservedModels: true,
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(
      google,
      { "/homes/a": creds("tok-a") },
      {
        kv: {
          "gemini-served-models:v1": {
            "00000000-0000-4000-8000-000000000001": [
              "gemini-4-neon",
              "gemini-4-neon-low",
              "gemini-4-neon-medium",
            ],
          },
        },
      },
    );
    await addGemini(fixture.host, "/homes/a", 0);
    const env = await geminiEnv(fixture.host);
    const before = google.calls.filter((call) => call.method === "fetchAvailableModels").length;
    const response = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(
      google.calls.filter((call) => call.method === "fetchAvailableModels"),
    ).toHaveLength(before + 1);
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => (call.body as { model: string }).model),
    ).toEqual(["gemini-4-neon-medium"]);
  });

  it("resolves on the account's saved ids when its first model list fails after a restart", async () => {
    let failList = false;
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      models: { models: { ...NEON_MODELS.models, "gemini-4-neon": { displayName: "Gemini 4 Neon" } } },
      rejectUnservedModels: true,
      modelListFails: () => failList,
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const first = await createGeminiFixture(google, { "/homes/a": creds("tok-a") });
    const added = await addGemini(first.host, "/homes/a", 0);
    const firstEnv = await geminiEnv(first.host);
    await (
      await runtimeCall(first.host, firstEnv.token, { method: "GET", path: "/gemini/v1beta/models" })
    ).text();
    let saved: unknown;
    await vi.waitFor(async () => {
      saved = await first.host.bb.storage.kv.get("gemini-served-models:v1");
      expect(saved).toEqual({ [added.id]: { served: expect.arrayContaining(["gemini-4-neon", "gemini-4-neon-medium"]), aliases: expect.any(Array) } });
    });
    failList = true;
    const restarted = await first.restart({ "gemini-served-models:v1": saved });
    const env = await geminiEnv(restarted.host);
    const before = google.calls.filter((call) => call.method === "fetchAvailableModels").length;
    const response = await runtimeCall(restarted.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(
      google.calls.filter((call) => call.method === "fetchAvailableModels"),
    ).toHaveLength(before + 1);
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => (call.body as { model: string }).model),
    ).toEqual(["gemini-4-neon"]);
  });

  it.each([
    {
      name: "keeps a Google-served bare id when its legacy entry also has a suffixed sibling",
      saved: ["gemini-4-neon", "gemini-4-neon-medium"],
      expected: "gemini-4-neon",
    },
    {
      name: "resolves a bare id from a legacy entry with only suffixed Google ids",
      saved: ["gemini-4-neon-low", "gemini-4-neon-medium"],
      expected: "gemini-4-neon-medium",
    },
  ])("$name after restart and failed list fetch", async ({ saved, expected }) => {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      models: servedOnly(saved),
      rejectUnservedModels: true,
      modelListFails: () => true,
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const first = await createGeminiFixture(google, { "/homes/a": creds("tok-a") });
    const added = await addGemini(first.host, "/homes/a", 0);
    const fixture = await first.restart({
      "gemini-served-models:v1": { [added.id]: saved },
    });
    const env = await geminiEnv(fixture.host);
    const response = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(response.status, await response.clone().text()).toBe(200);
    await response.text();
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => (call.body as { model: string }).model),
    ).toEqual([expected]);
  });

  it("sends the id unchanged, after one failed model list, when the account has no saved ids", async () => {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      models: NEON_MODELS,
      rejectUnservedModels: true,
      modelListFails: () => true,
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(
      google,
      { "/homes/a": creds("tok-a") },
      {
        kv: {
          "gemini-served-models:v1": {
            "00000000-0000-4000-8000-000000000001": ["gemini-4-neon", "gemini-4-neon-medium"],
          },
        },
      },
    );
    await addGemini(fixture.host, "/homes/a", 0);
    const env = await geminiEnv(fixture.host);
    const before = google.calls.filter((call) => call.method === "fetchAvailableModels").length;
    const response = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      "Model 'gemini-4-neon' is not available for the current authentication method.",
    );
    expect(
      google.calls.filter((call) => call.method === "fetchAvailableModels"),
    ).toHaveLength(before + 1);
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => (call.body as { model: string }).model),
    ).toEqual(["gemini-4-neon"]);
  });

  it("replaces cached and saved suffixed variants when a refresh returns an empty list, sending the bare id unchanged", async () => {
    let clock = Date.now();
    const currentModels: { models: Record<string, unknown> } = {
      models: { ...NEON_MODELS.models },
    };
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      models: currentModels,
      rejectUnservedModels: true,
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const first = await createGeminiFixture(
      google,
      { "/homes/a": creds("tok-a") },
      { now: () => clock },
    );
    const added = await addGemini(first.host, "/homes/a", 0);
    const firstEnv = await geminiEnv(first.host);
    const listed = await runtimeCall(first.host, firstEnv.token, {
      method: "GET",
      path: "/gemini/v1beta/models",
    });
    expect(listed.status).toBe(200);
    await listed.text();
    const warmed = await runtimeCall(first.host, firstEnv.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(warmed.status).toBe(200);
    await warmed.text();
    await vi.waitFor(async () => {
      expect(await first.host.bb.storage.kv.get("gemini-served-models:v1")).toEqual({
        [added.id]: {
          served: expect.arrayContaining(["gemini-4-neon-medium"]),
          aliases: ["gemini-4-neon"],
        },
      });
    });

    clock += 11 * 60 * 1_000;
    currentModels.models = {};
    const beforeRefresh = google.calls.filter(
      (call) => call.method === "fetchAvailableModels",
    ).length;
    const afterEmpty = await runtimeCall(first.host, firstEnv.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(afterEmpty.status).toBe(400);
    const afterEmptyBody = await afterEmpty.text();
    expect(
      google.calls.filter((call) => call.method === "fetchAvailableModels"),
    ).toHaveLength(beforeRefresh + 1);
    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => (call.body as { model: string }).model),
    ).toEqual(["gemini-4-neon-medium", "gemini-4-neon"]);
    expect(afterEmptyBody).toContain(
      "Model 'gemini-4-neon' is not available for the current authentication method.",
    );

    let saved: unknown;
    await vi.waitFor(async () => {
      saved = await first.host.bb.storage.kv.get("gemini-served-models:v1");
      expect(saved).toEqual({
        [added.id]: { served: [], aliases: [] },
      });
    });
    const restarted = await first.restart({ "gemini-served-models:v1": saved });
    expect(await restarted.host.bb.storage.kv.get("gemini-served-models:v1")).toEqual({
      [added.id]: { served: [], aliases: [] },
    });
    const restartedEnv = await geminiEnv(restarted.host);
    await expect(
      runtimeCall(restarted.host, restartedEnv.token, {
        path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      }),
    ).rejects.toThrow(/no http route/u);
  });

  it("keeps cached and saved suffixed variants on { models: null }, while clearing them on { models: {} } and {}", async () => {
    let clock = Date.now();
    const currentModels: Record<string, unknown> = {
      models: { ...NEON_MODELS.models },
    };
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      models: currentModels,
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(
      google,
      { "/homes/a": creds("tok-a") },
      { now: () => clock },
    );
    const added = await addGemini(fixture.host, "/homes/a", 0);
    const env = await geminiEnv(fixture.host);

    const warmAndExpectServed = async () => {
      currentModels.models = { ...NEON_MODELS.models };
      const listed = await runtimeCall(fixture.host, env.token, {
        method: "GET",
        path: "/gemini/v1beta/models",
      });
      expect(listed.status).toBe(200);
      await listed.text();
      await vi.waitFor(async () => {
        expect(await fixture.host.bb.storage.kv.get("gemini-served-models:v1")).toEqual({
          [added.id]: {
            served: expect.arrayContaining(["gemini-4-neon-medium"]),
            aliases: ["gemini-4-neon"],
          },
        });
      });
    };

    await warmAndExpectServed();
    clock += 11 * 60 * 1_000;
    currentModels.models = null;
    const afterNullRefresh = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(afterNullRefresh.status).toBe(200);
    await afterNullRefresh.text();
    const afterNullList = await runtimeCall(fixture.host, env.token, {
      method: "GET",
      path: "/gemini/v1beta/models",
    });
    expect(afterNullList.status).toBe(200);
    await afterNullList.text();
    const afterNullTurn = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(afterNullTurn.status).toBe(200);
    await afterNullTurn.text();
    expect(await fixture.host.bb.storage.kv.get("gemini-served-models:v1")).toEqual({
      [added.id]: {
        served: expect.arrayContaining(["gemini-4-neon-medium"]),
        aliases: ["gemini-4-neon"],
      },
    });

    clock += 11 * 60 * 1_000;
    currentModels.models = {};
    const afterEmptyObject = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(afterEmptyObject.status).toBe(200);
    await afterEmptyObject.text();
    await vi.waitFor(async () => {
      expect(await fixture.host.bb.storage.kv.get("gemini-served-models:v1")).toEqual({
        [added.id]: { served: [], aliases: [] },
      });
    });

    await warmAndExpectServed();
    clock += 11 * 60 * 1_000;
    delete currentModels.models;
    const afterMissingKey = await runtimeCall(fixture.host, env.token, {
      path: "/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    });
    expect(afterMissingKey.status).toBe(200);
    await afterMissingKey.text();
    await vi.waitFor(async () => {
      expect(await fixture.host.bb.storage.kv.get("gemini-served-models:v1")).toEqual({
        [added.id]: { served: [], aliases: [] },
      });
    });

    expect(
      google.calls
        .filter((call) => call.method === "streamGenerateContent")
        .map((call) => (call.body as { model: string }).model),
    ).toEqual([
      "gemini-4-neon-medium",
      "gemini-4-neon-medium",
      "gemini-4-neon",
      "gemini-4-neon",
    ]);

    expect(hasCodeAssistModelList({})).toBe(true);
    expect(hasCodeAssistModelList({ models: {} })).toBe(true);
    for (const malformed of [
      null,
      [],
      "models",
      42,
      { models: null },
      { models: [] },
      { models: "none" },
      { models: 0 },
    ])
      expect(hasCodeAssistModelList(malformed)).toBe(false);
  });
});

describe("Gemini in the pool's retry and availability contracts", () => {
  async function routedFixture() {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(google, { "/homes/a": creds("tok-a") });
    await addGemini(fixture.host, "/homes/a", 0);
    const env = await geminiEnv(fixture.host);
    return { fixture, env };
  }

  it("treats a routed Antigravity thread as pooled when asked about a retry", async () => {
    const { fixture } = await routedFixture();
    await expect(
      fixture.host.harness.behavior.callRpc(retryAvailabilityMethod, {
        threadId: THREAD,
        requestId: "creq_aaaaaaaaaa",
      }),
    ).resolves.toEqual({ kind: "unavailable", reason: "source-unavailable" });
  });

  it("tells a nested server that this pool serves Gemini", async () => {
    const { fixture, env } = await routedFixture();
    const nestedToken = env.byName.get(PARENT_TOKEN_ENV);
    if (typeof nestedToken !== "string") throw new Error("Nested token missing.");
    const response = await fixture.host.harness.behavior.fetchHttp("GET", "/availability", {
      headers: {
        "x-bb-account-pool-token": nestedToken,
        "x-bb-account-pool-availability-providers": "gemini",
      },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ claude: false, codex: false, gemini: true });
  });

  it("answers a client that does not ask for Gemini with the exact claude and codex body an older child parses", async () => {
    const { fixture, env } = await routedFixture();
    const nestedToken = env.byName.get(PARENT_TOKEN_ENV);
    if (typeof nestedToken !== "string") throw new Error("Nested token missing.");
    const response = await fixture.host.harness.behavior.fetchHttp("GET", "/availability", {
      headers: { "x-bb-account-pool-token": nestedToken },
    });
    const body: unknown = await response.json();
    const legacyPoolAvailabilitySchema = z
      .object({ claude: z.boolean(), codex: z.boolean() })
      .strict();
    expect(legacyPoolAvailabilitySchema.parse(body)).toEqual({ claude: false, codex: false });
  });
});

describe("Gemini on a host whose bb predates Gemini homes", () => {
  async function oldHost() {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a" },
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(
      google,
      { "/homes/a": creds("tok-a") },
      { withCodex: true, hostWorker: "old" },
    );
    const gemini = await addGemini(fixture.host, "/homes/a", 0);
    await fixture.host.harness.behavior.callRpc("account.add", {
      provider: "codex",
      source: { kind: "import" },
      label: null,
      priority: 60,
    });
    return { fixture, gemini };
  }

  it("starts an automatic thread on the local login and says why in health", async () => {
    const { fixture } = await oldHost();
    const entries = await resolveGeminiEnv(fixture.host);
    expect(entries.map((entry) => entry.name)).not.toContain("GEMINI_HOME");
    expect(entries.map((entry) => entry.name)).not.toContain("AGY_GATEWAY_URL");
    expect(entries.map((entry) => entry.name)).not.toContain("AGY_GATEWAY_API_KEY");
    await expect(
      fixture.host.harness.behavior.resolveProviderEnvHealth(GEMINI_PROVIDER_ID, {
        hostId: "host-one",
      }),
    ).resolves.toMatchObject({
      label: "Not available",
      statusMessage: expect.stringContaining("not available on this machine"),
    });
    const codex = await fixture.host.harness.behavior.resolveProviderEnv("codex", {
      threadId: "thr_cdex234567",
      projectId: "project-one",
      hostId: "host-one",
    });
    expect(codex.map((entry) => entry.name)).toContain("CODEX_POOL_AUTH_TOKEN");
  });

  it("refuses to start a thread pinned to a Gemini account instead of switching it", async () => {
    const { fixture, gemini } = await oldHost();
    const configure =
      fixture.host.harness.registrations.hooks["experimental_thread.configure"];
    if (configure === null) throw new Error("configure hook missing");
    await configure({
      thread: { id: THREAD, providerId: GEMINI_PROVIDER_ID },
      data: { provider: "gemini", accountId: gemini.id },
    });
    await expect(resolveGeminiEnv(fixture.host)).rejects.toThrow(
      /not available on this machine/u,
    );
  });

  it("routes again once the host worker restarts on a build that has them", async () => {
    const { fixture } = await oldHost();
    expect((await resolveGeminiEnv(fixture.host)).map((entry) => entry.name)).not.toContain(
      "GEMINI_HOME",
    );
    const calls = () =>
      fixture.host.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "writeGeminiHome",
      ).length;
    const before = calls();
    await resolveGeminiEnv(fixture.host, "thr_secnd23456");
    expect(calls()).toBe(before);
    await fixture.host.harness.behavior.experimental_emitHostWorkerExit("host-one");
    await resolveGeminiEnv(fixture.host, "thr_third23456");
    expect(calls()).toBe(before + 1);
  });
});

const OLD_PROVIDERS = z.enum(["claude", "codex"]);
const oldAccountSchema = z
  .object({
    id: z.string().uuid(),
    provider: OLD_PROVIDERS,
    kind: z.enum(["oauth", "api-key"]),
    label: z.string().min(1),
    email: z.string().email().nullable(),
    accountUuid: z.string().uuid().nullable().default(null),
    codexAccountId: z.string().min(1).optional(),
    subscriptionType: z.string().nullable(),
    rateLimitTier: z.string().nullable(),
    enabled: z.boolean(),
    priority: z.number().int(),
    createdAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable().default(null),
    lastUsedHostId: z.string().min(1).nullable().default(null),
  })
  .strict();
const oldAccountsSchema = z.array(oldAccountSchema);
const oldActiveAccountRowSchema = z.object({
  provider: OLD_PROVIDERS,
  account_id: z.string().uuid(),
});

describe("Gemini rows and an older build", () => {
  async function storeWithGeminiAndClaude() {
    const google = await startGoogle({
      projects: { "tok-a": "proj-a", "tok-b": "proj-b" },
      quotaFraction: {},
      stream: (bearer) =>
        bearer === "tok-a"
          ? { status: 429, body: QUOTA_BODY }
          : { status: 200, body: OK_BODY },
    });
    upstreams.push(google.close);
    const fixture = await createGeminiFixture(
      google,
      {
        "/homes/a": creds("tok-a"),
        "/homes/b": creds("tok-b"),
      },
      { withCodex: true },
    );
    const rpc = fixture.host.harness.behavior;
    const claude = (await rpc.callRpc("account.add", {
      provider: "claude",
      source: { kind: "api-key", apiKey: "sk-fake-claude" },
      label: "Claude fake",
      priority: 50,
    })) as { id: string };
    const codex = (await rpc.callRpc("account.add", {
      provider: "codex",
      source: { kind: "import" },
      label: null,
      priority: 60,
    })) as { id: string };
    for (const [home, priority] of [
      ["/homes/a", 100],
      ["/homes/b", 200],
    ] as const)
      await rpc.callRpc("account.add", {
        provider: "gemini",
        source: { kind: "import", home },
        label: null,
        priority,
      });
    const env = await geminiEnv(fixture.host);
    const response = await runtimeCall(fixture.host, env.token, {
      body: { contents: [], sessionId: "s1" },
    });
    expect(response.status).toBe(200);
    return { fixture, claude, codex, google };
  }

  it("leaves the claude/codex account list parseable by the old schema", async () => {
    const { fixture, claude, codex } = await storeWithGeminiAndClaude();
    const kv = fixture.host.bb.storage.kv;
    const stored = await kv.get("accounts:v1");
    const oldView = oldAccountsSchema.parse(stored);
    expect(oldView.map((account) => account.id).sort()).toEqual(
      [claude.id, codex.id].sort(),
    );
    const geminiRows = (await kv.get("accounts:gemini:v1")) as Array<{
      provider: string;
    }>;
    expect(geminiRows.map((row) => row.provider)).toEqual(["gemini", "gemini"]);
    expect(() => oldAccountsSchema.parse(geminiRows)).toThrow();
  });

  it("writes no active-account row the old parser would choke on", async () => {
    const { fixture } = await storeWithGeminiAndClaude();
    const db = fixture.host.bb.storage.database();
    const rows = db.prepare("SELECT * FROM pool_active_account").all();
    expect(() => z.array(oldActiveAccountRowSchema).parse(rows)).not.toThrow();
    expect(rows.some((row) => (row as { provider: string }).provider === "gemini")).toBe(false);
    const choices = db.prepare("SELECT * FROM pool_automatic_choice").all();
    expect(
      choices.some((row) => (row as { provider: string }).provider === "gemini"),
    ).toBe(false);
  });

  it("keeps serving Claude and Codex requests after Gemini rows exist", async () => {
    const { fixture, google } = await storeWithGeminiAndClaude();
    const rpc = fixture.host.harness.behavior;
    const claudeEntries = await rpc.resolveProviderEnv("claude-code", {
      threadId: "thread-claude",
      projectId: "project-one",
      hostId: "host-one",
    });
    const claudeToken = claudeEntries.find(
      (entry) =>
        entry.name === "ANTHROPIC_AUTH_TOKEN" ||
        entry.name === "CLAUDE_CODE_OAUTH_TOKEN",
    )?.value;
    if (typeof claudeToken !== "string") throw new Error("no claude token");
    const claudeResponse = await rpc.fetchHttp("POST", "/v1/messages", {
      headers: {
        authorization: `Bearer ${claudeToken}`,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: "claude-opus-4-1", messages: [], max_tokens: 1 }),
    });
    expect(claudeResponse.status).toBe(200);
    await claudeResponse.text();
    const codexEntries = await rpc.resolveProviderEnv("codex", {
      threadId: "thread-codex",
      projectId: "project-one",
      hostId: "host-one",
    });
    const codexToken = codexEntries.find(
      (entry) => entry.name === "CODEX_POOL_AUTH_TOKEN",
    )?.value;
    if (typeof codexToken !== "string") throw new Error("no codex token");
    const codexResponse = await rpc.fetchHttp("POST", "/v1/responses", {
      headers: {
        authorization: "Bearer local-codex-token",
        "x-bb-account-pool-token": codexToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-5", input: [] }),
    });
    expect(codexResponse.status).toBe(200);
    await codexResponse.text();
    const seen = google.calls.map((call) => call.method);
    expect(seen.some((url) => url.includes("messages"))).toBe(true);
    expect(seen.some((url) => url.includes("responses"))).toBe(true);
    const status = statusSchema.parse(await rpc.callRpc("status.get", null));
    expect(status.accounts.map((account) => account.provider).sort()).toEqual([
      "claude",
      "codex",
      "gemini",
      "gemini",
    ]);
  });
});

describe("Antigravity sign-in from the app", () => {
  const LEAKS = [/tok-/u, /refresh/u, /accounts\.google\.com/u, /code=/u];

  async function setup(
    options: {
      loginTimeoutMs?: number;
      homes?: Record<string, ImportedGeminiCredentials>;
    } = {},
  ) {
    const google = await startGoogle({
      projects: Object.fromEntries(
        ["new", "c", "c~2", "other", "late", "denied", "x", "noemail1"].map((name) => [
          `tok-${name}`,
          `proj-${name}`,
        ]),
      ),
      quotaFraction: {},
      stream: () => ({ status: 200, body: OK_BODY }),
    });
    upstreams.push(google.close);
    const control = await tempDir("bb-gemini-signin-control-");
    const fixture = await createGeminiFixture(google, options.homes ?? {}, {
      loginControl: control,
      ...(options.loginTimeoutMs === undefined
        ? {}
        : { loginTimeoutMs: options.loginTimeoutMs }),
    });
    const rpc = fixture.host.harness.behavior;
    const loginRoot = path.join(
      fixture.dataDir,
      "plugins",
      "account-pool",
      "gemini-login",
    );
    const configure = async (token: { access: string }) => {
      await fs.rm(path.join(control, "approve"), { force: true });
      await fs.rm(path.join(control, "deny"), { force: true });
      await fs.rm(path.join(control, "browser.json"), { force: true });
      await fs.writeFile(
        path.join(control, "config.json"),
        JSON.stringify({ version: "1.5.0", token }),
      );
    };
    const start = async (input: { label?: string; accountId?: string } = {}) => {
      const result = await rpc.callRpc("geminiLogin.start", input);
      await waitForFile(path.join(control, "browser.json"));
      return result as { sessionId: string; expiresAt: number };
    };
    const wait = async (sessionId: string) =>
      (await rpc.callRpc("geminiLogin.wait", { sessionId })) as {
        status: string;
        message?: string;
        email?: string;
        account?: { id: string; label: string };
      };
    const approve = () => fs.writeFile(path.join(control, "approve"), "");
    const list = async () =>
      (
        (await rpc.callRpc("account.list", null)) as Array<{
          id: string;
          provider: string;
          label: string;
          email: string | null;
          priority: number;
          enabled: boolean;
        }>
      ).filter((account) => account.provider === "gemini");
    const stored = async () => {
      const files = await accountSecretFiles(fixture.secretDir);
      return Object.fromEntries(
        await Promise.all(
          files.map(async (file) => [
            file,
            await fs.readFile(path.join(fixture.secretDir, file), "utf8"),
          ]),
        ),
      ) as Record<string, string>;
    };
    const expectNothingLeft = async () => {
      expect(await fs.readdir(loginRoot).catch(() => [])).toEqual([]);
      const browser = JSON.parse(
        await fs.readFile(path.join(control, "browser.json"), "utf8"),
      ) as { pid: number };
      const runtime = JSON.parse(
        await fs.readFile(path.join(control, "env.json"), "utf8"),
      ) as { pid: number };
      await vi.waitFor(() => {
        expect(isAlive(browser.pid)).toBe(false);
        expect(isAlive(runtime.pid)).toBe(false);
      });
    };
    const noLeak = (value: unknown) => {
      const text = JSON.stringify(value);
      for (const pattern of LEAKS) expect(text).not.toMatch(pattern);
    };
    return {
      control,
      fixture,
      rpc,
      configure,
      start,
      wait,
      approve,
      list,
      stored,
      expectNothingLeft,
      noLeak,
    };
  }

  it("adds a new Antigravity account from the app and returns only status and email", async () => {
    const t = await setup();
    await t.configure({ access: "tok-new" });
    const started = await t.start({ label: "from-app" });
    t.noLeak(started);
    expect(Object.keys(started).sort()).toEqual(["expiresAt", "sessionId"]);
    await t.approve();
    const done = await t.wait(started.sessionId);
    t.noLeak(done);
    expect(done.status).toBe("complete");
    expect(done.email).toBe("new@example.com");
    expect(done.account?.label).toBe("from-app");
    expect(Object.keys(done).sort()).toEqual(["account", "email", "status"]);
    expect((await t.list()).map((account) => account.email)).toEqual([
      "new@example.com",
    ]);
    await t.expectNothingLeft();
    const browser = JSON.parse(
      await fs.readFile(path.join(t.control, "browser.json"), "utf8"),
    ) as { args: string[] };
    expect(browser.args.filter((arg) => arg.startsWith("https://"))).toEqual([
      expect.stringMatching(/^https:\/\/accounts\.google\.com\//u),
    ]);
  });

  it("signs in again as the same Google account, replaces the stored credential and keeps id, label, priority and flags", async () => {
    const t = await setup({ homes: { "/homes/c": creds("tok-c") } });
    const added = await addGemini(t.fixture.host, "/homes/c", 7);
    await t.rpc.callRpc("account.rename", { id: added.id, label: "my-label" });
    await t.rpc.callRpc("account.disable", { id: added.id });
    const before = await t.stored();
    expect(Object.values(before).join("")).toContain("refresh-tok-c");

    await t.configure({ access: "tok-c~2" });
    const started = await t.start({ accountId: added.id });
    await t.approve();
    const done = await t.wait(started.sessionId);
    t.noLeak(done);
    expect(done.status).toBe("complete");
    expect(done.account?.id).toBe(added.id);

    const after = await t.stored();
    expect(Object.keys(after)).toEqual(Object.keys(before));
    const joined = Object.values(after).join("");
    expect(joined).toContain("refresh-tok-c~2");
    expect(joined).not.toMatch(/refresh-tok-c(?!~)/u);
    const accounts = await t.list();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      id: added.id,
      label: "my-label",
      priority: 7,
      enabled: false,
      email: "c@example.com",
    });
    await t.expectNothingLeft();
  });

  it("refuses to sign in again as a different Google account and leaves the old credential untouched", async () => {
    const t = await setup({ homes: { "/homes/c": creds("tok-c") } });
    const added = await addGemini(t.fixture.host, "/homes/c", 3);
    const before = await t.stored();

    await t.configure({ access: "tok-other" });
    const started = await t.start({ accountId: added.id });
    await t.approve();
    const done = await t.wait(started.sessionId);
    t.noLeak(done);
    expect(done.status).toBe("error");
    expect(done.message).toContain("different account");
    expect(await t.stored()).toEqual(before);
    const accounts = await t.list();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      id: added.id,
      email: "c@example.com",
      priority: 3,
    });
    await t.expectNothingLeft();
  });

  it("refuses to sign in again when the signed-in email cannot be verified", async () => {
    const t = await setup({ homes: { "/homes/c": creds("tok-c") } });
    const added = await addGemini(t.fixture.host, "/homes/c", 0);
    const before = await t.stored();
    await t.configure({ access: "tok-noemail1" });
    const started = await t.start({ accountId: added.id });
    await t.approve();
    const done = await t.wait(started.sessionId);
    expect(done.status).toBe("error");
    expect(await t.stored()).toEqual(before);
    await t.expectNothingLeft();
  });

  it("refuses a second sign-in while one is pending, and cancel leaves no account and no changed credential", async () => {
    const t = await setup({ homes: { "/homes/c": creds("tok-c") } });
    const added = await addGemini(t.fixture.host, "/homes/c", 0);
    const before = await t.stored();
    await t.configure({ access: "tok-c~2" });
    const first = await t.start({ accountId: added.id });

    await expect(t.rpc.callRpc("geminiLogin.start", {})).rejects.toThrow();
    expect(
      await t.rpc.callRpc("geminiLogin.cancel", { sessionId: first.sessionId }),
    ).toEqual({ cancelled: true });
    const done = await t.wait(first.sessionId);
    t.noLeak(done);
    expect(done.status).toBe("error");
    expect(await t.stored()).toEqual(before);
    expect(await t.list()).toHaveLength(1);
    await t.expectNothingLeft();
    expect(
      await t.rpc.callRpc("geminiLogin.cancel", { sessionId: first.sessionId }),
    ).toEqual({ cancelled: false });
  });

  it("adds nothing and changes nothing when a new sign-in times out", async () => {
    const t = await setup({ loginTimeoutMs: 400 });
    await t.configure({ access: "tok-late" });
    const started = await t.start({ label: "late" });
    const done = await t.wait(started.sessionId);
    t.noLeak(done);
    expect(done.status).toBe("error");
    expect(await t.list()).toEqual([]);
    expect(await t.stored()).toEqual({});
    await t.expectNothingLeft();
  });

  it("leaves the old credential untouched when a sign-in again times out", async () => {
    const t = await setup({
      loginTimeoutMs: 400,
      homes: { "/homes/c": creds("tok-c") },
    });
    const added = await addGemini(t.fixture.host, "/homes/c", 0);
    const before = await t.stored();
    await t.configure({ access: "tok-c~2" });
    const started = await t.start({ accountId: added.id });
    const done = await t.wait(started.sessionId);
    expect(done.status).toBe("error");
    expect(await t.stored()).toEqual(before);
    await t.expectNothingLeft();
  });

  it("adds nothing when the sign-in is denied, and never returns the runtime's own error text", async () => {
    const t = await setup();
    await t.configure({ access: "tok-denied" });
    const started = await t.start();
    await fs.writeFile(path.join(t.control, "deny"), "");
    const done = await t.wait(started.sessionId);
    t.noLeak(done);
    expect(JSON.stringify(done)).not.toContain("secret-looking");
    expect(done.status).toBe("error");
    expect(await t.list()).toEqual([]);
    expect(await t.stored()).toEqual({});
    await t.expectNothingLeft();
  });

  it("refuses a sign-in again for an account that does not exist, and opens no window", async () => {
    const t = await setup();
    await t.configure({ access: "tok-x" });
    await expect(
      t.rpc.callRpc("geminiLogin.start", {
        accountId: "00000000-0000-4000-8000-000000000000",
      }),
    ).rejects.toThrow("This subscription no longer exists.");
    await expect(
      fs.access(path.join(t.control, "browser.json")),
    ).rejects.toThrow();
    expect(await t.list()).toEqual([]);
  });
});
