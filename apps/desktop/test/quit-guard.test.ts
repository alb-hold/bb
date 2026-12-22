import { describe, expect, it, vi } from "vitest";
import { createDesktopQuitController } from "../src/desktop-quit.js";
import {
  queryQuitActivity,
  readDesktopQuitActivityStatus,
  type QuitActivity,
} from "../src/quit-guard.js";

function harness(args: {
  confirmDesktopQuit?: boolean;
  runningAgentCount?: number;
  activity: QuitActivity | Error;
}) {
  const readActivity = vi.fn(async () => {
    if (args.activity instanceof Error) throw args.activity;
    return args.activity;
  });
  const deps = {
    readStatus: () =>
      readDesktopQuitActivityStatus({
        readServerStatus: async () => ({
          confirmDesktopQuit: args.confirmDesktopQuit ?? true,
          runningAgentCount: args.runningAgentCount ?? 0,
        }),
        readActivity,
      }),
    confirm: vi.fn(async (_count: number | null) => ({
      quit: false,
      dontAskAgain: false,
    })),
    disableConfirmation: vi.fn(async () => {}),
    finishQuit: vi.fn(async () => {}),
    quitApplication: vi.fn(),
    requestQuit: vi.fn(),
    onError: vi.fn(),
  };
  return { deps, readActivity, controller: createDesktopQuitController(deps) };
}

async function quit(h: ReturnType<typeof harness>) {
  h.controller.beforeQuit({ preventDefault() {} });
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("quitting with native terminals", () => {
  it("asks for an idle thread with an attached native terminal", async () => {
    const h = harness({ activity: { activeThreads: 0, nativeTerminals: 1 } });
    await quit(h);
    expect(h.deps.confirm).toHaveBeenCalledWith(1);
    expect(h.deps.finishQuit).not.toHaveBeenCalled();
  });

  it("counts running agents and native terminals together", async () => {
    const h = harness({
      runningAgentCount: 16,
      activity: { activeThreads: 16, nativeTerminals: 2 },
    });
    await quit(h);
    expect(h.deps.confirm).toHaveBeenCalledWith(18);
  });

  it("quits without asking when nothing is running", async () => {
    const h = harness({ activity: { activeThreads: 0, nativeTerminals: 0 } });
    await quit(h);
    expect(h.deps.confirm).not.toHaveBeenCalled();
    expect(h.deps.finishQuit).toHaveBeenCalledOnce();
  });

  it("asks when the native terminal count cannot be read", async () => {
    const h = harness({ activity: new Error("timed out") });
    await quit(h);
    expect(h.deps.confirm).toHaveBeenCalledWith(null);
    expect(h.deps.finishQuit).not.toHaveBeenCalled();
  });

  it("does not look up terminals or ask when the confirmation is off", async () => {
    const h = harness({
      confirmDesktopQuit: false,
      runningAgentCount: 3,
      activity: new Error("timed out"),
    });
    await quit(h);
    expect(h.readActivity).not.toHaveBeenCalled();
    expect(h.deps.confirm).not.toHaveBeenCalled();
    expect(h.deps.finishQuit).toHaveBeenCalledOnce();
  });
});

it("counts only non-archived threads without scanning archived native terminals", async () => {
  const urls: string[] = [];
  const archivedThreads = Array.from({ length: 5000 }, (_, i) => ({
    id: `archived-${i}`,
    status: "active",
    nativeTerminal: true,
  }));
  const result = await queryQuitActivity({
    serverUrl: "http://localhost:3000",
    signal: new AbortController().signal,
    fetchImpl: async (input) => {
      const url = String(input);
      urls.push(url);
      const data = url.endsWith("native-terminal")
        ? {
            terminal: {
              status: url.includes("thread3") ? "exited" : "running",
            },
          }
        : url.endsWith("archived=true")
          ? archivedThreads
          : [
              { id: "thread1", status: "idle", nativeTerminal: true },
              { id: "thread2", status: "active" },
              { id: "thread3", status: "idle", nativeTerminal: true },
            ];
      return new Response(JSON.stringify(data));
    },
  });
  expect(urls).toEqual([
    "http://localhost:3000/api/v1/threads?includeHidden=true&archived=false",
    "http://localhost:3000/api/v1/threads/thread1/native-terminal",
    "http://localhost:3000/api/v1/threads/thread3/native-terminal",
  ]);
  expect(result).toEqual({ activeThreads: 1, nativeTerminals: 1 });
});
