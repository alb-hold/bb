import { describe, expect, it } from "vitest";
import { describeQuitPrompt } from "../src/desktop-quit-prompt.js";

describe("the quit dialog text", () => {
  it("says agents keep working and by when to open bb again", () => {
    expect(
      describeQuitPrompt({
        platform: "darwin",
        count: 20,
        nativeTerminals: 16,
      }),
    ).toEqual({
      message:
        "4 agents and 16 attached native terminals are active on this Mac's bb server",
      detail:
        "Agents keep working while bb is closed, and bb reconnects to them when it opens. Open bb again within 30 minutes, or agents without an attached terminal stop. An agent that is still starting may stop.",
    });
  });

  it.each([1, 3, null])(
    "never says quitting stops the agents (%s)",
    (count) => {
      const { detail } = describeQuitPrompt({
        platform: "darwin",
        count,
        nativeTerminals: 0,
      });
      expect(detail).toContain("Agents keep working while bb is closed");
      expect(detail).not.toMatch(/quitting bb stops/iu);
    },
  );

  it("gives attached terminals their own time limit", () => {
    expect(
      describeQuitPrompt({ platform: "linux", count: 1, nativeTerminals: 1 }),
    ).toEqual({
      message:
        "1 attached native terminal is active on this computer's bb server",
      detail:
        "It keeps running while bb is closed. Open bb again within 6 hours, or it stops.",
    });
  });

  it("does not promise survival on Windows", () => {
    expect(
      describeQuitPrompt({ platform: "win32", count: 2, nativeTerminals: 0 }),
    ).toEqual({
      message: "2 agents are working on this computer's bb server",
      detail: "Quitting bb may stop them.",
    });
  });
});
