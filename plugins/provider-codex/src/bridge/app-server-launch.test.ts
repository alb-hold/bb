import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAppServerLaunch } from "./bridge.js";

let configHome: string;
beforeEach(() => {
  configHome = mkdtempSync(path.join(os.tmpdir(), "bb-codex-launch-"));
});
afterEach(() => {
  rmSync(configHome, { recursive: true, force: true });
});

describe("Codex Account Pool launch", () => {
  it.each(["https://bb.example/pool/v1", "https://bb.example/pool/v1/"])(
    "uses the same pool for models and responses at %s",
    (poolBaseUrl) => {
      const launch = resolveAppServerLaunch({
        CODEX_HOME: configHome,
        CODEX_OPENAI_BASE_URL: poolBaseUrl,
        CODEX_POOL_AUTH_TOKEN: "secret-machine-token",
      });
      expect(launch.command).toBe("codex");
      expect(
        launch.args.some((arg) => arg.startsWith("openai_base_url=")),
      ).toBe(false);
      expect(launch.args).toContain('model_provider="bb-account-pool"');
      expect(launch.args).toContain(
        'model_providers.bb-account-pool.model_catalog_url="https://bb.example/pool/v1/models"',
      );
      expect(launch.args).toContain(
        "model_providers.bb-account-pool.request_max_retries=11",
      );
      expect(launch.args).toContain(
        "model_providers.bb-account-pool.stream_max_retries=11",
      );
      for (const setting of [
        "model_providers.bb-account-pool.request_max_retries=11",
        "model_providers.bb-account-pool.stream_max_retries=11",
      ]) {
        expect(launch.args[launch.args.indexOf(setting) - 1]).toBe("-c");
      }
      const streamRetries = Number(
        launch.args
          .find((arg) =>
            arg.startsWith("model_providers.bb-account-pool.stream_max_retries="),
          )
          ?.split("=")[1],
      );
      const requestRetries = Number(
        launch.args
          .find((arg) =>
            arg.startsWith(
              "model_providers.bb-account-pool.request_max_retries=",
            ),
          )
          ?.split("=")[1],
      );
      const retryCount = 11;
      const retryDelaysMs = Array.from(
        { length: retryCount },
        (_, retry) => 200 * 2 ** retry,
      );
      const minimumRetryBudgetMs = retryDelaysMs.reduce(
        (total, delay) => total + delay * 0.9,
        0,
      );
      const maximumRetryBudgetMs = retryDelaysMs.reduce(
        (total, delay) => total + delay * 1.1,
        0,
      );
      expect(streamRetries).toBe(retryCount);
      expect(requestRetries).toBe(retryCount);
      expect(minimumRetryBudgetMs).toBeGreaterThanOrEqual(180_000);
      expect(maximumRetryBudgetMs).toBeLessThanOrEqual(600_000);
      expect(launch.args).toContain(
        'model_providers.bb-account-pool.env_http_headers.x-bb-account-pool-token="CODEX_POOL_AUTH_TOKEN"',
      );
      expect(launch.args).toContain(
        "model_providers.bb-account-pool.supports_websockets=false",
      );
      expect(launch.args).toContain(
        "model_providers.bb-account-pool.requires_openai_auth=false",
      );
      expect(launch.args).not.toContain(
        "model_providers.bb-account-pool.requires_openai_auth=true",
      );
      expect(launch.args).toContain('cli_auth_credentials_store="ephemeral"');
      expect(launch.args).toContain(
        'model_providers.bb-account-pool.auth={command="printenv",args=["CODEX_POOL_AUTH_TOKEN"]}',
      );
      expect(launch.args).toContain(
        'shell_environment_policy.filters={"CODEX_*POOL*"="exclude","BB_ACCOUNT_POOL_*"="exclude","CODEX_OPENAI_BASE_URL"="exclude"}',
      );

      expect(JSON.stringify(launch.args)).not.toContain("secret-machine-token");
    },
  );

  it("leaves Codex's default transport alone when the pool is not routed", () => {
    const launch = resolveAppServerLaunch({});
    expect(launch).toEqual({ command: "codex", args: ["app-server"] });
    expect(JSON.stringify(launch.args)).not.toContain("supports_websockets");
  });

  it("does not partially route when either required variable is missing", () => {
    expect(
      resolveAppServerLaunch({
        CODEX_OPENAI_BASE_URL: "https://bb.example/pool/v1",
      }),
    ).toEqual({
      command: "codex",
      args: ["app-server"],
    });
  });
});

describe("Codex Account Pool isolation", () => {
  it.each([
    { label: "base URL", env: { CODEX_OPENAI_BASE_URL: "" } },
    { label: "hub token", env: { CODEX_POOL_AUTH_TOKEN: "" } },
    {
      label: "both values",
      env: { CODEX_OPENAI_BASE_URL: "", CODEX_POOL_AUTH_TOKEN: "" },
    },
  ])(
    "drops pool routing when an inherited $label is neutralised with an empty value",
    (args) => {
      const launch = resolveAppServerLaunch({
        CODEX_OPENAI_BASE_URL: "https://parent.example/pool/v1",
        CODEX_POOL_AUTH_TOKEN: "inherited-parent-token",
        ...args.env,
      });
      expect(launch).toEqual({ command: "codex", args: ["app-server"] });
      expect(JSON.stringify(launch.args)).not.toContain("parent.example");
      expect(JSON.stringify(launch.args)).not.toContain(
        "inherited-parent-token",
      );
    },
  );
});
