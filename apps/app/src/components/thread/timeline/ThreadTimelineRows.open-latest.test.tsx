// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getDefaultStore } from "jotai";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { threadTimelineScrollAnchorAtomFamily } from "@/lib/thread-timeline-scroll-anchor";
import { conversationRow } from "@/test/fixtures/thread-timeline-rows";
import { settleLazyModules } from "@/test/lazy-modules";
import { useThreadUnreadDividerState } from "@/views/thread-detail/useThreadUnreadDividerState";
import { ThreadScreen } from "@/views/thread-detail/ThreadScreen";
import { makeThreadResponse } from "@/test/fixtures/thread-responses";
import type { UseThreadTimelineControllerResult } from "@/components/thread/timeline";
import { ThreadProviderContext } from "../thread-provider-context";

const THREAD_ID = "thr_main";
vi.mock("@/components/thread/toc/ThreadTableOfContents", () => ({
  ThreadTableOfContents: () => null,
}));
vi.mock("@/hooks/queries/thread-queries", async (importOriginal) => ({
  didThreadDetailBootstrapRefreshAfterMount: (
    await importOriginal<typeof import("@/hooks/queries/thread-queries")>()
  ).didThreadDetailBootstrapRefreshAfterMount,
  useThreadSpendSummary: () => ({ data: undefined }),
  isPendingInteractionStateUnknown: () => false,
  useChildThreads: () => ({ data: [] }),
  useThread: () => ({ data: undefined }),
  useThreadPendingInteractions: () => ({
    data: [],
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/queries/child-thread-pending-interactions", () => ({
  useChildThreadPendingAttention: () => [],
}));
vi.mock("@/hooks/queries/system-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/queries/system-queries")>()),
  useSystemConfig: () => ({ data: undefined }),
}));
vi.mock("@/hooks/mutations/thread-runtime-mutations", () => {
  const mutation = () => ({ isPending: false, mutateAsync: vi.fn() });
  return {
    useCreateThreadQueuedMessage: mutation,
    useEditThreadMessage: mutation,
    useSendThreadMessage: mutation,
  };
});
const rows = [100, 200, 300].map((seq) =>
  conversationRow({
    id: `answer-${seq}`,
    seq,
    role: "assistant",
    text: `Answer ${seq}`,
    createdAt: seq,
    startedAt: seq,
    turnId: `turn-${seq}`,
  }),
);

const TIMELINE = {
  activeBackgroundCommands: [],
  activePromptMode: null,
  activeThinking: null,
  activeWorkflows: [],
  contextBoundarySeq: null,
  contextWindowUsage: null,
  goal: null,
  hasOlderTimelineRows: false,
  isCatchingUpTimeline: false,
  isLoadingOlderTimelineRows: false,
  loadOlderTimelineRows: async () => {},
  modelFallback: null,
  pendingTodos: null,
  providerCommands: null,
  sessionOptions: null,
  timelineError: null,
  timelineLoading: false,
  timelineRows: rows,
} as unknown as UseThreadTimelineControllerResult;

vi.mock("@/components/thread/timeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/thread/timeline")>()),
  useThreadTimelineController: () => TIMELINE,
}));

class ResizeObserverMock implements ResizeObserver {
  static instances: ResizeObserverMock[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) {
    ResizeObserverMock.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve() {}
  disconnect() {}
  trigger() {
    if (
      [...this.targets].some((target) =>
        target.hasAttribute("data-page-scroll-viewport"),
      )
    ) {
      this.callback([], this);
    }
  }
}

let height = 3500;
let frames: Map<number, FrameRequestCallback>;

beforeEach(() => {
  height = 3500;
  frames = new Map();
  let nextHandle = 0;
  vi.useFakeTimers();
  ResizeObserverMock.instances = [];
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const handle = ++nextHandle;
    frames.set(handle, callback);
    return handle;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) =>
    frames.delete(handle),
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const area = this.closest<HTMLElement>("[data-page-scroll-viewport]");
      if (this === area) return new DOMRect(0, 0, 390, 800);
      const offset =
        this.dataset.testid === "thread-unread-divider"
          ? 900
          : this.dataset.timelineRowId === "answer-300"
            ? height - 500
            : 200;
      return new DOMRect(0, offset - (area?.scrollTop ?? 0), 390, 400);
    },
  );
});

afterEach(() => {
  cleanup();
  getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function OpenThread({
  lastReadAt,
  hasUnseenTimelineEvents,
  latestAttentionAt = 300,
  isOpening = false,
  bootstrapUpdatedAt = 0,
  isThreadQueryError = false,
  isThreadPlaceholder = false,
  isFocused = true,
}: {
  lastReadAt: number;
  hasUnseenTimelineEvents: boolean;
  latestAttentionAt?: number;
  isOpening?: boolean;
  bootstrapUpdatedAt?: number;
  isThreadQueryError?: boolean;
  isThreadPlaceholder?: boolean;
  isFocused?: boolean;
}) {
  const { placement, hasUnseenTimelineEvents: openAtLatest, landOnDivider } =
    useThreadUnreadDividerState({
      routeThreadId: THREAD_ID,
      bootstrapQuery: {
        dataUpdatedAt: bootstrapUpdatedAt,
        isFetchedAfterMount: false,
        isSuccess: bootstrapUpdatedAt > 0,
      },
      threadQuery: {
        isFetchedAfterMount: !isOpening,
        isError: isThreadQueryError,
        isPlaceholderData: isThreadPlaceholder,
      },
      isFocused,
      hasUnseenTimelineEvents,
      thread: { id: THREAD_ID, lastReadAt, latestAttentionAt },
    });
  return (
    <ThreadScreen
      resolveMentionLink={() => null}
      composer={null}
      environment={null}
      presentation={{ kind: "page" }}
      projectId="proj_landing"
      thread={makeThreadResponse({
        id: THREAD_ID,
        projectId: "proj_landing",
        status: "active",
        runtime: { displayStatus: "idle" },
      })}
      timelineEnabled={true}
      timelineHost={{
        instanceMessageActions: [],
        environmentHostName: null,
        leadingContent: null,
        messageActionSurface: "thread-view",
        onTitleAction: null,
        hasUnseenTimelineEvents: openAtLatest,
        unreadDividerAutoScroll: landOnDivider,
        unreadDividerPlacement: placement,
      }}
    />
  );
}

function renderThread(
  lastReadAt = 150,
  hasUnseenTimelineEvents = false,
  isOpening = false,
  bootstrapUpdatedAt = 0,
  isFocused = true,
  isPlaceholderData = false,
) {
  const queryClient = new QueryClient();
  let currentIsPlaceholderData = isPlaceholderData;
  const element = (
    unseen: boolean,
    latestAttentionAt = 300,
    opening = isOpening,
    queryError = false,
    focused = isFocused,
    placeholderData = currentIsPlaceholderData,
  ) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ThreadProviderContext.Provider
          value={{ providerId: "echo-agent", pluginId: "echo-provider" }}
        >
          <OpenThread
            lastReadAt={lastReadAt}
            hasUnseenTimelineEvents={unseen}
            latestAttentionAt={latestAttentionAt}
            isOpening={opening}
            bootstrapUpdatedAt={bootstrapUpdatedAt}
            isThreadQueryError={queryError}
            isThreadPlaceholder={placeholderData}
            isFocused={focused}
          />
        </ThreadProviderContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { container, rerender } = render(
    element(hasUnseenTimelineEvents, 300, isOpening, false, isFocused),
  );
  const area = container.querySelector<HTMLElement>(
    "[data-page-scroll-viewport]",
  );
  if (!area) throw new Error("Missing scroll viewport");
  Object.defineProperty(area, "scrollHeight", {
    configurable: true,
    get: () => height,
  });
  Object.defineProperty(area, "clientHeight", {
    configurable: true,
    value: 800,
  });
  return {
    area,
    catchUp: () => rerender(element(true)),
    receiveNewEvent: (latestAttentionAt = 400) =>
      rerender(element(true, latestAttentionAt)),
    receiveAttention: () => rerender(element(false, 400)),
    finishOpeningWithAttention: () => rerender(element(false, 400, false)),
    changeOpening: (opening: boolean) => rerender(element(false, 300, opening)),
    receiveOpeningAttention: () => rerender(element(false, 400, true)),
    receiveUnseenAttentionWhileHidden: () =>
      rerender(element(false, 400, false, false, false)),
    blurThread: () => rerender(element(false, 300, false, false, false)),
    focusThread: () => rerender(element(false, 400, false, false, true)),
    focusWithoutNewAttention: () =>
      rerender(element(false, 300, false, false, true)),
    receiveFreshThread: (latestAttentionAt: number) => {
      currentIsPlaceholderData = false;
      rerender(element(false, latestAttentionAt));
    },
    failOpening: () => rerender(element(false, 300, true, true)),
  };
}

function resize() {
  act(() => {
    for (const observer of ResizeObserverMock.instances) observer.trigger();
  });
}

function flushFrames() {
  act(() => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(performance.now());
  });
}

describe("opening an unseen timeline", () => {
  it("keeps the newest answer visible after the unread divider and late layout settle", () => {
    const { area } = renderThread();
    resize();
    expect(area.scrollTop).toBe(2700);
    act(() => vi.advanceTimersByTime(1));
    expect(area.scrollTop).toBe(2700);
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });

  it("repairs a virtualizer scroll correction after growth while an unseen opening is pinned", () => {
    height = 400_000;
    const { area } = renderThread();
    resize();
    expect(area.scrollTop).toBe(399_200);
    height += 100;
    area.scrollTop = 20_500;
    fireEvent.scroll(area);
    flushFrames();
    act(() => vi.advanceTimersByTime(25_000));
    expect(area.scrollTop).toBe(399_300);
  });

  it("repairs a virtualizer scroll correction while an unseen opening is pinned", () => {
    height = 400_000;
    const { area } = renderThread();
    resize();
    expect(area.scrollTop).toBe(399_200);
    area.scrollTop = 20_500;
    fireEvent.scroll(area);
    act(() => vi.advanceTimersByTime(25_000));
    expect(area.scrollTop).toBe(399_200);
  });

  it("respects browser scrolling to a timeline control reached by Tab", () => {
    const { area } = renderThread();
    resize();
    const control = document.createElement("button");
    area.append(control);
    fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true });
    act(() => control.focus());
    area.scrollTop = 200;
    fireEvent.scroll(area);
    act(() => vi.advanceTimersByTime(25_000));
    expect(area.scrollTop).toBe(200);
  });

  it("opens an existing split at its latest update when it receives focus", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, blurThread, receiveUnseenAttentionWhileHidden, focusThread } =
      renderThread(350);
    resize();
    act(() => vi.advanceTimersByTime(1));
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
    blurThread();
    receiveUnseenAttentionWhileHidden();
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
    focusThread();
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });

  it("keeps an earlier upward scroll when unseen activity arrives before refocus", () => {
    const { area, blurThread, receiveUnseenAttentionWhileHidden, focusThread } =
      renderThread(150, true);
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(2700);

    fireEvent.wheel(area, { deltaY: -500 });
    area.scrollTop = 200;
    fireEvent.scroll(area);
    flushFrames();
    expect(area.scrollTop).toBe(200);

    blurThread();
    receiveUnseenAttentionWhileHidden();
    focusThread();
    expect(area.scrollTop).toBe(200);
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it.each(["wheel", "touch", "keyboard", "pointer"])(
    "leaves deliberate upward %s scrolling alone while unseen rows settle",
    (input) => {
      const { area } = renderThread();
      resize();
      if (input === "wheel") fireEvent.wheel(area, { deltaY: -500 });
      if (input === "touch") {
        fireEvent.touchStart(area, { touches: [{ clientY: 100 }] });
        fireEvent.touchMove(area, { touches: [{ clientY: 120 }] });
      }
      if (input === "keyboard") fireEvent.keyDown(area, { key: "ArrowUp" });
      if (input === "pointer") {
        fireEvent.pointerDown(area, { clientX: 10, clientY: 10 });
        fireEvent.pointerMove(window, { clientX: 10, clientY: 20 });
      }
      area.scrollTop = 200;
      fireEvent.scroll(area);
      if (input === "pointer") fireEvent.pointerUp(window);
      if (input === "touch") fireEvent.touchEnd(area);
      act(() => vi.advanceTimersByTime(1));
      height += 600;
      resize();
      flushFrames();
      expect(area.scrollTop).toBe(200);
    },
  );

  it("opens at the latest answer even with an anchor saved on an older visit", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area } = renderThread();
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    expect(area.scrollTop).toBe(2700);
  });

  it("preserves the saved reading position when the thread has no unseen updates", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area } = renderThread(350);
    resize();
    act(() => vi.advanceTimersByTime(1));
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it("ignores a saved anchor for unseen streaming events without a new attention marker", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area } = renderThread(350, true);
    resize();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });

  it("preserves a seen thread's reading position when new attention arrives after opening", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, receiveAttention } = renderThread(350);
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    expect(area.scrollTop).toBe(200);
    receiveAttention();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it("catches unseen attention from fresh metadata after a cached seen placeholder", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, finishOpeningWithAttention } = renderThread(350, false, true);
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    expect(area.scrollTop).toBe(200);
    finishOpeningWithAttention();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });

  it("never re-arms a settled opening when the bootstrap freshness signal changes", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, changeOpening, receiveOpeningAttention } = renderThread(
      350,
      false,
      true,
      Date.now(),
    );
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    expect(area.scrollTop).toBe(200);
    act(() => vi.advanceTimersByTime(6000));
    changeOpening(true);
    receiveOpeningAttention();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it("keeps the restored position when attention follows opening settlement", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, changeOpening, receiveAttention } = renderThread(
      350,
      false,
      true,
    );
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    changeOpening(false);
    receiveAttention();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it("settles an opening when a refetch errors with cached thread data", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, failOpening, receiveOpeningAttention } = renderThread(
      350,
      false,
      true,
    );
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    failOpening();
    receiveOpeningAttention();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it.each([false, true])(
    "handles late unseen data while respecting user input=%s",
    (userScrolled) => {
      getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
        rowId: "answer-100",
        offsetWithinRow: 0,
        atBottom: false,
      });
      const { area, catchUp } = renderThread(350);
      resize();
      act(() => vi.advanceTimersByTime(1));
      flushFrames();
      resize();
      expect(area.scrollTop).toBe(200);
      if (userScrolled) {
        fireEvent.wheel(area, { deltaY: -100 });
        area.scrollTop = 100;
        fireEvent.scroll(area);
      }
      catchUp();
      height += 600;
      resize();
      flushFrames();
      expect(area.scrollTop).toBe(userScrolled ? 100 : 3300);
    },
  );

  it("keeps a settled read position when a new event arrives immediately", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, changeOpening, receiveNewEvent } = renderThread(
      350,
      false,
      true,
    );
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    changeOpening(false);
    expect(area.scrollTop).toBe(200);
    receiveNewEvent();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it("opens at newest when unseen catch-up arrives after 25 seconds of opening", () => {
    const { area, catchUp } = renderThread(150, false, true);
    resize();
    act(() => vi.advanceTimersByTime(25_000));
    catchUp();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });

  it("follows a new event when already at the bottom", () => {
    const { area, receiveNewEvent } = renderThread(350);
    resize();
    area.scrollTop = height - area.clientHeight;
    fireEvent.scroll(area);
    receiveNewEvent();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });

  it("opens at newest when new attention arrives while a read cache is opening", () => {
    const { area, catchUp, receiveOpeningAttention } = renderThread(
      350,
      false,
      true,
    );
    resize();
    receiveOpeningAttention();
    act(() => vi.advanceTimersByTime(25_000));
    catchUp();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });

  it("keeps a read restored position when the same thread becomes focused", () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, blurThread, focusWithoutNewAttention } = renderThread(350);
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    expect(area.scrollTop).toBe(200);
    blurThread();
    focusWithoutNewAttention();
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(200);
  });

  it("test-change-reason: upstream holds tracked lazy imports, so the lazy message time is settled before layout; opens at newest when fresh unread data replaces a settled read placeholder", async () => {
    getDefaultStore().set(threadTimelineScrollAnchorAtomFamily(THREAD_ID), {
      rowId: "answer-100",
      offsetWithinRow: 0,
      atBottom: false,
    });
    const { area, receiveFreshThread } = renderThread(
      350,
      false,
      true,
      Date.now(),
      true,
      true,
    );
    await settleLazyModules();
    resize();
    act(() => vi.advanceTimersByTime(1));
    flushFrames();
    resize();
    expect(area.scrollTop).toBe(200);
    receiveFreshThread(400);
    height += 600;
    resize();
    flushFrames();
    expect(area.scrollTop).toBe(3300);
  });
});
