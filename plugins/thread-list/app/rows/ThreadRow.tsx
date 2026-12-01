import { ThreadRowMetadata as ThreadContextMetadata } from "@/components/ui/thread-row-metadata";
import {
  ThreadLeadingMark,
  ThreadModeGlyph,
  threadModeLabel,
} from "@/components/ui/thread-mode-glyph";
import {
  memo,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from "react";
import { useComposedRefs } from "@radix-ui/react-compose-refs";
import { useSidebarRowMetadataExperiment } from "../list/SidebarRowMetadataExperiment.js";
import { useStickyRowStateReport } from "../ui/stickyOffset.js";
import { useAtomValue } from "jotai";
import { Icon } from "@/components/ui/icon";
import { InfoRowTime } from "@/components/ui/info-list-row";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
  COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
  COARSE_POINTER_ROW_HEIGHT_CLASS,
} from "@/components/ui/coarse-pointer-sizing";
import { cn } from "@/lib/utils";
import { LIST_HOVER_TRANSITION } from "@/components/ui/motion";
import {
  hasThreadListWorkingActivity,
  nativeActivityGuidanceText,
  nativeActivityNoticeText,
  resolveThreadListIndicator,
  resolveThreadStatus,
  threadListIndicatorStateForThread,
  getCollapsedChildActivity,
  NO_COLLAPSED_CHILD_ACTIVITY,
  type CollapsedChildActivity,
  type ThreadListIndicatorState,
} from "../model/thread-activity.js";
import {
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadActionsMenu as ThreadActionsMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_ThreadRowMetadata as ThreadRowMetadata,
  experimental_THREAD_ACTION_GROUPS,
  experimental_useProviders,
  experimental_useThreadActions,
  experimental_useSidebarThreadSplit,
  experimental_ProviderIcon as ProviderIcon,
  ThreadTitle,
  UrlLink,
  useSidebarSplitLayout,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
  useSidebarThreadShortcut,
  useSdk,
  type PluginThreadActionsContextMenuProps,
  type PluginThreadActionsInlineItem,
  type PluginThreadActionsTriggerProps,
  type PluginSidebarSplitPane,
  type PluginSidebarThread,
  type PluginSidebarThreadRowStatus,
  type PluginProvidersState,
} from "@get-bb/plugin-sdk/app";
import type { SidebarThread } from "../model/sidebar-thread.js";
import { observeSharedResize } from "@/lib/shared-resize-observer";
import { useThreadListPullRequest } from "./pull-request-query.js";
import { useThreadsHaveDraft } from "../list/sidebarDraftPresence.js";
import { useAutomationWokeAt } from "../model/automation-woke.js";
import {
  useHasDuplicateTitle,
  useSidebarProjectName,
} from "../model/use-sidebar-data.js";
import {
  sidebarShowProviderIconsAtom,
  sidebarShowRowMetadataAtom,
  threadRowActionsAtom,
} from "../preferences/atoms.js";
import { ShortcutPill } from "@/components/ui/shortcut-pill";
import { SidebarStickyTier } from "../ui/sidebar.js";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
  SIDEBAR_HOVER_ACTIONS_INSET_CLASS,
  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE,
  SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
} from "@/components/ui/sidebar-hover-actions";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import { SidebarChildToggleChevron } from "./SidebarChildToggleChevron.js";
import { useSidebarRename } from "./SidebarInlineRename.js";
import { SidebarRowControls } from "./SidebarRowControls.js";
import {
  DESKTOP_THREAD_ROW_HEIGHT_VARIABLE_CLASS,
  MOBILE_THREAD_ROW_HEIGHT_VARIABLE_CLASS,
} from "./thread-row-height.js";
import {
  SIDEBAR_CONTROL_BUTTON_CLASS,
  SIDEBAR_ROW_BASE_CLASS,
  SIDEBAR_ROW_GLYPH_SLOT_CLASS,
  SIDEBAR_ROW_ACCENT_STATE_CLASS,
  SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
  SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS,
  SIDEBAR_ROW_SELECTED_STATE_CLASS,
  SIDEBAR_STATUS_GLYPH_BOX_CLASS,
  SIDEBAR_SUCCESS_STATUS_COLOR_CLASS,
  SIDEBAR_WORKING_STATUS_COLOR_CLASS,
  getSidebarThreadGroupLineLeft,
  getSidebarThreadRowPaddingLeft,
} from "@/components/ui/sidebar-row-classes";
import type {
  SidebarNestTargetState,
  SidebarReorderPlacement,
  ThreadRowNestDrop,
} from "./sidebarThreadRowDroppable.js";
import type { SidebarSortableDragBindings } from "@/components/ui/sortable-motion";
import {
  SidebarSortHandle,
  getSidebarPointerDragListeners,
} from "../dnd/SidebarSortHandle.js";
import { SidebarThreadDragChip } from "../dnd/sidebarThreadDragChip.js";
import { SplitPaneMiniMap } from "@/components/ui/split-pane-mini-map";
import { ThreadRowQuickActions } from "./ThreadRowQuickActions.js";
import { toThreadActionTarget } from "./threadActionTarget.js";
import {
  useIsSelectionHidingActiveRow,
  useIsThreadSelected,
  useMultiSelectionContaining,
  useThreadSelectionStore,
} from "../selection/threadSelection.js";
import { useThreadSelectionMenu } from "../selection/useThreadSelectionMenu.js";
import { useOpenThreadInSplit } from "./threadRowNavigation.js";
import { Button } from "@/components/ui/button";
import { useThreadListVisibilityGroup } from "../list/ThreadListVisibility.js";
import { buildSidebarEntitySectionId } from "../model/sidebar-section-order.js";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@/components/ui/coarse-pointer-sizing";
import {
  useCustomizeThreadRowActions,
  useThreadRowActionsCustomizing,
} from "../list/customizeRowActionsContext.js";
import {
  ThreadRowActionsEditor,
  focusFirstRowActionSlot,
} from "../list/ThreadRowActionsCustomize.js";

const SIDEBAR_TITLE_DOUBLE_CLICK_MS = 400;
const NO_THREAD_IDS: readonly { id: string }[] = [];

export const SidebarProvidersContext = createContext<
  PluginProvidersState["providers"]
>([]);

export const SidebarProvidersLoadingContext = createContext<boolean | null>(
  null,
);

const THREAD_LEADING_SLOT_CLASS =
  "relative z-[31] flex size-4 shrink-0 items-center justify-center mr-1 max-md:mr-1.5 self-start mt-0.5 text-muted-foreground";

function StandalonePendingProviderSlot() {
  const { status } = experimental_useProviders();
  if (status !== "loading") return null;
  return (
    <span
      data-sidebar-thread-leading=""
      aria-hidden="true"
      className={cn("pointer-events-none", THREAD_LEADING_SLOT_CLASS)}
    />
  );
}

let lastSidebarTitleClick: { at: number; threadId: string } | null = null;

function consumeSidebarTitleDoubleClick(threadId: string): boolean {
  const now = Date.now();
  const previous = lastSidebarTitleClick;
  lastSidebarTitleClick = { at: now, threadId };
  return (
    previous !== null &&
    previous.threadId === threadId &&
    now - previous.at < SIDEBAR_TITLE_DOUBLE_CLICK_MS
  );
}

export function resetSidebarTitleDoubleClickForTest(): void {
  lastSidebarTitleClick = null;
}

interface ThreadRowBaseOptions {
  depth: number;
  isCompact: boolean;
  consumeClickSuppression?: ConsumeDragClickSuppression;
  dragBindings?: SidebarSortableDragBindings;
  nestDrop?: ThreadRowNestDrop;
}

export type ThreadRowOptions =
  | (ThreadRowBaseOptions & {
      kind: "default";
    })
  | (ThreadRowBaseOptions & {
      kind: "parent";
      isCollapsed: boolean;
      childCount: number;
      childActivity?: CollapsedChildActivity;
      hiddenThreads?: readonly SidebarThread[];
      stickyLevel?: number;
      onToggleCollapsed: (threadId: string) => void;
    });

interface ThreadRowProps {
  thread: SidebarThread;
  crossProjectId: string | null;
  isActive: boolean;
  onProjectSelect?: () => void;
  options: ThreadRowOptions;
}

type ThreadRowClickCaptureHandler = MouseEventHandler<HTMLDivElement>;

interface ThreadRowContainerArgs {
  children: ReactNode;
  className: string;
  containerRef: (element: HTMLDivElement | null) => void;
  dragBindings?: SidebarSortableDragBindings;
  nestTargetState: SidebarNestTargetState | null;
  reorderPlacement: SidebarReorderPlacement | null;
  selected: boolean;
  onClick?: MouseEventHandler<HTMLDivElement>;
  onClickCapture?: ThreadRowClickCaptureHandler;
  onSplitDragPointerDown?: PointerEventHandler<HTMLElement>;
  stickyLevel?: number;
  style: CSSProperties;
}

const NEST_TARGET_STATE_CLASS: Record<SidebarNestTargetState, string> = {
  valid:
    "bg-sidebar-accent text-sidebar-accent-foreground ring-1 ring-inset ring-sidebar-ring",
  blocked: "ring-1 ring-inset ring-destructive/60",
  unchanged: "ring-1 ring-inset ring-sidebar-border",
};

export const REORDER_PLACEMENT_CLASS: Record<SidebarReorderPlacement, string> =
  {
    before:
      "before:pointer-events-none before:absolute before:inset-x-1 before:-top-px before:h-0.5 before:rounded-full before:bg-sidebar-ring before:content-['']",
    after:
      "after:pointer-events-none after:absolute after:inset-x-1 after:-bottom-px after:h-0.5 after:rounded-full after:bg-sidebar-ring after:content-['']",
  };

const HOVER_CAPABLE_ACTIONS_OVERLAY_CLASS =
  "[@media(hover:hover)]:absolute [@media(hover:hover)]:inset-y-0 [@media(hover:hover)]:right-1 [@media(hover:hover)]:z-30";

const PHONE_ROW_ACTIONS_REVEAL_CLASS =
  "max-md:pointer-coarse:absolute max-md:pointer-coarse:inset-y-0 max-md:pointer-coarse:right-1 max-md:pointer-coarse:z-30 max-md:pointer-coarse:bg-sidebar max-md:pointer-coarse:pointer-events-auto! max-md:pointer-coarse:group-focus-within/thread-row:pointer-events-auto! max-md:pointer-coarse:group-focus-within/thread-row:opacity-100! max-md:pointer-coarse:group-active/thread-row:pointer-events-auto! max-md:pointer-coarse:group-active/thread-row:opacity-100!";

const ROW_STATE_ACTIONS_OVERLAY_CLASS =
  "[@media(hover:hover)]:absolute [@media(hover:hover)]:top-0 [@media(hover:hover)]:right-1 [@media(hover:hover)]:z-30";

const ROW_STATE_ROW_HEIGHT_CLASS =
  "min-h-(--bb-sidebar-row-height) max-md:pointer-coarse:min-h-(--bb-sidebar-row-height-coarse)";

const ROW_STATE_COMPACT_ROW_HEIGHT_CLASS =
  "min-h-7 max-md:pointer-coarse:min-h-9";

const ROW_STATE_ACTIONS_HEIGHT_CLASS =
  "h-(--bb-sidebar-row-height) max-md:pointer-coarse:h-(--bb-sidebar-row-height-coarse)";

const ROW_STATE_COMPACT_ACTIONS_HEIGHT_CLASS = "h-7 max-md:pointer-coarse:h-9";

function getHoverActionsInsetStyle(actionCount: number): CSSProperties {
  return {
    "--bb-sidebar-hover-actions-inset": `calc(var(--spacing) * ${7.5 * actionCount})`,
  } as CSSProperties;
}

function getThreadRowStyle(depth: number): CSSProperties {
  return {
    paddingLeft: getSidebarThreadRowPaddingLeft(depth),
  };
}

function ThreadRowContainer({
  children,
  className,
  containerRef,
  dragBindings,
  nestTargetState,
  onClick,
  onClickCapture,
  onSplitDragPointerDown,
  reorderPlacement,
  selected,
  stickyLevel,
  style,
}: ThreadRowContainerArgs) {
  const containerProps = {
    "data-sidebar-rename-row": "",
    className,
    style,
    "data-sidebar-nest-target": nestTargetState ?? undefined,
    "data-sidebar-reorder-placement": reorderPlacement ?? undefined,
    "data-sidebar-thread-selected": selected ? "" : undefined,
    ...(getSidebarPointerDragListeners(dragBindings?.listeners) ?? {}),
    onClick,
    onClickCapture,
    onPointerDown: onSplitDragPointerDown,
  };
  if (stickyLevel !== undefined) {
    return (
      <SidebarStickyTier
        ref={containerRef}
        tier="parent"
        level={stickyLevel}
        {...containerProps}
      >
        {children}
      </SidebarStickyTier>
    );
  }

  return (
    <div ref={containerRef} {...containerProps}>
      {children}
    </div>
  );
}

interface CollapsedThreadStatusGlyphProps {
  activity: CollapsedChildActivity;
  pluginStatus?: PluginSidebarThreadRowStatus | null;
}

export function CollapsedThreadStatusGlyph({
  activity,
  pluginStatus = null,
}: CollapsedThreadStatusGlyphProps) {
  const hasUnsubmittedDraft = useThreadsHaveDraft(
    activity.threadIds.map((id) => ({ id })),
  );
  const statusProps: ThreadListIndicatorState = {
    hasPendingInteraction: activity.pending,
    hasTerminalAttention: activity.terminalAttention,
    hasUnsubmittedDraft,
    hasUnreadError: activity.unreadError,
    hasUnreadSuccess: activity.unread,
    isAutomationWoken: false,
    isBackgroundAgentActive: activity.backgroundAgent,
    isBackgroundCommandActive: activity.backgroundCommand,
    isGoalActive: activity.goal,
    isActivityUnreported: false,
    queuedFailedCount: 0,
    queuedWork: "none",
    isPlanModeActive: activity.planMode,
    isRuntimeActive: activity.runtimeWorking,
    isWorkflowActive: activity.workflow,
  };
  return (
    <ThreadStatusGlyph
      indicator={resolveThreadListIndicator(statusProps)}
      rowStatus={pluginStatus}
    />
  );
}

function ThreadTrailingIndicator({
  state,
  hideIdleDraftLabel,
  rowStatus,
  nativeActivityUnconfirmed,
  nativeActivityNotice,
  nativeActivityGuidance,
  automationStartedAt,
  elapsedMinutes,
}: {
  state: ThreadListIndicatorState;
  hideIdleDraftLabel: boolean;
  rowStatus: PluginSidebarThreadRowStatus | null;
  nativeActivityUnconfirmed: boolean;
  nativeActivityNotice: string;
  nativeActivityGuidance: string | null;
  automationStartedAt: number | null;
  elapsedMinutes: number | null;
}) {
  const guidanceId = useId();
  const resolvedState = {
    ...state,
    isAutomationWoken: automationStartedAt !== null,
  };
  const { indicatorKind, rowStatusIsVisible } = resolveThreadStatus(
    resolvedState,
    rowStatus,
  );

  if (
    indicatorKind === "none" &&
    !rowStatusIsVisible &&
    !nativeActivityUnconfirmed
  ) {
    return null;
  }

  const statusText =
    indicatorKind === "check-terminal"
      ? "Check terminal"
      : indicatorKind === "needs-input"
        ? "Needs input"
      : indicatorKind === "working"
        ? `Working${elapsedMinutes === null ? "" : ` ${elapsedMinutes}m`}`
        : indicatorKind === "woke"
          ? `Woke${elapsedMinutes === null ? "" : ` ${elapsedMinutes}m`}`
          : indicatorKind === "done-unread"
            ? "Done"
            : indicatorKind === "activity-unreported"
              ? nativeActivityNotice
              : null;

  const activityNoticeApplies =
    nativeActivityUnconfirmed &&
    indicatorKind !== "needs-input" &&
    indicatorKind !== "check-terminal" &&
    indicatorKind !== "queued-failed";
  const hasGuidance =
    indicatorKind === "activity-unreported" && nativeActivityGuidance !== null;
  const indicator = (
    <span
      aria-describedby={hasGuidance ? guidanceId : undefined}
      data-sidebar-thread-trailing-indicator=""
      data-sidebar-status-slot={statusText === null ? undefined : ""}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-1.5 font-medium text-xs",
        statusText !== null && "justify-end gap-1 whitespace-nowrap px-0",
        statusText === null && "px-0",
        indicatorKind === "needs-input" && "text-destructive-text",
        indicatorKind === "check-terminal" && "text-attention",
        indicatorKind === "working" && SIDEBAR_WORKING_STATUS_COLOR_CLASS,
        indicatorKind === "woke" && "text-warning",
        indicatorKind === "done-unread" && SIDEBAR_SUCCESS_STATUS_COLOR_CLASS,
        statusText === null && SIDEBAR_ROW_GLYPH_SLOT_CLASS,
        statusText === null && SIDEBAR_STATUS_GLYPH_BOX_CLASS,
      )}
      role={statusText === null ? undefined : "img"}
      aria-label={statusText ?? undefined}
      title={
        statusText === null && activityNoticeApplies && !hasGuidance
          ? nativeActivityNotice
          : undefined
      }
    >
      <ThreadStatusGlyph
        indicator={indicatorKind}
        rowStatus={rowStatus}
        hideIdleDraftLabel={hideIdleDraftLabel}
        hideAccessibleLabel={statusText !== null}
        experimental_queuedFailedCount={state.queuedFailedCount}
      />
      {statusText === null ? null : (
        <span data-sidebar-status-full="" className="text-right max-md:hidden">
          {statusText}
        </span>
      )}
      {activityNoticeApplies && indicatorKind !== "activity-unreported" ? (
        <span
          data-sidebar-native-activity-warning=""
          className={statusText === null ? "sr-only" : "text-muted-foreground"}
          role="status"
        >
          {nativeActivityNotice}
        </span>
      ) : null}
      {hasGuidance ? (
        <span
          data-sidebar-native-activity-guidance=""
          id={guidanceId}
          className="sr-only"
        >
          {nativeActivityGuidance}
        </span>
      ) : null}
    </span>
  );
  if (statusText === null && !hasGuidance) return indicator;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{indicator}</TooltipTrigger>
      <TooltipContent side="top">
        {[
          statusText ?? nativeActivityNotice,
          hasGuidance ? nativeActivityGuidance : null,
        ]
          .filter((text) => text !== null)
          .join(". ")}
      </TooltipContent>
    </Tooltip>
  );
}

function isNativeActivityNotConfirmed(
  thread: Pick<PluginSidebarThread, "experimental_nativeActivity">,
): boolean {
  const activity = thread.experimental_nativeActivity;
  return activity !== undefined && activity.confirmation !== "confirmed";
}

const ARCHIVED_ROW_ACTION_KEYS = ["bb--core/archive"];
const CUSTOMIZE_ROW_ACTIONS_KEY = "thread-list/customizeRowActions";

function runOrDeferCustomize(
  compact: boolean,
  pending: { current: (() => void) | null },
  begin: () => void,
): void {
  if (compact) begin();
  else pending.current = begin;
}

function renderThreadActionsTrigger(props: PluginThreadActionsTriggerProps) {
  return (
    <Button
      {...props}
      type="button"
      variant="ghost"
      size="icon"
      className={cn(
        props.className,
        "rounded-md p-0",
        "data-[state=open]:bg-state-active data-[state=open]:text-foreground",
        SIDEBAR_CONTROL_BUTTON_CLASS,
        "max-md:pointer-coarse:min-h-11 max-md:pointer-coarse:min-w-11",
      )}
      aria-label="Thread actions"
      data-thread-actions-trigger=""
      onClick={(event) => {
        props.onClick?.(event);
        event.stopPropagation();
      }}
    >
      <Icon name="MoreHorizontal" className={COARSE_POINTER_ICON_SIZE_CLASS} />
    </Button>
  );
}

const PULL_REQUEST_STATE_CLASS = {
  draft: "text-muted-foreground",
  open: "text-success-foreground",
  merged: "text-accent-foreground",
  closed: "text-destructive-text",
} as const;

function getPullRequestRepository(url: string): string {
  const parsedUrl = new URL(url);
  const pathSegments = parsedUrl.pathname.split("/").filter(Boolean);
  const pullRequestSegment = pathSegments.findIndex((segment) =>
    [
      "pull",
      "pulls",
      "pull-requests",
      "merge_requests",
      "pullrequest",
    ].includes(segment.toLowerCase()),
  );
  const repositorySegments = (
    pullRequestSegment >= 0
      ? pathSegments.slice(0, pullRequestSegment)
      : pathSegments.slice(0, 2)
  ).filter((segment) => segment !== "-" && segment !== "_git");

  return repositorySegments.length > 0
    ? repositorySegments.join("/")
    : parsedUrl.hostname;
}

function SidebarThreadPullRequestChip({ thread }: { thread: SidebarThread }) {
  const pullRequest = useThreadListPullRequest(thread.environment?.id ?? null);
  if (pullRequest === null) return null;

  const stateLabel =
    pullRequest.state[0].toUpperCase() + pullRequest.state.slice(1);
  const repository = getPullRequestRepository(pullRequest.url);
  const accessibleLabel = `Pull request #${pullRequest.number}: ${pullRequest.title}, ${stateLabel}, ${repository}`;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UrlLink
          data-sidebar-thread-pull-request=""
          href={pullRequest.url}
          aria-label={accessibleLabel}
          onClick={(event) => event.stopPropagation()}
          className={cn(
            "relative z-20 inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center whitespace-nowrap rounded-sm px-1.5 text-xs font-medium tabular-nums no-underline outline-none focus-visible:ring-1 focus-visible:ring-ring hover:underline max-md:max-w-full max-md:shrink max-md:overflow-hidden",
            PULL_REQUEST_STATE_CLASS[pullRequest.state],
          )}
        >
          <span className="min-w-0 truncate">#{pullRequest.number}</span>
        </UrlLink>
      </TooltipTrigger>
      <TooltipContent side="top">
        {pullRequest.title} · {stateLabel} · {repository}
      </TooltipContent>
    </Tooltip>
  );
}

function useThreadSplitMiniMap(
  threadId: string,
): readonly PluginSidebarSplitPane[] | null {
  const layout = useSidebarSplitLayout();
  return useMemo(() => {
    if (layout === null) return null;
    const slots = layout.panes.map<PluginSidebarSplitPane>((pane) => ({
      paneId: pane.paneId,
      rect: pane.rect,
      isMe: pane.threadId === threadId,
      isFocused: pane.isFocused,
    }));
    return slots.some((slot) => slot.isMe) ? slots : null;
  }, [layout, threadId]);
}

function PhoneBranchLabel({ branch }: { branch: string }) {
  return (
    <span
      data-sidebar-thread-phone-context=""
      title={branch}
      className="block min-w-0 flex-1 truncate md:hidden"
    >
      {branch}
    </span>
  );
}

function ThreadRowComponent({
  thread,
  crossProjectId,
  isActive,
  onProjectSelect,
  options,
}: ThreadRowProps) {
  const [isDropdownActionsOpen, setIsDropdownActionsOpen] = useState(false);
  const [isContextActionsOpen, setIsContextActionsOpen] = useState(false);
  const sdk = useSdk();
  const openThreadInSplit = useOpenThreadInSplit();
  const selectionStore = useThreadSelectionStore();
  const isSelected = useIsThreadSelected(thread.id);
  const selectionHidesActive = useIsSelectionHidingActiveRow(isActive);
  const multiSelection = useMultiSelectionContaining(thread.id);
  const selectionMenu = useThreadSelectionMenu(multiSelection);
  const showProviderIcons = useAtomValue(sidebarShowProviderIconsAtom);
  const rowMetadataEnabled = useSidebarRowMetadataExperiment();
  const showRowMetadata =
    useAtomValue(sidebarShowRowMetadataAtom) && rowMetadataEnabled;
  const providers = useContext(SidebarProvidersContext);
  const providersLoading = useContext(SidebarProvidersLoadingContext);
  const provider = showProviderIcons
    ? providers.find((candidate) => candidate.id === thread.providerId)
    : undefined;
  const reserveProviderLeadingSlot =
    showProviderIcons && Boolean(thread.providerId) && providersLoading === true;
  const shortcut = useSidebarThreadShortcut(thread.id);
  const pluginThreadRowStatus = useSidebarThreadRowStatus(thread.id);
  const { hasUnsubmittedDraft: hasComposerDraft } = useSidebarThreadDraft(
    thread.id,
  );
  const showActive = isSelected || (isActive && !selectionHidesActive);
  const threadStatus = threadListIndicatorStateForThread(
    thread,
    hasComposerDraft,
  );
  const hasModeGlyph = thread.experimental_nativeTerminal || thread.environment?.isWorktree === true;
  const labelTitle = thread.displayTitle;
  const crossProjectName = useSidebarProjectName(crossProjectId);
  const projectName = useSidebarProjectName(thread.projectId);
  const visibilityGroup = useThreadListVisibilityGroup();
  const showProjectName = visibilityGroup !== buildSidebarEntitySectionId("project", thread.projectId);
  const crossProjectLabel =
    crossProjectId === null
      ? null
      : crossProjectName
        ? `In project ${crossProjectName}`
        : "In another project";
  const handleRename = useCallback(
    async (nextTitle: string) => {
      await sdk.threads.update({ threadId: thread.id, title: nextTitle });
    },
    [sdk, thread.id],
  );
  const rename = useSidebarRename({
    kind: "thread",
    id: thread.id,
    name: labelTitle,
    label: "Thread name",
    onSave: handleRename,
  });
  const { editor, isEditing, startEditing, startEditingFromDoubleClick } =
    rename;
  const finishCustomizingActions = useThreadRowActionsCustomizing(thread.id);
  const isCustomizingActions = finishCustomizingActions !== null;
  const startTitleEditing = useCallback(
    (event: { preventDefault: () => void; stopPropagation: () => void }) => {
      event.preventDefault();
      event.stopPropagation();
      startEditingFromDoubleClick();
    },
    [startEditingFromDoubleClick],
  );
  const split = experimental_useSidebarThreadSplit(
    thread.id,
    multiSelection === null ? undefined : { dragThreadIds: multiSelection },
  );
  const miniMap = split.layout?.panes ?? null;
  const isOpenInSplit = miniMap !== null;
  const { startedAt: automationStartedAt, elapsedMinutes } =
    useAutomationWokeAt(
      thread.id,
      miniMap === null && thread.archivedAt === null,
    );
  const onSplitDragPointerDown = split.splitProps.onPointerDown;
  const splitAvailable = split.isAvailable;
  const openInSplit = useCallback(() => {
    openThreadInSplit(thread.id);
  }, [openThreadInSplit, thread.id]);
  const rowActionKeys = useAtomValue(threadRowActionsAtom);
  const actionTarget = toThreadActionTarget(thread);
  const quickActions = experimental_useThreadActions(actionTarget, {
    keys: thread.archivedAt !== null ? ARCHIVED_ROW_ACTION_KEYS : rowActionKeys,
    requestRename: () => {
      startEditing();
    },
  });
  const customizeRowActions = useCustomizeThreadRowActions();
  const isCompactViewport = useIsCompactViewport();
  const pendingMenuCustomize = useRef<(() => void) | null>(null);
  const inlineMenuActions: PluginThreadActionsInlineItem[] =
    customizeRowActions === null
      ? []
      : [
          {
            key: CUSTOMIZE_ROW_ACTIONS_KEY,
            group: experimental_THREAD_ACTION_GROUPS.settings,
            action: {
              label: "Customize row actions",
              icon: "FilterHorizontal",
              run: () => {
                const begin = () => customizeRowActions(thread.id);
                runOrDeferCustomize(isCompactViewport, pendingMenuCustomize, begin);
              },
            },
          },
        ];
  const requestRenameFromMenu = () => {
    rename.startEditingFromMenu();
  };
  const parentOptions = options.kind === "parent" ? options : null;
  const isParentRow = parentOptions !== null;
  const isParentCollapsed = parentOptions?.isCollapsed ?? false;
  const childCount = parentOptions?.childCount ?? 0;
  const childActivity =
    parentOptions?.childActivity ??
    (parentOptions === null
      ? NO_COLLAPSED_CHILD_ACTIVITY
      : getCollapsedChildActivity(parentOptions.hiddenThreads ?? [], {
          includeParentedUnread: true,
        }));
  const hasChildren = childCount > 0;
  const reserveActionSpace =
    crossProjectLabel !== null || (isParentRow && hasChildren);
  const hasHiddenChildren = isParentRow && isParentCollapsed && hasChildren;
  const hiddenChildrenHaveDraft = useThreadsHaveDraft(
    hasHiddenChildren
      ? childActivity.threadIds.map((id) => ({ id }))
      : NO_THREAD_IDS,
  );
  const trailingIndicatorState: ThreadListIndicatorState = {
    hasTerminalAttention: threadStatus.hasTerminalAttention ||
      (hasHiddenChildren && childActivity.terminalAttention),
    hasPendingInteraction:
      threadStatus.hasPendingInteraction ||
      (hasHiddenChildren && childActivity.pending),
    hasUnsubmittedDraft:
      threadStatus.hasUnsubmittedDraft || hiddenChildrenHaveDraft,
    hasUnreadError:
      threadStatus.hasUnreadError ||
      (hasHiddenChildren && childActivity.unreadError),
    hasUnreadSuccess:
      threadStatus.hasUnreadSuccess ||
      (hasHiddenChildren && childActivity.unread),
    isAutomationWoken: false,
    isBackgroundAgentActive:
      threadStatus.isBackgroundAgentActive ||
      (hasHiddenChildren && childActivity.backgroundAgent),
    isBackgroundCommandActive:
      threadStatus.isBackgroundCommandActive ||
      (hasHiddenChildren && childActivity.backgroundCommand),
    isGoalActive:
      threadStatus.isGoalActive || (hasHiddenChildren && childActivity.goal),
    queuedWork: threadStatus.queuedWork,
    queuedFailedCount: threadStatus.queuedFailedCount,
    isActivityUnreported: threadStatus.isActivityUnreported,
    isPlanModeActive:
      threadStatus.isPlanModeActive ||
      (hasHiddenChildren && childActivity.planMode),
    isRuntimeActive:
      threadStatus.isRuntimeActive ||
      (hasHiddenChildren && childActivity.runtimeWorking),
    isWorkflowActive:
      threadStatus.isWorkflowActive ||
      (hasHiddenChildren && childActivity.workflow),
  };
  const trailingIndicatorResolution = resolveThreadStatus(
    trailingIndicatorState,
    pluginThreadRowStatus,
  );
  const trailingIndicatorKind = trailingIndicatorResolution.indicatorKind;
  const hasFixedStatusSlot =
    thread.archivedAt === null &&
    (automationStartedAt !== null ||
      trailingIndicatorKind === "needs-input" ||
      trailingIndicatorKind === "check-terminal" ||
      trailingIndicatorKind === "working" ||
      trailingIndicatorKind === "woke" ||
      trailingIndicatorKind === "done-unread");
  const hasVisibleStatus =
    trailingIndicatorKind !== "none" ||
    trailingIndicatorResolution.rowStatusIsVisible ||
    isNativeActivityNotConfirmed(thread) ||
    miniMap !== null ||
    automationStartedAt !== null;
  const splitIndicatorIsWorking = hasThreadListWorkingActivity(
    trailingIndicatorState,
    pluginThreadRowStatus?.tone === "running",
  );
  const splitIndicatorLabel = trailingIndicatorResolution.accessibleLabel
    ? `${labelTitle} — open in split; ${trailingIndicatorResolution.accessibleLabel}`
    : `${labelTitle} — open in split`;
  const phoneBranch = isCompactViewport
    ? (thread.environment?.branchName ?? null)
    : null;
  const hasDuplicateTitle = useHasDuplicateTitle(thread.id);
  const visiblePhoneBranch = hasDuplicateTitle ? phoneBranch : null;
  const linkIdentity = isCompactViewport
    ? [labelTitle, projectName, phoneBranch].filter(Boolean).join(" · ")
    : labelTitle;
  const linkLabel = hasComposerDraft
    ? `Open ${linkIdentity} (unsubmitted draft)`
    : `Open ${linkIdentity}`;
  const rowDragBindings =
    isEditing || isCustomizingActions ? undefined : options.dragBindings;
  const nestTargetState = options.nestDrop?.state ?? null;
  const reorderPlacement = options.nestDrop?.reorderPlacement ?? null;
  const [rowElement, setRowElement] = useState<HTMLDivElement | null>(null);
  const setRowElementRef = useCallback(
    (element: HTMLDivElement | null) => setRowElement(element),
    [],
  );
  const containerRef = useComposedRefs<HTMLDivElement>(
    setRowElementRef,
    options.nestDrop?.setNodeRef,
  );
  const isActionsOpen = isDropdownActionsOpen || isContextActionsOpen;
  const rowState = thread.experimental_rowState ?? null;
  const rowProgress =
    rowState !== null &&
    rowState.progress !== null &&
    rowState.progress.value > 0
      ? rowState.progress
      : null;
  const hasRowState =
    rowState !== null &&
    (Object.keys(rowState.statuses).length > 0 || rowProgress !== null);
  const reportRowStateHeight = useStickyRowStateReport();
  const stickyRowReporterId = useId();
  const reportsRowState =
    parentOptions?.stickyLevel === 0 ||
    (hasRowState && parentOptions?.stickyLevel !== undefined);
  useLayoutEffect(() => {
    const element = rowElement;
    if (!reportsRowState || element === null || reportRowStateHeight === null) {
      return;
    }
    const report = () => {
      if (!element.isConnected) return;
      const value = Math.max(
        element.getBoundingClientRect().height,
        element.scrollHeight,
      );
      reportRowStateHeight.report(stickyRowReporterId, value);
    };
    report();
    const unobserve = observeSharedResize(element, {
      read: () => undefined,
      write: report,
    });
    return () => {
      unobserve();
      reportRowStateHeight.remove(stickyRowReporterId);
    };
  }, [rowElement, reportsRowState, reportRowStateHeight, stickyRowReporterId]);
  const rowFirstLineHeightClass = options.isCompact
    ? ROW_STATE_COMPACT_ROW_HEIGHT_CLASS
    : ROW_STATE_ROW_HEIGHT_CLASS;
  const rowActionsOverlayClass = hasRowState
    ? cn(
        ROW_STATE_ACTIONS_OVERLAY_CLASS,
        options.isCompact
          ? ROW_STATE_COMPACT_ACTIONS_HEIGHT_CLASS
          : ROW_STATE_ACTIONS_HEIGHT_CLASS,
      )
    : HOVER_CAPABLE_ACTIONS_OVERLAY_CLASS;
  const rowClassName = cn(
    SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
    "group/thread-row cursor-pointer",
    SIDEBAR_ROW_BASE_CLASS,
    "gap-1 py-1 md:py-0.5",
    DESKTOP_THREAD_ROW_HEIGHT_VARIABLE_CLASS,
    MOBILE_THREAD_ROW_HEIGHT_VARIABLE_CLASS,
    !hasRowState &&
      "md:h-(--bb-sidebar-desktop-row-height) md:min-h-(--bb-sidebar-desktop-row-height)",
    LIST_HOVER_TRANSITION,
    parentOptions?.stickyLevel === undefined && "relative",
    hasRowState
      ? "flex-wrap"
      : options.isCompact
        ? COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS
        : COARSE_POINTER_ROW_HEIGHT_CLASS,
    hasRowState && parentOptions?.stickyLevel !== undefined &&
      "h-auto min-h-[var(--bb-sidebar-row-height)] max-md:pointer-coarse:h-auto max-md:pointer-coarse:min-h-[var(--bb-sidebar-row-height-coarse)]",
    showRowMetadata && "has-[[data-reserve-line]]:h-auto has-[[data-reserve-line]]:max-md:h-auto has-[[data-reserve-line]]:md:h-auto has-[[data-reserve-line]]:min-h-[var(--bb-sidebar-row-height)] has-[[data-reserve-line]]:max-md:pointer-coarse:h-auto has-[[data-reserve-line]]:max-md:pointer-coarse:min-h-11",
    "max-md:h-auto max-md:pointer-coarse:min-h-11",
    hasRowState
      ? "max-md:pointer-coarse:h-auto"
      : "max-md:pointer-coarse:h-(--bb-sidebar-mobile-row-height)",
    showActive
      ? SIDEBAR_ROW_SELECTED_STATE_CLASS
      : SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
    !showActive && isOpenInSplit && SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS,
    !showActive && SIDEBAR_ROW_ACCENT_STATE_CLASS,
    rowDragBindings && !rowDragBindings.disabled && "select-none",
    !isActionsOpen && "data-[sidebar-touch-armed=true]:!bg-transparent",
    nestTargetState && NEST_TARGET_STATE_CLASS[nestTargetState],
    reorderPlacement && REORDER_PLACEMENT_CLASS[reorderPlacement],
    isCustomizingActions && "bg-sidebar-accent",
  );
  const rowStyle = getThreadRowStyle(options.depth);
  const parentGuideLeft =
    options.depth > 0 ? getSidebarThreadGroupLineLeft(options.depth - 1) : null;
  const handleRowClickCapture = useCallback<ThreadRowClickCaptureHandler>(
    (event) => {
      if (!options.consumeClickSuppression?.()) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    },
    [options],
  );

  const rowLinkRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (isCustomizingActions) {
      focusFirstRowActionSlot(
        rowLinkRef.current?.closest("[data-sidebar-rename-row]"),
      );
    }
  }, [isCustomizingActions]);
  const handleRowClick = useCallback<MouseEventHandler<HTMLDivElement>>(
    (event) => {
      if (event.target !== event.currentTarget) {
        if (!(event.target instanceof Element)) return;
        if (
          !event.target.closest(
            "[data-sidebar-thread-trailing], [data-thread-row-metadata]",
          )
        )
          return;
        if (event.target.closest("a, button")) return;
      }
      if (selectionStore.handleClick(thread.id, event, event.currentTarget)) {
        return;
      }
      rowLinkRef.current?.click();
    },
    [selectionStore, thread.id],
  );
  const handleActionsMenuCloseAutoFocus = (event: Event) => {
    const begin = pendingMenuCustomize.current;
    if (begin) {
      pendingMenuCustomize.current = null;
      event.preventDefault();
      begin();
      return;
    }
    rename.onCloseAutoFocus(event);
  };

  const rowContent = (
    <>
      <SidebarSortHandle
        dragBindings={rowDragBindings}
        label={labelTitle}
        className="group-data-[sidebar-touch-armed=true]/thread-row:hidden"
      />
      {parentOptions?.stickyLevel !== undefined && parentGuideLeft !== null ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-0.5 top-0 z-[1] w-px bg-border-hairline opacity-70"
          style={{ left: parentGuideLeft }}
        />
      ) : null}
      <span
        className={cn(
          "relative flex min-w-0 flex-1 items-center gap-1.5 self-stretch md:pr-0!",
          hasRowState && rowFirstLineHeightClass,
          hasVisibleStatus && "gap-1",
          showRowMetadata &&
            "group/row-metadata has-[[data-reserve-line]]:flex-wrap has-[[data-reserve-line]]:content-center has-[[data-reserve-line]]:gap-y-0 has-[[data-reserve-line]]:py-1.25 has-[[data-reserve-line]]:[&_.bb-thread-title]:leading-4",
          !isActionsOpen &&
            "group-data-[sidebar-touch-armed=true]/thread-row:hidden",
          !isEditing &&
            !isCustomizingActions &&
            (reserveActionSpace
              ? "pr-(--bb-sidebar-hover-actions-inset) [@media(hover:none)]:pr-0"
              : SIDEBAR_HOVER_ACTIONS_INSET_CLASS),
        )}
        style={getHoverActionsInsetStyle(quickActions.length + 1)}
      >
        <a
          ref={rowLinkRef}
          href={thread.href}
          draggable={false}
          data-sidebar-thread-shortcut-target=""
          data-sidebar-thread-id={thread.id}
          data-sidebar-project-id={thread.projectId}
          data-sidebar-rename-anchor=""
          onClick={(event) => {
            if (isEditing) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            if (
              selectionStore.handleClick(thread.id, event, event.currentTarget)
            ) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            if (splitAvailable && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              openInSplit();
              return;
            }
            if (
              consumeSidebarTitleDoubleClick(thread.id) &&
              startEditingFromDoubleClick()
            ) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            performance.clearMarks?.("bb:sidebar-thread-open");
            performance.mark?.("bb:sidebar-thread-open", { detail: thread.id });
            onProjectSelect?.();
          }}
          onDoubleClick={isEditing ? undefined : startTitleEditing}
          aria-label={linkLabel}
          aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
          className="absolute inset-0 rounded-md outline-none"
        />
        <span
          className={
            showRowMetadata
              ? "contents group-has-[[data-reserve-line]]/row-metadata:flex group-has-[[data-reserve-line]]/row-metadata:min-w-0 group-has-[[data-reserve-line]]/row-metadata:basis-full group-has-[[data-reserve-line]]/row-metadata:items-center group-has-[[data-reserve-line]]/row-metadata:gap-1.5 group-has-[[data-reserve-line]]/row-metadata:self-stretch"
              : "contents"
          }
        >
          <span
            className={cn(
              "pointer-events-none relative flex min-w-0 flex-1 items-center self-stretch",
            )}
          >
            {provider || hasModeGlyph ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    data-sidebar-thread-provider={provider?.id}
                    data-sidebar-thread-leading=""
                    role={provider && !hasModeGlyph ? "img" : undefined}
                    aria-label={provider && !hasModeGlyph ? provider.displayName : undefined}
                    className={cn(
                      "pointer-events-auto [&_*]:text-inherit! [&_[data-thread-mode-badge]]:text-foreground!",
                      THREAD_LEADING_SLOT_CLASS,
                    )}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      rowLinkRef.current?.click();
                    }}
                  >
                    {provider ? (hasModeGlyph ? <ThreadLeadingMark nativeTerminal={thread.experimental_nativeTerminal === true} isWorktree={thread.environment?.isWorktree === true && thread.experimental_nativeTerminal !== true} providerName={provider.displayName}><ProviderIcon providerKind="agent" provider={provider} className="size-4" /></ThreadLeadingMark> : <ProviderIcon providerKind="agent" provider={provider} className="size-4" />) : <ThreadModeGlyph nativeTerminal={thread.experimental_nativeTerminal === true} isWorktree={thread.environment?.isWorktree === true} />}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {provider ? (hasModeGlyph ? `${provider.displayName}, ${(threadModeLabel({ nativeTerminal: thread.experimental_nativeTerminal === true, isWorktree: thread.environment?.isWorktree === true }) ?? "").toLowerCase()}` : provider.displayName) : (thread.experimental_nativeTerminal ? "Native terminal" : "Worktree")}
                </TooltipContent>
              </Tooltip>
            ) : reserveProviderLeadingSlot ? (
              <span
                data-sidebar-thread-leading=""
                aria-hidden="true"
                className={cn("pointer-events-none", THREAD_LEADING_SLOT_CLASS)}
              />
            ) : showProviderIcons &&
              Boolean(thread.providerId) &&
              providersLoading === null ? (
              <StandalonePendingProviderSlot />
            ) : null}
            {isEditing ? (
              <span className="pointer-events-auto relative z-10 min-w-0 flex-1 overflow-visible">
                {editor}
              </span>
            ) : (
              <span
                className="min-w-0 flex-1 flex flex-col"
                title={labelTitle}
                onDoubleClick={startTitleEditing}
              >
                <span
                  {...{ elementtiming: "bb-sidebar-row" }}
                  data-emphasized={
                    showActive ||
                    thread.isUnread ||
                    trailingIndicatorKind === "needs-input" ||
                    trailingIndicatorKind === "check-terminal" ||
                    trailingIndicatorKind === "waiting-for-input"
                  }
                  className="bb-thread-title items-center! leading-5 md:leading-5 md:items-center! flex min-w-0 flex-1 items-center gap-1 truncate font-normal md:data-[emphasized=true]:font-medium"
                >
                  <span className="flex min-w-0 items-center truncate leading-5 [&_span]:leading-5 md:flex md:items-center md:leading-5 md:[&_span]:leading-5 [&>[data-thread-title]]:min-w-0 [&>[data-thread-title]]:truncate">
                    <ThreadTitle threadId={thread.id} experimental_fallbackTitle={thread.displayTitle} />
                  </span>
                </span>
                <span
                  data-sidebar-thread-context=""
                  className={cn(
                    "flex min-w-0 items-center gap-1 truncate text-xs font-normal leading-4 [&_span]:leading-4 [&_time]:leading-4 text-muted-foreground md:text-sm md:leading-4 md:[&_span]:leading-4 md:[&_time]:leading-4 md:text-sidebar-metadata-foreground [&_time]:text-xs md:[&_time]:text-sm [&_time]:text-inherit max-md:[&_[data-thread-row-project]]:shrink",
                    visiblePhoneBranch !== null &&
                      "max-md:[&>[data-thread-context-metadata]]:flex-initial max-md:[&>[data-thread-context-metadata]]:max-w-[55%]",
                    thread.experimental_nativeTerminal &&
                      "[&>[role=img]]:text-foreground [&>[role=img]_svg]:stroke-[2]",
                  )}
                >
                  <ThreadContextMetadata
                    project={showProjectName ? projectName ?? null : null}
                    age={<InfoRowTime timestamp={thread.updatedAt} />}
                  />
                  {visiblePhoneBranch !== null ? (
                    <>
                      <span aria-hidden="true" className="shrink-0 md:hidden">
                        {"·"}
                      </span>
                      <PhoneBranchLabel branch={visiblePhoneBranch} />
                    </>
                  ) : null}
                </span>
              </span>
            )}
          </span>
          {crossProjectLabel !== null ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  data-sidebar-thread-cross-project=""
                  role="img"
                  aria-label={crossProjectLabel}
                  className="relative z-[31] flex size-5 shrink-0 items-center justify-center text-muted-foreground self-start mt-0.5"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    rowLinkRef.current?.click();
                  }}
                >
                  <Icon name="FolderExport" className="size-3.5" aria-hidden />
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">{crossProjectLabel}</TooltipContent>
            </Tooltip>
          ) : null}
          {parentOptions && hasChildren ? (
            <SidebarChildToggleChevron
              disabled={isEditing}
              className={cn(
                "self-start -mt-0.5",
                isEditing && "hidden",
              )}
              isCollapsed={isParentCollapsed}
              expandLabel={`Expand ${labelTitle} threads`}
              collapseLabel={`Collapse ${labelTitle} threads`}
              onToggle={() => parentOptions.onToggleCollapsed(thread.id)}
              revealOnHover={!isParentCollapsed}
            />
          ) : null}
        </span>
        {!showRowMetadata || isEditing || isCustomizingActions ? null : (
          <span
            className={cn(
              "mt-px hidden has-[[data-reserve-line]]:flex h-3.5 min-w-0 shrink-0 basis-full overflow-hidden",
              (provider !== undefined || reserveProviderLeadingSlot) && "pl-6",
            )}
          >
            <ThreadRowMetadata thread={thread} />
          </span>
        )}
      </span>
      {rowDragBindings && !rowDragBindings.disabled && !isActionsOpen ? (
        <SidebarThreadDragChip
          title={labelTitle}
          visualOnly
          className="hidden group-data-[sidebar-touch-armed=true]/thread-row:flex"
        />
      ) : null}
      <span
        data-sidebar-thread-trailing=""
        className={cn(
          "flex min-w-0 shrink-0 items-center gap-0.5 md:self-end md:pr-2",
          !isActionsOpen &&
            "group-data-[sidebar-touch-armed=true]/thread-row:hidden",
          (isEditing || isCustomizingActions) && "hidden",
        )}
      >
        <span
          data-sidebar-thread-trailing-badges=""
          data-sidebar-hover-actions-open={isActionsOpen ? "true" : undefined}
          className={cn(
            SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
            "flex min-w-0 shrink-0 items-center gap-0.5 md:opacity-100! [@media(hover:none)]:opacity-100!",
            thread.archivedAt === null &&
              "max-md:w-18 max-md:justify-end max-md:overflow-hidden",
          )}
        >
          <SidebarThreadPullRequestChip thread={thread} />
          {hasVisibleStatus ? (
            <span
              className={cn(
                "relative flex shrink-0 items-center justify-center",
                hasFixedStatusSlot
                  ? "min-w-4"
                  : COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
              )}
            >
              {miniMap ? (
                <span
                  data-sidebar-thread-trailing-indicator=""
                  className={cn(
                    SIDEBAR_ROW_GLYPH_SLOT_CLASS,
                    SIDEBAR_STATUS_GLYPH_BOX_CLASS,
                  )}
                >
                  <SplitPaneMiniMap
                    slots={miniMap}
                    label={splitIndicatorLabel}
                    isWorking={splitIndicatorIsWorking}
                  />
                </span>
              ) : (
                <ThreadTrailingIndicator
                  state={trailingIndicatorState}
                  nativeActivityUnconfirmed={isNativeActivityNotConfirmed(
                    thread,
                  )}
                  nativeActivityNotice={nativeActivityNoticeText(thread)}
                  nativeActivityGuidance={nativeActivityGuidanceText(thread)}
                  automationStartedAt={automationStartedAt}
                  elapsedMinutes={elapsedMinutes}
                  hideIdleDraftLabel={
                    !hasHiddenChildren && trailingIndicatorKind === "draft"
                  }
                  rowStatus={pluginThreadRowStatus}
                />
              )}
            </span>
          ) : null}
          {shortcut ? (
            <span
              data-sidebar-shortcut-secondary={
                hasVisibleStatus ? "" : undefined
              }
              className="shrink-0"
            >
              <ShortcutPill shortcut={shortcut} />
            </span>
          ) : null}
        </span>
        {thread.archivedAt !== null ? (
          <span className="flex shrink-0 items-center gap-1 [@media(hover:none)]:hidden">
            <div
              data-sidebar-hover-actions-open={
                isActionsOpen ? "true" : undefined
              }
              className={cn(
                SIDEBAR_HOVER_ACTIONS_CLASS,
                "flex shrink-0 items-center",
              )}
            >
              <ThreadActionsMenu
                thread={actionTarget}
                trigger={renderThreadActionsTrigger}
                inline={inlineMenuActions}
                requestRename={requestRenameFromMenu}
                side="right"
                align="start"
                sideOffset={8}
                onOpenChange={setIsDropdownActionsOpen}
                onCloseAutoFocus={handleActionsMenuCloseAutoFocus}
              />
            </div>
            <span
              className="relative z-10 pointer-events-auto"
              onPointerDown={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <ThreadRowQuickActions
                entries={quickActions}
                className={SIDEBAR_CONTROL_BUTTON_CLASS}
              />
            </span>
          </span>
        ) : (
          <div
            data-sidebar-hover-actions-open={isActionsOpen ? "true" : undefined}
            data-sidebar-hover-actions-mobile={
              isCompactViewport
                ? undefined
                : SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE
            }
            className={cn(
              SIDEBAR_HOVER_ACTIONS_CLASS,
              "flex shrink-0 items-center justify-end gap-1",
              rowActionsOverlayClass,
              PHONE_ROW_ACTIONS_REVEAL_CLASS,
            "md:static! md:inset-auto! md:w-0 md:overflow-hidden md:group-hover/thread-row:w-auto md:group-has-[:focus-visible]/thread-row:w-auto md:data-[sidebar-hover-actions-open=true]:w-auto",
              isEditing && "invisible pointer-events-none",
            )}
          >
            <SidebarRowControls
              primaryAction={
                isCompactViewport ? null : (
                  <ThreadRowQuickActions
                    entries={quickActions}
                    className={SIDEBAR_CONTROL_BUTTON_CLASS}
                    onMenuOpenChange={setIsDropdownActionsOpen}
                  />
                )
              }
            >
              <ThreadActionsMenu
                thread={actionTarget}
                trigger={renderThreadActionsTrigger}
                inline={inlineMenuActions}
                requestRename={requestRenameFromMenu}
                side="right"
                align="start"
                sideOffset={8}
                onOpenChange={setIsDropdownActionsOpen}
                onCloseAutoFocus={handleActionsMenuCloseAutoFocus}
              />
            </SidebarRowControls>
          </div>
        )}
      </span>
      {rowState !== null && hasRowState ? (
        <div
          data-sidebar-thread-row-state=""
          className="pointer-events-none relative z-[1] flex w-full min-w-0 basis-full flex-col gap-1 pl-6 pr-2 pb-1"
        >
          {Object.entries(rowState.statuses)
            .sort(
              ([, left], [, right]) =>
                (right.priority ?? 0) - (left.priority ?? 0),
            )
            .slice(0, 2)
            .map(([key, status]) => (
              <span
                key={key}
                data-sidebar-thread-status-chip={key}
                title={`${key}: ${status.value}`}
                className="max-w-full self-start truncate rounded-sm bg-sidebar-accent px-1.5 py-0.5 font-medium text-xs text-sidebar-accent-foreground"
                style={status.color ? { color: status.color } : undefined}
              >
                {status.icon ? `${status.icon} ` : ""}
                {status.value}
              </span>
            ))}
          {Object.keys(rowState.statuses).length > 2 ? (
            <span className="text-muted-foreground text-xs">
              +{Object.keys(rowState.statuses).length - 2} more
            </span>
          ) : null}
          {rowProgress !== null ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              {rowProgress.label ? (
                <span className="truncate text-muted-foreground text-xs">
                  {rowProgress.label}
                </span>
              ) : null}
              <div
                role="progressbar"
                aria-label={rowProgress.label ?? "Thread progress"}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(rowProgress.value * 100)}
                className="h-1 overflow-hidden rounded-full bg-sidebar-accent"
              >
                <div
                  className="h-full rounded-full bg-timeline-accent transition-[width]"
                  style={{
                    width: `${rowProgress.value * 100}%`,
                  }}
                />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {finishCustomizingActions ? (
        <ThreadRowActionsEditor onDone={finishCustomizingActions} />
      ) : null}
    </>
  );

  const row = (
    <ThreadRowContainer
      className={rowClassName}
      containerRef={containerRef}
      dragBindings={rowDragBindings}
      nestTargetState={nestTargetState}
      reorderPlacement={reorderPlacement}
      selected={isSelected}
      onClick={isEditing ? undefined : handleRowClick}
      onClickCapture={
        !isEditing && options.consumeClickSuppression
          ? handleRowClickCapture
          : undefined
      }
      onSplitDragPointerDown={isEditing ? undefined : onSplitDragPointerDown}
      stickyLevel={parentOptions?.stickyLevel}
      style={rowStyle}
    >
      {rowContent}
    </ThreadRowContainer>
  );

  const bulkMenuProps: Pick<
    PluginThreadActionsContextMenuProps,
    "experimental_bulkThreads" | "onEscapeKeyDown"
  > =
    selectionMenu === null
      ? {}
      : {
          experimental_bulkThreads: selectionMenu.selection,
          onEscapeKeyDown: selectionMenu.onEscapeKeyDown,
        };

  return (
    <ThreadActionsContextMenu
      thread={actionTarget}
      inline={selectionMenu?.inline ?? inlineMenuActions}
      requestRename={requestRenameFromMenu}
      onOpenChange={setIsContextActionsOpen}
      onCloseAutoFocus={
        selectionMenu?.onCloseAutoFocus ?? handleActionsMenuCloseAutoFocus
      }
      disabled={isEditing}
      dragging={rowDragBindings?.isDragging ?? false}
      {...bulkMenuProps}
    >
      {row}
    </ThreadActionsContextMenu>
  );
}

export const ThreadRow = memo(ThreadRowComponent);
