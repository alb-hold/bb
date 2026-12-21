import { observeSidebarPageScroll } from "@/lib/sidebar-page-scroll";
import {
  getMobileRecentThreads,
  getMobileRecentAncestorIds,
  getFirstPaintMobileRecentRowCount,
  type MobileRecentThreadRow,
} from "./root-compose-recent-threads";
export {
  getMobileRecentThreads,
  getMobileRecentAncestorIds,
} from "./root-compose-recent-threads";
import {
  RecentThreadProviderMark,
  RecentThreadCollapseMark,
  RECENT_THREAD_COLLAPSE_CLASS,
  RecentThreadRowContent,
  RecentThreadsSection,
  RECENT_THREAD_ROW_CLASS,
  RECENT_THREAD_BODY_CLASS,
  recentThreadRowIndicatorState,
} from "./RootComposeRecentRows";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAtom } from "jotai";
import type { ProviderInfo, ThreadListEntry } from "@bb/domain";
import type { SidebarBootstrapResponse } from "@bb/server-contract";
import {
  getThreadListIndicatorLabel,
  resolveThreadListIndicator,
} from "@bb/client-core";
import { RouteAnchor } from "@/components/ui/app-route-anchor";
import { ThreadActionsContextMenu } from "@/components/thread/ThreadActionsMenu";
import { getSidebarThreadRowPaddingLeft } from "@bb/shared-ui/sidebar-row-classes";
import { SIDEBAR_WORKING_STATUS_COLOR_CLASS } from "@bb/shared-ui/sidebar-row-classes";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@bb/shared-ui/coarse-pointer-sizing";
import { ActivityMotion } from "@bb/shared-ui/activity-motion";
import { Button } from "@bb/shared-ui/button";
import { Skeleton } from "@bb/shared-ui/skeleton";
import {
  getThreadLocationPath,
  isProjectlessProjectId,
} from "@/lib/route-paths";
import { getThreadDisplayTitle } from "@/lib/thread-title";
import { useThreadTitleDisplayText } from "@/components/thread/ThreadTitleMentions";
import type { EnvironmentDisplayProviderLookup } from "@bb/core-ui";
import { useSystemEnvironmentProviders } from "@/hooks/queries/environment-provider-queries";
import { cn } from "@bb/shared-ui/lib/utils";
import { usePromptDraftInputThreadIds } from "@/hooks/usePromptDraftStorage";
import { useSecondTick } from "@/hooks/useSecondTick";
import { mobileRecentsCollapsedThreadIdsAtom } from "./mobile-recents-collapse";

export const MOBILE_RECENT_ROW_HEIGHT_PX = 52;
export const MOBILE_RECENT_LABEL_HEIGHT_PX = 24;

const MOBILE_RECENT_ROW_HEIGHT_CLASS = "h-13";
const MOBILE_RECENT_INITIAL_MIN_ROWS = 30;
const MOBILE_RECENT_PAGE_SIZE = 40;
const LOADING_ENVIRONMENT_PROVIDER = { status: "loading" } as const;
const MISSING_ENVIRONMENT_PROVIDER = {
  status: "loaded",
  provider: null,
} as const;

function getInitialVisibleRowCount(): number {
  return Math.max(
    MOBILE_RECENT_INITIAL_MIN_ROWS,
    getFirstPaintMobileRecentRowCount() + 15,
  );
}

interface MobileRecentThreadRowProps {
  environmentProviderLookup: EnvironmentDisplayProviderLookup;
  highlighted: boolean;
  onToggleCollapsed: (threadId: string) => void;
  projectName: string | null;
  provider: ProviderInfo | null;
  row: MobileRecentThreadRow;
  now: number;
}



function findScrollParent(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null;
  while (current !== null) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

interface RootComposeMobileRecentsProps {
  maxRows?: number;
  highlightedThreadId: string | null;
  projectNamesById: ReadonlyMap<string, string>;
  providersById: ReadonlyMap<string, ProviderInfo>;
  showCreatingRow: boolean;
  page?: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage(): Promise<void>;
  };
  threads: readonly ThreadListEntry[];
  completeSnapshot?: boolean;
  overview?: SidebarBootstrapResponse["overview"];
  hasMoreThreads?: boolean;
  isLoadingMoreThreads?: boolean;
  isLoadMoreThreadsError?: boolean;
  isPending?: boolean;
  onLoadMoreThreads?: () => void;
}

const MobileRecentThreadRow = memo(function MobileRecentThreadRow({
  environmentProviderLookup,
  highlighted,
  onToggleCollapsed,
  projectName,
  provider,
  row,
  now,
}: MobileRecentThreadRowProps) {
  const { thread, depth, hasChildren, isCollapsed } = row;
  const touchStartedBeforeLink = useRef(false);
  const threadTitle = useThreadTitleDisplayText(getThreadDisplayTitle(thread));
  const { indicatorState, trailingIndicatorState } =
    recentThreadRowIndicatorState(row, now);
  const indicatorKind = resolveThreadListIndicator(trailingIndicatorState);
  const indicatorLabel = getThreadListIndicatorLabel(
    indicatorKind,
    indicatorState.queuedFailedCount,
  );
  const providerTile = (
    <RecentThreadProviderMark
      thread={thread}
      provider={provider}
      depth={depth}
    />
  );
  return (
    <ThreadActionsContextMenu thread={thread}>
      <li
        onTouchStart={(event) => {
          const touch = event.touches[0];
          const link = event.currentTarget.querySelector("a");
          touchStartedBeforeLink.current =
            hasChildren &&
            touch !== undefined &&
            link !== null &&
            touch.clientX < link.getBoundingClientRect().left;
        }}
        style={{ paddingLeft: getSidebarThreadRowPaddingLeft(depth) }}
        className={cn(
          RECENT_THREAD_ROW_CLASS,
          highlighted && "bg-surface-selected",
        )}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-expanded={!isCollapsed}
            aria-label={
              isCollapsed
                ? `Show threads under ${threadTitle}`
                : `Hide threads under ${threadTitle}`
            }
            className={RECENT_THREAD_COLLAPSE_CLASS}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onToggleCollapsed(thread.id);
            }}
          >
            <RecentThreadCollapseMark isCollapsed={isCollapsed} depth={depth}>
              {providerTile}
            </RecentThreadCollapseMark>
          </button>
        ) : (
          providerTile
        )}
        <RouteAnchor
          href={getThreadLocationPath({
            projectId: thread.projectId,
            threadId: thread.id,
          })}
          aria-label={`Open ${threadTitle}${indicatorLabel ? ` — ${indicatorLabel}` : ""}`}
          onClick={(event) => {
            const ignoreTouchClick = touchStartedBeforeLink.current;
            touchStartedBeforeLink.current = false;
            if (event.detail > 0 && ignoreTouchClick) {
              event.preventDefault();
            }
          }}
          className={RECENT_THREAD_BODY_CLASS}
        >
          <RecentThreadRowContent
            thread={thread}
            projectName={projectName}
            environmentProviderLookup={environmentProviderLookup}
            indicatorKind={indicatorKind}
            queuedFailedCount={indicatorState.queuedFailedCount}
          />
        </RouteAnchor>
      </li>
    </ThreadActionsContextMenu>
  );
});

export function RootComposeMobileRecents({
  maxRows,
  highlightedThreadId,
  projectNamesById,
  providersById,
  showCreatingRow,
  page,
  threads,
  completeSnapshot = true,
  overview,
  hasMoreThreads = false,
  isLoadingMoreThreads = false,
  isLoadMoreThreadsError = false,
  isPending = false,
  onLoadMoreThreads,
}: RootComposeMobileRecentsProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [visibleRowCount, setVisibleRowCount] = useState(
    getInitialVisibleRowCount,
  );
  const loadMoreRef = useRef<HTMLLIElement>(null);
  const { providers: environmentProviders } = useSystemEnvironmentProviders();
  const environmentProviderLookup = useMemo(() => {
    if (environmentProviders === undefined) return undefined;
    return new Map<string, EnvironmentDisplayProviderLookup>(
      environmentProviders.map((provider) => [
        provider.id,
        { status: "loaded", provider },
      ]),
    );
  }, [environmentProviders]);
  const [collapsedThreadIdList, setCollapsedThreadIdList] = useAtom(
    mobileRecentsCollapsedThreadIdsAtom,
  );
  const collapsedThreadIds = useMemo(
    () => new Set(collapsedThreadIdList),
    [collapsedThreadIdList],
  );
  const draftThreadIds = usePromptDraftInputThreadIds(threads);
  const activityNow = useSecondTick(
    threads.some((thread) => thread.runtime.nativeActivity !== undefined),
  );
  const effectiveHasMoreThreads =
    hasMoreThreads || (page?.hasNextPage ?? false);
  const effectiveIsLoadingMore =
    isLoadingMoreThreads || (page?.isFetchingNextPage ?? false);
  const effectiveIsLoadMoreError =
    isLoadMoreThreadsError || (page?.isFetchNextPageError ?? false);
  const effectiveOnLoadMore = useMemo(() => {
    if (onLoadMoreThreads !== undefined) return onLoadMoreThreads;
    if (page !== undefined) {
      return () => {
        void page.fetchNextPage();
      };
    }
    return undefined;
  }, [onLoadMoreThreads, page]);
  const canLoadMore =
    maxRows === undefined &&
    effectiveHasMoreThreads &&
    effectiveOnLoadMore !== undefined;
  const toggleCollapsed = useCallback(
    (threadId: string) => {
      if (
        canLoadMore &&
        collapsedThreadIds.has(threadId) &&
        !effectiveIsLoadingMore &&
        !effectiveIsLoadMoreError
      ) {
        effectiveOnLoadMore();
      }
      setCollapsedThreadIdList((current) =>
        current.includes(threadId)
          ? current.filter((id) => id !== threadId)
          : [...current, threadId],
      );
    },
    [
      canLoadMore,
      collapsedThreadIds,
      effectiveIsLoadMoreError,
      effectiveIsLoadingMore,
      effectiveOnLoadMore,
      setCollapsedThreadIdList,
    ],
  );
  useEffect(() => {
    if (
      !canLoadMore ||
      effectiveIsLoadingMore ||
      effectiveIsLoadMoreError ||
      !effectiveOnLoadMore
    ) {
      return;
    }
    const scrollParent = findScrollParent(containerRef.current);
    if (!scrollParent) return;
    return observeSidebarPageScroll(scrollParent, effectiveOnLoadMore);
  }, [
    canLoadMore,
    effectiveIsLoadMoreError,
    effectiveIsLoadingMore,
    effectiveOnLoadMore,
  ]);
  useEffect(() => {
    if (!completeSnapshot || highlightedThreadId === null) return;
    const ancestorIds = getMobileRecentAncestorIds({
      threadId: highlightedThreadId,
      threads,
    });
    if (ancestorIds.length === 0) return;
    setCollapsedThreadIdList((current) => {
      const next = current.filter((id) => !ancestorIds.includes(id));
      return next.length === current.length ? current : next;
    });
  }, [
    completeSnapshot,
    highlightedThreadId,
    setCollapsedThreadIdList,
    threads,
  ]);
  const recentThreads = useMemo(
    () =>
      getMobileRecentThreads({
        collapsedThreadIds,
        draftThreadIds,
        now: activityNow,
        threads,
        overview: completeSnapshot ? undefined : overview,
      }),
    [activityNow, collapsedThreadIds, completeSnapshot, draftThreadIds, overview, threads],
  );
  const highlightedRowIndex =
    highlightedThreadId === null
      ? -1
      : recentThreads.findIndex(
          ({ thread }) => thread.id === highlightedThreadId,
        );
  const effectiveVisibleRowCount =
    maxRows !== undefined
      ? maxRows
      : Math.max(visibleRowCount, highlightedRowIndex + 1);
  const renderedThreads = recentThreads.slice(0, effectiveVisibleRowCount);
  const hasMoreRows =
    maxRows === undefined && effectiveVisibleRowCount < recentThreads.length;

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (
      !hasMoreRows ||
      sentinel === null ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleRowCount((count) =>
            Math.max(count, effectiveVisibleRowCount + MOBILE_RECENT_PAGE_SIZE),
          );
        }
      },
      {
        root: sentinel.closest("[data-page-scroll-viewport]"),
        rootMargin: "300px 0px",
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [effectiveVisibleRowCount, hasMoreRows]);

  if (!showCreatingRow && recentThreads.length === 0) {
    if (!isPending) return null;
    return (
      <RecentThreadsSection>
        <ul className="space-y-px" aria-hidden="true">
          {Array.from(
            { length: maxRows ?? getFirstPaintMobileRecentRowCount() },
            (_, index) => (
              <li
                key={index}
                style={{ paddingLeft: getSidebarThreadRowPaddingLeft(0) }}
                className={RECENT_THREAD_ROW_CLASS}
              >
                <Skeleton className="h-4 w-2/3" />
              </li>
            ),
          )}
        </ul>
      </RecentThreadsSection>
    );
  }

  return (
    <div ref={containerRef}>
      <RecentThreadsSection>
        {showCreatingRow ? (
          <div
            role="status"
            className={cn(
              "flex items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground",
              MOBILE_RECENT_ROW_HEIGHT_CLASS,
            )}
          >
            <span className="min-w-0 flex-1 truncate">Creating thread</span>
            <span className="flex size-6 shrink-0 items-center justify-center">
              <ActivityMotion
                motion="spin"
                icon="Loading"
                iconClassName={cn(
                  "shrink-0",
                  SIDEBAR_WORKING_STATUS_COLOR_CLASS,
                  COARSE_POINTER_ICON_SIZE_CLASS,
                )}
                aria-hidden
              />
            </span>
          </div>
        ) : null}
        {recentThreads.length > 0 ? (
          <ul className="space-y-px">
            {renderedThreads.map((row) => (
              <MobileRecentThreadRow
                key={row.thread.id}
                environmentProviderLookup={
                  row.thread.environmentProviderId === null
                    ? MISSING_ENVIRONMENT_PROVIDER
                    : environmentProviderLookup === undefined
                      ? LOADING_ENVIRONMENT_PROVIDER
                      : (environmentProviderLookup.get(
                          row.thread.environmentProviderId,
                        ) ?? MISSING_ENVIRONMENT_PROVIDER)
                }
                highlighted={row.thread.id === highlightedThreadId}
                onToggleCollapsed={toggleCollapsed}
                provider={providersById.get(row.thread.providerId) ?? null}
                projectName={
                  isProjectlessProjectId(row.thread.projectId)
                    ? null
                    : (projectNamesById.get(row.thread.projectId) ?? null)
                }
                row={row}
                now={activityNow}
              />
            ))}
            {hasMoreRows ? (
              <li
                ref={loadMoreRef}
                data-mobile-recents-sentinel=""
                aria-hidden="true"
                className="h-px"
              />
            ) : null}
          </ul>
        ) : null}
        {!hasMoreRows && canLoadMore ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={effectiveIsLoadingMore}
            onClick={effectiveOnLoadMore}
            aria-label="Load more threads"
          >
            {effectiveIsLoadingMore
              ? "Loading…"
              : effectiveIsLoadMoreError
                ? "Retry loading"
                : "Show more"}
          </Button>
        ) : null}
      </RecentThreadsSection>
    </div>
  );
}
