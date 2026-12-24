import { describe, expect, it } from "vitest";
import { resolveThreadEnvironment } from "./thread-shell-environment.js";

describe("resolveThreadEnvironment", () => {
  it("records a value only for entries that opt in, while the provider gets every real value", () => {
    const result = resolveThreadEnvironment({
      baseShellEnv: {
        GITHUB_TOKEN: "shell-github-token",
        DATABASE_URL: "postgres://user:shell-db-password@db/app",
        BB_SERVER_URL: "http://127.0.0.1:3334",
      },
      contributedEnv: [
        {
          name: "ANTHROPIC_AUTH_TOKEN",
          value: "plugin-hub-token",
          source: { plugin: "account-pool" },
          reason: "Route through the hub",
          recordValue: false,
        },
        {
          name: "ANTHROPIC_BASE_URL",
          value: { serverPath: "/plugins/account-pool/anthropic" },
          source: { plugin: "account-pool" },
          reason: "Route through the hub",
          recordValue: true,
        },
        {
          name: "GH_TOKEN",
          value: "core-git-token",
          source: { core: "machine-git" },
          reason: "Server gh login",
          recordValue: false,
        },
      ],
      environmentId: "env-1",
      projectId: "project-1",
      threadId: "thread-1",
    });

    expect(result.envVars).toMatchObject({
      GITHUB_TOKEN: "shell-github-token",
      DATABASE_URL: "postgres://user:shell-db-password@db/app",
      ANTHROPIC_AUTH_TOKEN: "plugin-hub-token",
      ANTHROPIC_BASE_URL:
        "http://127.0.0.1:3334/plugins/account-pool/anthropic",
      GH_TOKEN: "core-git-token",
      BB_THREAD_ID: "thread-1",
    });
    expect(result.entries).toEqual(
      expect.arrayContaining([
        { name: "GITHUB_TOKEN", source: "shell" },
        { name: "DATABASE_URL", source: "shell" },
        { name: "BB_THREAD_ID", source: "shell" },
        {
          name: "ANTHROPIC_AUTH_TOKEN",
          source: { plugin: "account-pool" },
          reason: "Route through the hub",
        },
        {
          name: "ANTHROPIC_BASE_URL",
          source: { plugin: "account-pool" },
          value: "http://127.0.0.1:3334/plugins/account-pool/anthropic",
          reason: "Route through the hub",
        },
        {
          name: "GH_TOKEN",
          source: { core: "machine-git" },
          reason: "Server gh login",
        },
      ]),
    );
    expect(
      result.entries
        .filter((entry) => "value" in entry)
        .map(({ name }) => name),
    ).toEqual(["ANTHROPIC_BASE_URL"]);
  });

  it("omits shell, plugin, and core values from reported entries when recordValue is false", () => {
    const resolved = resolveThreadEnvironment({
      baseShellEnv: {
        PATH: "/fake/shell/bin",
        BB_SERVER_URL: "http://127.0.0.1:3334",
        STALE_MACHINE_TOKEN: "fake-machine-secret-789",
      },
      contributedEnv: [
        {
          name: "FAKE_PLUGIN_TOKEN",
          value: "fake-secret-123",
          source: { plugin: "fake-pool" },
          reason: "Route the agent through the fake pool",
          recordValue: false,
        },
        {
          name: "FAKE_PROXY_URL",
          value: { serverPath: "/plugins/fake-pool/proxy" },
          source: { plugin: "fake-pool" },
          reason: "Use the pool proxy",
          recordValue: false,
        },
        {
          name: "GH_TOKEN",
          value: "fake-core-secret-456",
          source: { core: "machine-git" },
          reason: "Server gh login",
          recordValue: false,
        },
      ],
      environmentId: "env-1",
      threadId: "thread-1",
    });

    expect(resolved.envVars).toMatchObject({
      PATH: "/fake/shell/bin",
      FAKE_PLUGIN_TOKEN: "fake-secret-123",
      FAKE_PROXY_URL: "http://127.0.0.1:3334/plugins/fake-pool/proxy",
      GH_TOKEN: "fake-core-secret-456",
      STALE_MACHINE_TOKEN: "fake-machine-secret-789",
    });
    const reported = JSON.stringify(resolved.entries);
    expect(reported).not.toContain("fake-secret-123");
    expect(reported).not.toContain("fake-core-secret-456");
    expect(reported).not.toContain("fake-machine-secret-789");
    expect(reported).not.toContain("/plugins/fake-pool/proxy");
  });
});
