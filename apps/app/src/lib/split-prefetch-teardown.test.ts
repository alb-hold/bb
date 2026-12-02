// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("does not access document when a queued drain fires after teardown", async () => {
  vi.resetModules();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "Date"],
  });
  const { queueSplitPreload, startSplitPreloading } =
    await import("./split-prefetch");
  startSplitPreloading();
  queueSplitPreload(async () => {});
  vi.advanceTimersByTime(50);
  vi.stubGlobal("document", undefined);
  expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
});
