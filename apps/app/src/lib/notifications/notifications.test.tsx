// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { toast as sonnerToast } from "sonner";
import { AppToasterView } from "@/components/AppToasterView";
import { appToast } from "@/components/ui/app-toast";
import { createPluginToast } from "./plugin-toast";
import { getNotifications, resetNotificationStore } from "./notification-store";

let verifyNoSonnerTimerAfterTeardown = false;
const originalSetTimeout = globalThis.setTimeout.bind(globalThis);
const originalClearTimeout = globalThis.clearTimeout.bind(globalThis);
let pendingSonnerTimeouts = new Map<
  Parameters<typeof globalThis.clearTimeout>[0],
  () => void
>();

beforeEach(() => {
  cleanup();
  appToast.dismiss();
  vi.restoreAllMocks();
  resetNotificationStore();
  pendingSonnerTimeouts = new Map();
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (handler, timeout, ...args) => {
      const isSonnerTimeout =
        new Error().stack?.includes("sonner/dist/index.mjs") ?? false;
      if (!isSonnerTimeout || typeof handler !== "function") {
        return originalSetTimeout(handler, timeout, ...args);
      }
      let timeoutId: ReturnType<typeof setTimeout>;
      const wrappedHandler = (...handlerArgs: Parameters<typeof handler>) => {
        pendingSonnerTimeouts.delete(timeoutId);
        handler(...handlerArgs);
      };
      timeoutId = originalSetTimeout(wrappedHandler, timeout, ...args);
      pendingSonnerTimeouts.set(timeoutId, () => wrappedHandler());
      return timeoutId;
    },
  );
  vi.spyOn(globalThis, "clearTimeout").mockImplementation((timeoutId) => {
    pendingSonnerTimeouts.delete(timeoutId);
    return originalClearTimeout(timeoutId);
  });
});

async function drainSonnerTimeouts() {
  await act(async () => {
    while (pendingSonnerTimeouts.size > 0) {
      const next = pendingSonnerTimeouts.entries().next();
      if (next.done) {
        break;
      }
      const [timeoutId, runTimeout] = next.value;
      originalClearTimeout(timeoutId);
      runTimeout();
      await Promise.resolve();
    }
  });
}

afterEach(async () => {
  const shouldVerifyTimers = verifyNoSonnerTimerAfterTeardown;
  verifyNoSonnerTimerAfterTeardown = false;
  try {
    if (vi.isFakeTimers()) {
      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });
    }
    await drainSonnerTimeouts();
    cleanup();
    sonnerToast.dismiss();
    await drainSonnerTimeouts();
    expect(pendingSonnerTimeouts.size).toBe(0);
    if (shouldVerifyTimers) {
      expect(vi.getTimerCount()).toBe(0);
    }
  } finally {
    if (shouldVerifyTimers) {
      vi.useRealTimers();
    }
    vi.restoreAllMocks();
    resetNotificationStore();
  }
});

describe("toast history", () => {
  it("leaves no Sonner timer pending after the test is torn down", () => {
    vi.useFakeTimers();
    verifyNoSonnerTimerAfterTeardown = true;
    render(<AppToasterView />);
    const toast = createPluginToast();

    act(() => toast.error("Timer cleanup probe"));

    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });

  it("collapses a toast that is replaced by its result into one entry", () => {
    appToast.message("Installing…", { id: "install" });
    appToast.error("Install failed", {
      id: "install",
      description: 'Could not resolve "@radix-ui/react-tabs"',
    });

    expect(getNotifications()).toHaveLength(1);
    expect(getNotifications()[0]?.tone).toBe("error");
    expect(getNotifications()[0]?.description).toBe(
      'Could not resolve "@radix-ui/react-tabs"',
    );
  });

  it("renders and records plugin toasts through core's toast", async () => {
    render(<AppToasterView />);
    const toast = createPluginToast();

    act(() => {
      toast.error("Sandbox boot failed", { description: "exit code 1" });
    });

    const title = await screen.findByText("Sandbox boot failed");
    expect(pendingSonnerTimeouts.size).toBeGreaterThan(0);
    expect(title.dataset.testid).toBe("app-toast-title");
    expect(
      title
        .closest(".bb-app-toast")
        ?.querySelector('[aria-label="Dismiss notification"]'),
    ).not.toBeNull();
    expect(getNotifications()[0]).toMatchObject({
      tone: "error",
      title: "Sandbox boot failed",
      description: "exit code 1",
    });

    let resolve: (value: string) => void = () => {};
    act(() => {
      toast.promise(new Promise<string>((done) => (resolve = done)), {
        id: "deploy",
        loading: "Deploying",
        success: (value) => `Deployed ${value}`,
      });
    });
    await waitFor(() => expect(screen.getByText("Deploying")).toBeDefined());
    await act(async () => resolve("v2"));
    await waitFor(() => expect(screen.getByText("Deployed v2")).toBeDefined());

    let reject: (reason: Error) => void = () => {};
    act(() => {
      toast.promise(
        new Promise<string>((_, fail) => {
          reject = fail;
        }),
        {
          id: "rollout",
          loading: "Rolling out",
          error: (reason: unknown) => ({
            message: "Rollout failed",
            description: reason instanceof Error ? reason.message : "unknown",
          }),
        },
      );
    });
    await waitFor(() => expect(screen.getByText("Rolling out")).toBeDefined());
    await act(async () => reject(new Error("quota exceeded")));
    await waitFor(() =>
      expect(screen.getByText("Rollout failed")).toBeDefined(),
    );
    expect(getNotifications()[0]).toMatchObject({
      tone: "error",
      title: "Rollout failed",
      description: "quota exceeded",
    });
    act(() => {
      toast.dismiss();
    });
    await waitFor(() => {
      expect(screen.queryAllByTestId("app-toast-title")).toHaveLength(0);
    });
  });
});
