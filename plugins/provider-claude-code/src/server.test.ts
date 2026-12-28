import { describe, expect, it } from "vitest";
import type { PluginProviderOptionsContext } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import claudeCodePlugin from "../server.js";

async function loadClaudeCodePlugin(settings: Record<string, boolean> = {}) {
  const host = createFakePluginHost({
    pluginId: "provider-claude-code",
    settings,
  });
  await claudeCodePlugin(host.bb);
  const declaration = host.harness.registrations.providerRegistrations.find(
    (entry) => entry.id === "claude-code",
  );
  if (declaration === undefined) {
    throw new Error("expected Claude Code to be registered");
  }
  return { declaration, host };
}

function providerOptions(
  declaration: Awaited<ReturnType<typeof loadClaudeCodePlugin>>["declaration"],
  settings: PluginProviderOptionsContext["settings"],
) {
  const deriveProviderOptions = declaration.deriveProviderOptions;
  if (deriveProviderOptions === undefined) {
    throw new Error("expected Claude Code provider options");
  }
  return deriveProviderOptions({
    threadId: "thread-1",
    projectId: "project-1",
    model: "claude-sonnet-5",
    permissionMode: "accept-edits",
    settings,
  });
}

describe("the Claude Code provider settings", () => {
  it("keeps the Claude Code sandbox on by default and derives an explicit opt-out", async () => {
    const { declaration, host } = await loadClaudeCodePlugin();

    expect(
      host.harness.registrations.settingsDescriptors.sandboxEnabled,
    ).toMatchObject({ type: "boolean", default: true });
    expect(providerOptions(declaration, {}).sandboxEnabled).toBe(true);
    expect(
      providerOptions(declaration, { sandboxEnabled: false }).sandboxEnabled,
    ).toBe(false);
  });
});

describe("the Claude Code terminal launch", () => {
  async function launchArgs(settings: Record<string, boolean>) {
    const { declaration } = await loadClaudeCodePlugin(settings);
    return declaration.experimental_nativeTerminal?.launchArgs;
  }

  it("skips every permission check unless approvals are on", async () => {
    expect(await launchArgs({})).toEqual(["--dangerously-skip-permissions"]);
  });

  it("can ask the user once approvals are on, without asking for everyday tools", async () => {
    const args = await launchArgs({ fullAccessApprovalsEnabled: true });

    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args?.slice(0, 3)).toEqual([
      "--allow-dangerously-skip-permissions",
      "--permission-mode",
      "acceptEdits",
    ]);
    const allowed = args?.at(3)?.replace("--allowedTools=", "").split(",");
    expect(args).toHaveLength(4);
    expect(allowed).toEqual(expect.arrayContaining(["Bash", "Write"]));
    expect(allowed).not.toContain("Artifact");
  });
});
