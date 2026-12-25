import { describe, expect, it, vi } from "vitest";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  collectLogPayloads,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerStatusCommand } from "../../commands/status.js";

describe("bb status command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerStatusCommand(program, () => "http://server");

  it("bb status prints the context it has and fails when the server does not know it", async () => {
    vi.stubEnv("BB_PROJECT_ID", "proj-1");
    vi.stubEnv("BB_THREAD_ID", "thread-1");
    const missing = async () =>
      new Response(JSON.stringify({ code: "not_found", error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    stubServerApi({
      "v1.projects.:id.$get": vi.fn(missing),
      "v1.threads.:id.$get": vi.fn(missing),
    });

    await expect(runCommand(["status"], register)).rejects.toThrow(
      "process.exit:1",
    );

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain("Project: proj-1");
    expect(lines).toContain("Thread: thread-1");
    expect(console.error).toHaveBeenCalledWith(
      "Error: The context project proj-1 and thread thread-1 was not found on the server",
    );
  });

  it("bb status prints environment without fetching hosts", async () => {
    vi.stubEnv("BB_PROJECT_ID", "proj-1");
    vi.stubEnv("BB_THREAD_ID", "thread-1");

    const getProject = vi.fn(async () => ({
      id: "proj-1",
      name: "Alpha",
    }));
    const getThread = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-1",
        projectId: "proj-1",
        providerId: "codex",
        environmentId: "env-1",
      }),
    );
    const getEnvironment = vi.fn(async () =>
      fixtures.makeEnvironment({
        id: "env-1",
        projectId: "proj-1",
        hostId: "host-remote",
      }),
    );
    stubServerApi({
      "v1.projects.:id.$get": getProject,
      "v1.threads.:id.$get": getThread,
      "v1.environments.:id.$get": getEnvironment,
      "v1.threads.:id.head-state.$get": vi.fn(async () => ({
        pendingTodos: null,
      })),
      "v1.threads.$get": vi.fn(async () => []),
    });

    await runCommand(["status"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Environment: Working locally (env-1)",
    );
  });

  it("bb status reports only the unreachable server when every request fails", async () => {
    vi.stubEnv("BB_PROJECT_ID", "proj-1");
    vi.stubEnv("BB_THREAD_ID", "thread-1");
    vi.mocked(fetch).mockRejectedValue(new TypeError("fetch failed"));
    const unreachable = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    stubServerApi({
      "v1.projects.:id.$get": unreachable,
      "v1.threads.:id.$get": unreachable,
    });

    await expect(runCommand(["status"], register)).rejects.toThrow(
      "process.exit:1",
    );

    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      "Project: proj-1",
      "",
      "Thread: thread-1",
    ]);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["Error: The bb server at http://server did not answer: fetch failed"],
    ]);
  });

  it("bb status prints live /health version, commit, and launchId in human and --json output", async () => {
    const commitSha = "bec11ae582c712d015c2855a024b488c1cfd7738";
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "0.50.1",
            commit: commitSha,
            launchId: "launch-123",
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/system/config")) {
        return new Response(JSON.stringify({ dataDir: "/data/bb" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ plugins: [] }), {
        headers: { "Content-Type": "application/json" },
      });
    });
    stubServerApi({
      "v1.plugins.$get": async () => ({ plugins: [] }),
    });

    await runCommand(["status"], register);
    const humanLines = collectLogLines(vi.mocked(console.log));
    expect(humanLines).toContain("Server:");
    expect(humanLines).toContain("  Version: 0.50.1");
    expect(humanLines).toContain(`  Commit: ${commitSha}`);
    expect(humanLines).toContain("  Launch ID: launch-123");

    vi.mocked(console.log).mockClear();
    await runCommand(["status", "--json"], register);
    const jsonOutput = JSON.parse(
      collectLogPayloads(vi.mocked(console.log)).join("\n"),
    ) as {
      server?: {
        version: string;
        commit: string;
        launchId: string | null;
      } | null;
    };
    expect(jsonOutput.server).toEqual({
      version: "0.50.1",
      commit: commitSha,
      launchId: "launch-123",
    });
  });

  it("bb status reports unknown commit and null launchId when /health omits launchId", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "0.0.0-dev",
            commit: "unknown",
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ dataDir: "/data/bb", plugins: [] }),
        { headers: { "Content-Type": "application/json" } },
      );
    });

    await runCommand(["status"], register);
    const humanLines = collectLogLines(vi.mocked(console.log));
    expect(humanLines).toContain("Server:");
    expect(humanLines).toContain("  Version: 0.0.0-dev");
    expect(humanLines).toContain("  Commit: unknown");
    expect(humanLines).toContain("  Launch ID: (not set)");

    vi.mocked(console.log).mockClear();
    await runCommand(["status", "--json"], register);
    const jsonOutput = JSON.parse(
      collectLogPayloads(vi.mocked(console.log)).join("\n"),
    ) as {
      server?: {
        version: string;
        commit: string;
        launchId: string | null;
      } | null;
    };
    expect(jsonOutput.server).toEqual({
      version: "0.0.0-dev",
      commit: "unknown",
      launchId: null,
    });
  });
});

function stubServer(plugins: Array<{ id: string; status: string }>): void {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.endsWith("/api/v1/system/config")
      ? { dataDir: "/data/bb" }
      : {
          plugins: plugins.map(({ id, status }) => ({
            id,
            status,
            statusDetail: null,
            source: `path:/plugins/${id}`,
            rootDir: `/plugins/${id}`,
            version: "1.0.0",
            provenance: "direct",
            publisherLabel: null,
            isOrphanedBuiltin: false,
            sourceDisplay: `path · /plugins/${id}`,
            sourceNotice: null,
            updateState: {},
            enabled: true,
            description: null,
            name: null,
            icon: null,
            iconUrl: null,
            handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
            services: [],
            schedules: [],
            cliCommand: null,
            hasSettings: false,
            app: { hasApp: false, bundle: null },
            logoUrl: null,
            logoDarkUrl: null,
          })),
        };
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  });
}

describe("bb status plugin attention", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerStatusCommand(
      program,
      () => "http://server",
      () => ({ serverUrl: "http://server" }),
    );

  it("names enabled plugins that are not running (#1915)", async () => {
    stubServer([
      { id: "notify", status: "incompatible" },
      { id: "ok", status: "running" },
    ]);

    await runCommand(["status"], register);

    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).toContain(
      "1 plugin not running (notify: incompatible). Run bb plugin list.",
    );
  });
});
