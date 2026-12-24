import { describe, expect, it } from "vitest";
import { loadServerConfig } from "@bb/config/server";
import { createTelemetryService } from "../../src/services/system/telemetry.js";

const BASE_ENV = {
  BB_DATA_DIR: "/tmp/fork-telemetry-off",
  BB_HOST_DAEMON_PORT: "49162",
  BB_SERVER_PORT: "49161",
  NODE_ENV: "development",
} as const;

describe("fork: telemetry is off by default", () => {
  it("resolves to no telemetry URL and no opt-in, with nothing set", () => {
    const config = loadServerConfig({ env: { ...BASE_ENV } });
    expect(config.BB_TELEMETRY_URL).toBe("");
    expect(config.BB_TELEMETRY).toBe(false);
  });

  it("still lets someone opt in explicitly", () => {
    const config = loadServerConfig({
      env: {
        ...BASE_ENV,
        BB_TELEMETRY_URL: "https://example.test/api/telemetry/v1/batch",
        BB_TELEMETRY: "true",
      },
    });
    expect(config.BB_TELEMETRY_URL).toBe(
      "https://example.test/api/telemetry/v1/batch",
    );
    expect(config.BB_TELEMETRY).toBe(true);
  });

  it("captures nothing when built with those defaults, even if enabled", async () => {
    const calls: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve(new Response(null, { status: 200 }));
    }) as typeof globalThis.fetch;
    try {
      const telemetry = await createTelemetryService({
        url: loadServerConfig({ env: { ...BASE_ENV } }).BB_TELEMETRY_URL,
        appInstall: null,
        appSurface: "desktop",
        appVersion: "0.42.1",
        dataDir: "/tmp/fork-telemetry-off",
        enabled: true,
        telemetryEnabled: false,
        logger: {
          debug: () => {},
          error: () => {},
          info: () => {},
          warn: () => {},
        } as never,
      });
      telemetry.capture({ name: "app_started" });
      expect(calls).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
