// @vitest-environment jsdom

import { PLUGIN_SHELL_SUMMARY_VERSION } from "@bb/server-contract";
import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePluginFrontendLoadFailed } from "./plugin-frontend-boot-state";
import {
  bootPluginFrontends,
  schedulePluginFrontendReconcile,
} from "./plugin-frontend-lazy";
import { settleLazyModules } from "@/test/lazy-modules";

await import("./plugin-frontend");

afterEach(() => {
  vi.unstubAllGlobals();
});

it("reports a failed plugin frontend boot as failed until a retry succeeds", async () => {
  const fetchMock = vi.fn(async () =>
    fetchMock.mock.calls.length === 1
      ? new Response(JSON.stringify({ error: "bad request" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      : new Response(
          JSON.stringify({
            version: PLUGIN_SHELL_SUMMARY_VERSION,
            plugins: [],
          }),
          {
            headers: { "content-type": "application/json" },
          },
        ),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const loadFailed = renderHook(() => usePluginFrontendLoadFailed());

  await settleLazyModules(bootPluginFrontends());
  loadFailed.rerender();
  expect(loadFailed.result.current).toBe(true);

  schedulePluginFrontendReconcile();
  await settleLazyModules();
  await vi.waitFor(() => {
    loadFailed.rerender();
    expect(loadFailed.result.current).toBe(false);
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

function plugin(status: "starting" | "running") {
  return {
    id: "keep-awake",
    source: "builtin:keep-awake",
    rootDir: "/builtin-plugins/keep-awake",
    version: "0.1.0",
    provenance: "builtin",
    publisherLabel: "BB Official",
    isOrphanedBuiltin: false,
    sourceDisplay: "builtin · keep-awake",
    update: { tracked: false },
    updateState: { outcome: "pinned", lastCheckAt: 1 },
    enabled: true,
    description: "Keeps hosts awake.",
    name: "Keep Awake",
    screenshots: [],
    collections: [],
    icon: "Coffee",
    iconUrl: null,
    status,
    statusDetail: null,
    handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
    services: [],
    schedules: [],
    cliCommand: null,
    capabilities: [],
    hasSettings: false,
    app: { hasApp: false, bundle: null },
    logoUrl: null,
    logoDarkUrl: null,
    providerIds: [],
    icons: {},
  };
}

it("test-change-reason: upstream tracks lazy imports, so the boot is settled; re-checks the plugin list on its own while the server reports plugins starting", async () => {
  const fetchMock = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          version: PLUGIN_SHELL_SUMMARY_VERSION,
          plugins: [
            plugin(fetchMock.mock.calls.length === 1 ? "starting" : "running"),
          ],
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.resetModules();
  const { usePluginFrontendsSettled } =
    await import("./plugin-frontend-boot-state");
  const lazy = await import("./plugin-frontend-lazy");
  const settled = renderHook(() => usePluginFrontendsSettled());

  await settleLazyModules(lazy.bootPluginFrontends());
  settled.rerender();
  expect(settled.result.current).toBe(false);

  await vi.waitFor(
    () => {
      settled.rerender();
      expect(settled.result.current).toBe(true);
    },
    { timeout: 5_000, interval: 50 },
  );
  expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
}, 30_000);

it("keeps re-checking after a failed plugin-list request until plugins run", async () => {
  const responses = ["starting", "error", "starting", "running"] as const;
  const fetchMock = vi.fn(async () => {
    const step =
      responses[
        Math.min(fetchMock.mock.calls.length - 1, responses.length - 1)
      ];
    return step === "error"
      ? new Response(JSON.stringify({ error: "unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        })
      : new Response(
          JSON.stringify({
            version: PLUGIN_SHELL_SUMMARY_VERSION,
            plugins: [plugin(step)],
          }),
          {
          headers: { "content-type": "application/json" },
        });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.resetModules();
  const bootState = await import("./plugin-frontend-boot-state");
  const lazy = await import("./plugin-frontend-lazy");

  await settleLazyModules(lazy.bootPluginFrontends());
  expect(bootState.isServerPluginsStarting()).toBe(true);

  await vi.waitFor(
    () => {
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(bootState.isServerPluginsStarting()).toBe(false);
    },
    { timeout: 20_000, interval: 50 },
  );
}, 40_000);
