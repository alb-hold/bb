// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { SidebarBootstrapResponse } from "@bb/server-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadListEntry } from "@bb/test-helpers/domain-fixtures";
import { request } from "@/lib/api";
import { apiClient } from "@/lib/api-server";
import {
  resetSidebarBootstrapCacheForTest,
  writeCachedSidebarBootstrap,
} from "@/lib/sidebar-bootstrap-cache";
import { useSidebarThreads } from "@/lib/plugin-sidebar-hooks";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { createRealtimeCacheEffects } from "@/hooks/realtime-cache-effects";
import { hashKey } from "@tanstack/react-query";
import {
  sidebarNavigationPagesQueryKey,
  sidebarNavigationQueryKey,
} from "./query-keys";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, request: vi.fn() };
});

vi.mock("@/lib/api-server", () => ({
  apiClient: { "sidebar-bootstrap": { $get: vi.fn(() => ({})) } },
  fetchWithDeviceHandoffSubmission: vi.fn(),
}));

vi.mock("@/hooks/useRealtimeSubscription", () => ({
  useEnvironmentListRealtimeSubscription: vi.fn(),
  useHostListRealtimeSubscription: vi.fn(),
  useProjectListRealtimeSubscription: vi.fn(),
  useThreadListRealtimeSubscription: vi.fn(),
}));

vi.mock("@/hooks/queries/thread-queries", () => ({
  useThreads: () => ({
    data: undefined,
    isError: false,
  }),
  useArchivedThreads: () => ({
    data: undefined,
    isLoadingError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(async () => undefined),
  }),
}));

vi.mock("@/hooks/queries/host-queries", () => ({
  useHosts: () => ({ data: [] }),
}));

vi.mock("@/components/thread/ThreadActionsProvider", () => ({
  useThreadActions: () => ({
    requestArchive: vi.fn(),
    requestDelete: vi.fn(),
    togglePin: vi.fn(),
    toggleRead: vi.fn(),
  }),
}));

vi.mock("@/hooks/mutations/thread-state-mutations", () => ({
  usePinThread: () => ({ mutateAsync: vi.fn() }),
  useUnpinThread: () => ({ mutateAsync: vi.fn() }),
  useUpdateThread: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock("@/components/ui/app-route-anchor", () => ({
  useRouteNavigate: () => vi.fn(),
}));

vi.mock("@bb/shared-ui/hooks/use-compact-viewport", () => ({
  useIsCompactViewport: () => false,
}));

vi.mock("@/lib/root-compose-selection", () => ({
  useSetRootComposeProjectId: () => vi.fn(),
}));

vi.mock("@/hooks/queries/environment-provider-queries", () => ({
  useSystemEnvironmentProviders: () => ({ providers: undefined }),
}));

vi.mock("@/hooks/useQuickCreateProject", () => ({
  useQuickCreateProject: () => ({
    isAvailable: true,
    isCreating: false,
    openCreateDialog: vi.fn(),
  }),
  useQuickCreateProjectController: () => ({
    isAvailable: true,
    isCreating: false,
    openCreateDialog: vi.fn(),
  }),
}));

vi.mock("@/hooks/usePromptDraftStorage", () => ({
  usePromptDraftHasInput: () => false,
  usePromptDraftInputThreadIds: () => new Set<string>(),
}));

const THREAD_ID = "thr_working_row";

function snapshotWith(
  status: "idle" | "active" | "error",
  updatedAt: number,
  extraThreads: ReturnType<typeof makeThreadListEntry>[] = [],
): SidebarBootstrapResponse {
  const thread = makeThreadListEntry({
    id: THREAD_ID,
    projectId: "proj_app",
    providerId: "acp-antigravity-acp",
    nativeTerminal: true,
    status,
    updatedAt,
    runtime: { displayStatus: status },
  });
  return makeSidebarBootstrapResponse({
    projects: [
      makeProjectWithThreadsResponse({
        id: "proj_app",
        name: "App",
        threads: [thread, ...extraThreads],
      }),
    ],
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.clear();
  resetSidebarBootstrapCacheForTest();
});

describe("sidebar row status across the complete-query reset", () => {
  it("keeps a working row working while a partial pages refetch resets the complete query", async () => {
    const stale = snapshotWith("idle", 1_000);
    const live = snapshotWith("active", 2_000);
    let phase: "complete" | "partial" = "complete";
    vi.mocked(request).mockImplementation((async (
      _pending: unknown,
      onResponse?: (response: Response) => void,
    ) => {
      const isPartial = phase === "partial";
      onResponse?.(
        new Response(null, {
          headers: isPartial ? { "X-BB-Next-Cursor": "c1" } : {},
        }),
      );
      return isPartial ? live : stale;
    }) as never);
    vi.mocked(apiClient["sidebar-bootstrap"].$get).mockImplementation(
      (() => ({})) as never,
    );

    const harness = createQueryClientTestHarness();
    const effects = createRealtimeCacheEffects({
      queryClient: harness.queryClient,
    });
    const observed: Array<string | undefined> = [];
    const { result } = renderHook(
      () => {
        const state = useSidebarThreads();
        const row = state.threads.find((thread) => thread.id === THREAD_ID);
        observed.push(row?.runtimeStatus);
        return row;
      },
      { wrapper: harness.wrapper },
    );
    await waitFor(() => expect(result.current?.runtimeStatus).toBe("idle"));
    writeCachedSidebarBootstrap(stale);

    const activeRow = live.projects[0]!.threads[0]!;
    act(() => {
      effects.handleChanged({
        type: "changed",
        entity: "thread",
        id: THREAD_ID,
        changes: ["status-changed"],
        metadata: {
          statusChange: {
            status: "active",
            runtime: activeRow.runtime,
            activity: activeRow.activity,
            latestAttentionAt: activeRow.latestAttentionAt,
            statusChangedAt: 3_000,
            updatedAt: 3_000,
          },
        },
      });
    });
    await waitFor(() => expect(result.current?.runtimeStatus).toBe("active"));

    const completeKey = sidebarNavigationQueryKey();
    const pagesKey = sidebarNavigationPagesQueryKey();
    expect(harness.queryClient.getQueryData(completeKey)).toBeDefined();
    expect(harness.queryClient.getQueryData(pagesKey)).toBeDefined();
    const completeEvents: string[] = [];
    const unsubscribe = harness.queryClient
      .getQueryCache()
      .subscribe((event) => {
        if (
          event.type === "updated" &&
          event.query.queryHash === hashKey(completeKey)
        ) {
          completeEvents.push(
            `${event.action.type}:${event.query.state.data === undefined ? "empty" : "data"}`,
          );
        }
      });

    phase = "partial";
    observed.length = 0;
    const requestsBefore = vi.mocked(request).mock.calls.length;
    await act(async () => {
      await harness.queryClient.refetchQueries({ queryKey: pagesKey });
    });
    expect(vi.mocked(request).mock.calls.length).toBeGreaterThan(
      requestsBefore,
    );
    const pagesAfter = harness.queryClient.getQueryData<{
      pages: Array<{ nextCursor?: string }>;
    }>(pagesKey);
    expect(pagesAfter?.pages.at(-1)?.nextCursor).toBe("c1");
    await waitFor(() =>
      expect(completeEvents.some((entry) => entry.endsWith(":empty"))).toBe(
        true,
      ),
    );
    await act(async () => {
      await harness.queryClient.refetchQueries({
        queryKey: completeKey,
        exact: true,
      });
    });
    unsubscribe();

    expect(observed.length).toBeGreaterThan(0);
    expect(new Set(observed)).toEqual(new Set(["active"]));
  });

  it("keeps a working native thread running in the sidebar when later pages merge an earlier stopped page 1 snapshot", async () => {
    const page1 = snapshotWith("error", 1_000);
    const page2 = makeSidebarBootstrapResponse({
      projects: [
        makeProjectWithThreadsResponse({
          id: "proj_app",
          name: "App",
          threads: [
            makeThreadListEntry({
              id: "thr_page_2",
              projectId: "proj_app",
              status: "idle",
              updatedAt: 900,
              runtime: { displayStatus: "idle" },
            }),
          ],
        }),
      ],
    });
    const page3 = makeSidebarBootstrapResponse({
      projects: [
        makeProjectWithThreadsResponse({
          id: "proj_app",
          name: "App",
          threads: [
            makeThreadListEntry({
              id: "thr_page_3",
              projectId: "proj_app",
              status: "idle",
              updatedAt: 800,
              runtime: { displayStatus: "idle" },
            }),
          ],
        }),
      ],
    });
    vi.mocked(apiClient["sidebar-bootstrap"].$get).mockImplementation(
      ((args: { query: { cursor?: string } }) => ({
        cursor: args.query.cursor,
      })) as never,
    );
    vi.mocked(request).mockImplementation((async (
      pending: { cursor?: string },
      onResponse?: (response: Response) => void,
    ) => {
      if (pending.cursor === "c1") {
        onResponse?.(
          new Response(null, { headers: { "X-BB-Next-Cursor": "c2" } }),
        );
        return page2;
      }
      if (pending.cursor === "c2") {
        onResponse?.(new Response(null));
        return page3;
      }
      onResponse?.(
        new Response(null, { headers: { "X-BB-Next-Cursor": "c1" } }),
      );
      return page1;
    }) as never);

    const harness = createQueryClientTestHarness();
    const effects = createRealtimeCacheEffects({
      queryClient: harness.queryClient,
    });
    const { result } = renderHook(
      () => {
        const state = useSidebarThreads({
          experimental_previewRows: true,
          experimental_lifecycles: ["active"],
        });
        return {
          hasNextPage: state.experimental_activePages?.hasNextPage,
          fetchNextPage: state.experimental_activePages?.fetchNextPage,
          row: state.threads.find((thread) => thread.id === THREAD_ID),
        };
      },
      { wrapper: harness.wrapper },
    );

    await waitFor(() => expect(result.current.row?.runtimeStatus).toBe("error"));
    expect(result.current.hasNextPage).toBe(true);

    const now = Date.now();
    act(() => {
      effects.handleChanged({
        type: "changed",
        entity: "thread",
        id: THREAD_ID,
        changes: ["status-changed"],
        metadata: {
          statusChange: {
            status: "active",
            runtime: {
              displayStatus: "active",
              failure: null,
              nativeActivity: {
                lastEvidenceAt: now,
                freshForMs: 90_000,
                confirmation: "confirmed",
                evidenceKind: "holder-report",
              },
            },
            activity: page1.projects[0]!.threads[0]!.activity,
            latestAttentionAt: 1_000,
            statusChangedAt: 3_000,
            updatedAt: 3_000,
          },
        },
      });
    });
    await waitFor(() =>
      expect(result.current.row?.runtimeStatus).toBe("active"),
    );

    await act(async () => {
      await result.current.fetchNextPage!();
    });
    expect(result.current.row?.status).toBe("active");
    expect(result.current.row?.runtimeStatus).toBe("active");

    await act(async () => {
      await result.current.fetchNextPage!();
    });
    await waitFor(() => expect(result.current.hasNextPage).toBe(false));
    expect(result.current.row?.status).toBe("active");
    expect(result.current.row?.runtimeStatus).toBe("active");
    expect(result.current.row?.experimental_nativeActivity?.confirmation).toBe(
      "confirmed",
    );
  });
});
