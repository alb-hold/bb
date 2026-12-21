import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildWorkspaceWriteSandbox } from "./session-options.js";
import {
  applyPinnedSettings,
  selectPinnedSettingsEnv,
} from "./pinned-settings.js";

describe("applyPinnedSettings", () => {
  it("writes the workspace sandbox unchanged", () => {
    const sandbox = buildWorkspaceWriteSandbox({
      cwd: "/workspace",
      instructionMode: "append",
      permissionMode: "acceptEdits",
      permissionScope: "workspace",
      serviceTier: "standard",
      workflowsEnabled: false,
      chromeEnabled: false,
      disable1MContext: false,
      artifactsEnabled: false,
      sandboxEnabled: true,
      additionalWorkspaceWriteRoots: [],
    });
    const source = mkdtempSync(join(tmpdir(), "bb-settings-source-"));
    try {
      const pinned = applyPinnedSettings({
        cwd: source,
        systemPrompt: "test",
        sandbox,
        env: { BB_CLAUDE_SETTINGS_ENV_PIN: "PINNED", PINNED: "value" },
      });
      try {
        const settingsPath = pinned.options.settings;
        expect(typeof settingsPath).toBe("string");
        if (typeof settingsPath !== "string") throw new Error("missing settings file");
        expect(JSON.parse(readFileSync(settingsPath, "utf8")).sandbox).toEqual(
          sandbox,
        );
      } finally {
        pinned.release();
      }
    } finally {
      rmSync(source, { force: true, recursive: true });
    }
  });
});

describe("selectPinnedSettingsEnv", () => {
  it("copies the listed variables and blanks the ones the launch env lacks", () => {
    expect(
      selectPinnedSettingsEnv({
        BB_CLAUDE_SETTINGS_ENV_PIN: "A_ONE, B_TWO,C_THREE",
        A_ONE: "1",
        B_TWO: "",
      }),
    ).toEqual({ A_ONE: "1", B_TWO: "", C_THREE: "" });
  });

  it("returns null without the marker and ignores invalid names and the marker itself", () => {
    expect(selectPinnedSettingsEnv({ A_ONE: "1" })).toBeNull();
    expect(
      selectPinnedSettingsEnv({
        BB_CLAUDE_SETTINGS_ENV_PIN: "BB_CLAUDE_SETTINGS_ENV_PIN,1BAD,A-B,,",
      }),
    ).toBeNull();
  });
});
